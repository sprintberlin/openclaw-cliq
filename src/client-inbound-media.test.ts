import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CliqAttachmentTooLargeError,
  CliqClient,
  isAllowedCliqAttachmentPath,
  redactCliqAttachmentPath,
} from "./client.js";
import {
  CLIQ_ERROR_BODY_MAX_BYTES,
  DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES,
} from "./media-limits.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function installFetch(
  handler?: (url: URL) => Response | Promise<Response>,
) {
  const calls: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    calls.push(url);
    if (url.pathname === "/oauth/v2/token") {
      return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (handler) return handler(url);
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "audio/wav" },
    });
  }));
  return calls;
}

function makeTrackedStream(chunks: Uint8Array[], opts?: { failAfter?: number }) {
  let index = 0;
  let pulls = 0;
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (opts?.failAfter !== undefined && index >= opts.failAfter) {
        controller.error(new Error("stream reset"));
        return;
      }
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index++]!);
    },
    cancel() {
      canceled = true;
    },
  }, { highWaterMark: 0 });
  return {
    stream,
    getPulls: () => pulls,
    isCanceled: () => canceled,
  };
}

describe("CliqClient.downloadAttachmentUrl", () => {
  it.each([
    "/api/v2/attachments/download?signature=opaque",
    "/api/attachments/download?signature=opaque",
    "/api/v3/files/f-1?signature=opaque",
    "/company/20000000000/v2/attachments/attachment_example_0000000000000000000000000000000000000000000000000000000000000001",
  ])("downloads a same-origin Cliq attachment URL %s", async (path) => {
    const calls = installFetch();
    const client = new CliqClient("id", "secret", "bot");
    const result = await client.downloadAttachmentUrl(path);
    expect(result.contentType).toBe("audio/wav");
    expect(calls.at(-1)?.pathname).toBe(new URL(path, "https://cliq.zoho.eu").pathname);
    if (path.includes("signature=")) {
      expect(calls.at(-1)?.searchParams.get("signature")).toBe("opaque");
    }
  });

  it("accepts only the exact live company attachment shape and redacts opaque ids", () => {
    expect(isAllowedCliqAttachmentPath(
      "/company/20000000000/v2/attachments/attachment_example_0001",
    )).toBe(true);
    expect(isAllowedCliqAttachmentPath(
      "/company/acme/v2/attachments/attachment_example_0001",
    )).toBe(false);
    expect(isAllowedCliqAttachmentPath(
      "/company/20000000000/v2/users/attachment_example_0001",
    )).toBe(false);
    expect(redactCliqAttachmentPath(
      "/company/20000000000/v2/attachments/attachment_example_0001",
    )).toBe("/company/20000000000/v2/attachments/attachment_e…");
  });

  it.each([
    "http://cliq.zoho.eu/api/v2/files/f-1",
    "https://example.invalid/api/v2/files/f-1",
    "https://cliq.zoho.eu/private/download/f-1",
    "https://cliq.zoho.eu/company/acme/v2/attachments/f-1",
    "https://cliq.zoho.eu/company/20000000000/v2/users/f-1",
  ])("rejects unsafe or non-attachment URL %s before any fetch", async (url) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = new CliqClient("id", "secret", "bot");
    await expect(client.downloadAttachmentUrl(url)).rejects.toThrow(
      /configured Cliq API origin|Cliq API/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects excessive Content-Length before reading the body and cancels the stream", async () => {
    let getReaderCalled = false;
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
      },
      cancel() {
        canceled = true;
      },
    });
    const origGetReader = body.getReader.bind(body);
    body.getReader = ((...args: Parameters<typeof body.getReader>) => {
      getReaderCalled = true;
      return origGetReader(...args);
    }) as typeof body.getReader;
    installFetch(() => new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(1024 + 1),
      },
    }));
    const client = new CliqClient("id", "secret", "bot");
    await expect(
      client.downloadAttachment("f-big", { maxBytes: 1024 }),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof CliqAttachmentTooLargeError &&
      err.actualBytes === 1025 &&
      err.maxBytes === 1024 &&
      err.partial === false
    ));
    expect(getReaderCalled).toBe(false);
    expect(canceled).toBe(true);
  });

  it("enforces the default 20 MiB limit when maxBytes is omitted", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    installFetch(() => new Response(body, {
      status: 200,
      headers: {
        "content-length": String(DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES + 1),
      },
    }));
    const client = new CliqClient("id", "secret", "bot");
    await expect(client.downloadAttachmentUrl("/api/v2/files/f-default-cap")).rejects.toSatisfy(
      (err: unknown) => (
        err instanceof CliqAttachmentTooLargeError &&
        err.actualBytes === DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES + 1 &&
        err.maxBytes === DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES &&
        err.partial === false
      ),
    );
    expect(canceled).toBe(true);
  });

  it.each(["1e9", "-5", "10, 20", "9007199254740992"])(
    "rejects malformed Content-Length %j and cancels the body",
    async (header) => {
      let canceled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          canceled = true;
        },
      });
      installFetch(() => new Response(body, {
        status: 200,
        headers: { "content-length": header },
      }));
      const client = new CliqClient("id", "secret", "bot");
      await expect(
        client.downloadAttachmentUrl("/api/v2/files/f-bad-cl", { maxBytes: 1024 }),
      ).rejects.toThrow(/invalid content-length header/);
      expect(canceled).toBe(true);
    },
  );

  it("accepts duplicate identical Content-Length values within the limit", async () => {
    installFetch(() => new Response(new Uint8Array([7, 8, 9]), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "3, 3",
      },
    }));
    const client = new CliqClient("id", "secret", "bot");
    const result = await client.downloadAttachmentUrl("/api/v2/files/f-dup-cl", { maxBytes: 3 });
    expect(Array.from(result.bytes)).toEqual([7, 8, 9]);
  });

  it("streams a chunked response whose total equals maxBytes exactly", async () => {
    const tracked = makeTrackedStream([
      new Uint8Array([1, 2, 3]),
      new Uint8Array([]),
      new Uint8Array([4, 5]),
    ]);
    installFetch(() => new Response(tracked.stream, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    }));
    const client = new CliqClient("id", "secret", "bot");
    const result = await client.downloadAttachmentUrl("/api/v2/files/f-exact", { maxBytes: 5 });
    expect(Array.from(result.bytes)).toEqual([1, 2, 3, 4, 5]);
    expect(tracked.isCanceled()).toBe(false);
  });

  it("streams a chunked response and cancels once bytes exceed maxBytes", async () => {
    const tracked = makeTrackedStream([
      new Uint8Array(4).fill(1),
      new Uint8Array(4).fill(2),
      new Uint8Array(4).fill(3),
      new Uint8Array(4).fill(4),
      new Uint8Array(4).fill(5),
    ]);
    installFetch(() => new Response(tracked.stream, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    }));
    const client = new CliqClient("id", "secret", "bot");
    await expect(
      client.downloadAttachment("f-chunked", { maxBytes: 10 }),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof CliqAttachmentTooLargeError &&
      err.actualBytes === 12 &&
      err.maxBytes === 10 &&
      err.partial === true
    ));
    expect(tracked.isCanceled()).toBe(true);
    // Stops immediately on the overflowing chunk without pulling chunks 4 or 5.
    expect(tracked.getPulls()).toBe(3);
  });

  it("cancels when an under-reported Content-Length delivers more bytes than maxBytes", async () => {
    const tracked = makeTrackedStream([
      new Uint8Array(6),
      new Uint8Array(6),
      new Uint8Array(6),
    ]);
    installFetch(() => new Response(tracked.stream, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "4",
      },
    }));
    const client = new CliqClient("id", "secret", "bot");
    await expect(
      client.downloadAttachmentUrl("/api/v2/files/f-lying-cl", { maxBytes: 10 }),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof CliqAttachmentTooLargeError &&
      err.actualBytes === 12 &&
      err.maxBytes === 10 &&
      err.partial === true
    ));
    expect(tracked.isCanceled()).toBe(true);
    expect(tracked.getPulls()).toBe(2);
  });

  it("returns empty bytes for a 200 response with null body", async () => {
    installFetch(() => new Response(null, { status: 200 }));
    const client = new CliqClient("id", "secret", "bot");
    const result = await client.downloadAttachmentUrl("/api/v2/files/f-empty", { maxBytes: 10 });
    expect(result.bytes.byteLength).toBe(0);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxBytes %s before any fetch",
    async (maxBytes) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const client = new CliqClient("id", "secret", "bot");
      await expect(
        client.downloadAttachmentUrl("/api/v2/files/f-invalid-cap", { maxBytes }),
      ).rejects.toThrow(RangeError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("caps oversized error-body reads and cancels the stream", async () => {
    const chunk = new Uint8Array(4 * 1024).fill(0x65); // "e"
    const tracked = makeTrackedStream(
      Array.from({ length: 10 }, () => chunk),
    );
    const warnings: string[] = [];
    installFetch(() => new Response(tracked.stream, {
      status: 500,
      headers: {
        "content-type": "text/plain",
        "content-length": String(10 * chunk.byteLength),
      },
    }));
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      { warn: (msg) => warnings.push(msg) },
    );
    let caught: unknown;
    try {
      await client.downloadAttachmentUrl("/api/v2/files/f-err-huge");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("download attachment failed (500):");
    expect(message).toContain("…(truncated)");
    expect(message.length).toBeLessThanOrEqual(CLIQ_ERROR_BODY_MAX_BYTES + 100);
    expect(tracked.isCanceled()).toBe(true);
    expect(tracked.getPulls()).toBe(3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("status=500");
    expect(warnings[0]!.length).toBeLessThan(700);
  });

  it("reads an error body equal to the cap without appending a truncation marker", async () => {
    const body = "x".repeat(CLIQ_ERROR_BODY_MAX_BYTES);
    installFetch(() => new Response(body, { status: 403 }));
    const client = new CliqClient("id", "secret", "bot");
    await expect(
      client.downloadAttachmentUrl("/api/v2/files/f-err-exact"),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof Error &&
      err.message === `cliq: download attachment failed (403): ${body}`
    ));
  });

  it("does not emit a trailing replacement character when truncating a multi-byte UTF-8 error body", async () => {
    const prefix = new TextEncoder().encode("a".repeat(CLIQ_ERROR_BODY_MAX_BYTES - 1));
    const euro = new TextEncoder().encode("€"); // 3 bytes; splits across boundary
    const trailing = new Uint8Array(16).fill(0x62);
    const combined = new Uint8Array(prefix.length + euro.length + trailing.length);
    combined.set(prefix, 0);
    combined.set(euro, prefix.length);
    combined.set(trailing, prefix.length + euro.length);
    installFetch(() => new Response(combined, { status: 502 }));
    const client = new CliqClient("id", "secret", "bot");
    await expect(
      client.downloadAttachmentUrl("/api/v2/files/f-err-utf8"),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof Error &&
      err.message === `cliq: download attachment failed (502): ${"a".repeat(CLIQ_ERROR_BODY_MAX_BYTES - 1)}…(truncated)`
    ));
  });

  it("still reports HTTP status when reading the error stream fails", async () => {
    const tracked = makeTrackedStream([new Uint8Array([65])], { failAfter: 1 });
    installFetch(() => new Response(tracked.stream, { status: 503 }));
    const client = new CliqClient("id", "secret", "bot");
    await expect(
      client.downloadAttachmentUrl("/api/v2/files/f-err-fail"),
    ).rejects.toThrow("cliq: download attachment failed (503): ");
  });
});
