import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CliqAttachmentTooLargeError,
  loadCliqMediaAttachment,
} from "./client.js";
import {
  DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES,
} from "./media-limits.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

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

describe("loadCliqMediaAttachment (HTTP byte limits)", () => {
  it("loads a response within maxBytes and infers filename and mime type", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": "4",
      },
    }));
    const result = await loadCliqMediaAttachment({
      mediaUrl: "https://example.com/media/chart.png",
      maxBytes: 1024,
      fetchImpl,
    });
    expect(Array.from(result.bytes)).toEqual([1, 2, 3, 4]);
    expect(result.fileName).toBe("chart.png");
    expect(result.mimeType).toBe("image/png");
  });

  it("rejects an oversized Content-Length before reading the body", async () => {
    let canceled = false;
    let getReaderCalled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    const originalGetReader = body.getReader.bind(body);
    body.getReader = (() => {
      getReaderCalled = true;
      return originalGetReader();
    }) as typeof body.getReader;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "1025",
      },
    }));
    await expect(
      loadCliqMediaAttachment({
        mediaUrl: "https://example.com/media/huge.bin",
        maxBytes: 1024,
        fetchImpl,
      }),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof CliqAttachmentTooLargeError &&
      err.actualBytes === 1025 &&
      err.maxBytes === 1024 &&
      err.partial === false &&
      err.message.includes("outbound limit") &&
      !err.message.includes("maxInboundMb")
    ));
    expect(getReaderCalled).toBe(false);
    expect(canceled).toBe(true);
  });

  it("enforces the default 20 MiB outbound limit when maxBytes is omitted", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, {
      status: 200,
      headers: {
        "content-length": String(DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES + 1),
      },
    }));
    await expect(
      loadCliqMediaAttachment({
        mediaUrl: "https://example.com/media/default-cap.bin",
        fetchImpl,
      }),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof CliqAttachmentTooLargeError &&
      err.actualBytes === DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES + 1 &&
      err.maxBytes === DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES &&
      err.partial === false &&
      err.message.includes("outbound limit") &&
      !err.message.includes("maxInboundMb")
    ));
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
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, {
        status: 200,
        headers: { "content-length": header },
      }));
      await expect(
        loadCliqMediaAttachment({
          mediaUrl: "https://example.com/media/bad-cl.bin",
          maxBytes: 1024,
          fetchImpl,
        }),
      ).rejects.toThrow(/media fetch received invalid content-length header/);
      expect(canceled).toBe(true);
    },
  );

  it("accepts duplicate identical Content-Length values within maxBytes", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([7, 8, 9]), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "3, 3",
      },
    }));
    const result = await loadCliqMediaAttachment({
      mediaUrl: "https://example.com/media/dup-cl.bin",
      maxBytes: 3,
      fetchImpl,
    });
    expect(Array.from(result.bytes)).toEqual([7, 8, 9]);
  });

  it("streams a chunked response whose total equals maxBytes exactly", async () => {
    const tracked = makeTrackedStream([
      new Uint8Array([1, 2, 3]),
      new Uint8Array([]),
      new Uint8Array([4, 5]),
    ]);
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(tracked.stream, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    }));
    const result = await loadCliqMediaAttachment({
      mediaUrl: "https://example.com/media/exact.bin",
      maxBytes: 5,
      fetchImpl,
    });
    expect(Array.from(result.bytes)).toEqual([1, 2, 3, 4, 5]);
    expect(tracked.isCanceled()).toBe(false);
  });

  it("streams a chunked response and cancels immediately on overflow", async () => {
    const tracked = makeTrackedStream([
      new Uint8Array(4).fill(1),
      new Uint8Array(4).fill(2),
      new Uint8Array(4).fill(3),
      new Uint8Array(4).fill(4),
      new Uint8Array(4).fill(5),
    ]);
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(tracked.stream, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    }));
    await expect(
      loadCliqMediaAttachment({
        mediaUrl: "https://example.com/media/chunked.bin",
        maxBytes: 10,
        fetchImpl,
      }),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof CliqAttachmentTooLargeError &&
      err.actualBytes === 12 &&
      err.maxBytes === 10 &&
      err.partial === true &&
      err.message.includes("outbound limit") &&
      !err.message.includes("maxInboundMb")
    ));
    expect(tracked.isCanceled()).toBe(true);
    expect(tracked.getPulls()).toBe(3);
  });

  it("cancels when an under-reported Content-Length delivers more bytes than maxBytes", async () => {
    const tracked = makeTrackedStream([
      new Uint8Array(6),
      new Uint8Array(6),
      new Uint8Array(6),
    ]);
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(tracked.stream, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "4",
      },
    }));
    await expect(
      loadCliqMediaAttachment({
        mediaUrl: "https://example.com/media/lying-cl.bin",
        maxBytes: 10,
        fetchImpl,
      }),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof CliqAttachmentTooLargeError &&
      err.actualBytes === 12 &&
      err.maxBytes === 10 &&
      err.partial === true &&
      err.message.includes("outbound limit")
    ));
    expect(tracked.isCanceled()).toBe(true);
    expect(tracked.getPulls()).toBe(2);
  });

  it("returns empty bytes for a 200 response with null body", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const result = await loadCliqMediaAttachment({
      mediaUrl: "https://example.com/media/empty.bin",
      maxBytes: 10,
      fetchImpl,
    });
    expect(result.bytes.byteLength).toBe(0);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxBytes %s before any fetch",
    async (maxBytes) => {
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(
        loadCliqMediaAttachment({
          mediaUrl: "https://example.com/media/invalid-cap.bin",
          maxBytes,
          fetchImpl,
        }),
      ).rejects.toThrow(RangeError);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("reports the HTTP status without echoing the remote error body", async () => {
    const chunk = new Uint8Array(4 * 1024).fill(0x65); // "e"
    const tracked = makeTrackedStream(Array.from({ length: 10 }, () => chunk));
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(tracked.stream, {
      status: 500,
      headers: {
        "content-type": "text/plain",
        "content-length": String(10 * chunk.byteLength),
      },
    }));
    let caught: unknown;
    try {
      await loadCliqMediaAttachment({
        mediaUrl: "https://example.com/media/err-huge.bin",
        maxBytes: 1024,
        fetchImpl,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("cliq: media fetch failed (500)");
    // The untrusted response body is discarded, not surfaced to the model.
    expect(tracked.isCanceled()).toBe(true);
  });

  it("does not expose an error body for smaller non-2xx responses", async () => {
    const body = "internal debug details";
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { status: 403 }));
    await expect(
      loadCliqMediaAttachment({
        mediaUrl: "https://example.com/media/err-exact.bin",
        maxBytes: 1024,
        fetchImpl,
      }),
    ).rejects.toSatisfy((err: unknown) => (
      err instanceof Error &&
      err.message === "cliq: media fetch failed (403)"
    ));
  });

  it("still reports the HTTP status when the response stream ends early", async () => {
    const tracked = makeTrackedStream([new Uint8Array([65])], { failAfter: 1 });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(tracked.stream, { status: 503 }));
    await expect(
      loadCliqMediaAttachment({
        mediaUrl: "https://example.com/media/err-fail.bin",
        maxBytes: 1024,
        fetchImpl,
      }),
    ).rejects.toThrow("cliq: media fetch failed (503)");
  });

  it("refuses loopback, private, and metadata URLs before any request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const mediaUrl of [
      "http://127.0.0.1:18789/x",
      "http://10.0.0.5/x",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/x",
      "http://localhost/x",
    ]) {
      await expect(
        loadCliqMediaAttachment({ mediaUrl, fetchImpl }),
      ).rejects.toThrow();
      expect(String(mediaUrl)).not.toContain("undefined");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a public URL that redirects to a private address", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        }),
    );
    await expect(
      loadCliqMediaAttachment({
        mediaUrl: "https://example.com/media/redirect.bin",
        fetchImpl,
      }),
    ).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("follows a public redirect and loads the bytes", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 301, headers: { location: "https://cdn.example.com/a.png" } }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );
    const result = await loadCliqMediaAttachment({
      mediaUrl: "https://example.com/a.png",
      maxBytes: 10,
      fetchImpl,
    });
    expect(Array.from(result.bytes)).toEqual([1, 2, 3]);
    expect(result.mimeType).toBe("image/png");
  });
});
