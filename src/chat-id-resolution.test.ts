import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { setCliqClientRegistry } from "./runtime-api.js";

/**
 * Tests for `CliqClient.resolveChannelChatId` and `CliqClient.listChatMessages`
 * — the chat-id resolution building blocks that let live-edit streaming edit
 * group/channel posts in place (the bot-message send response returns only a
 * top-level `{ id }`, NOT the chat id the edit API needs).
 */
describe("CliqClient.resolveChannelChatId — channel unique name → chat id", () => {
  let original: typeof fetch;
  let requests: { url: string; auth?: string }[];

  beforeEach(() => {
    setCliqClientRegistry(null);
    original = globalThis.fetch;
    requests = [];
  });
  afterEach(() => {
    globalThis.fetch = original;
  });

  function installFetch(opts: {
    channelBody?: unknown;
    channelStatus?: number;
  } = {}): void {
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
      requests.push({ url, auth });
      if (url.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), {
          status: 200,
        });
      }
      if (url.includes("/api/v2/channelsbyname/")) {
        const status = opts.channelStatus ?? 200;
        if (status !== 200) {
          return new Response('{"error":"not found"}', { status });
        }
        return new Response(JSON.stringify(opts.channelBody ?? {}), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
  }

  it("resolves a top-level channel record { id } to a chat id", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ channelBody: { id: "CT_dev_team", unique_name: "dev-team" } });
    const client = new CliqClient("id", "secret", "bot");
    const chatId = await client.resolveChannelChatId("dev-team");
    expect(chatId).toBe("CT_dev_team");
    // The channelsbyname GET used the Channels.READ scope (client_credentials).
    const oauth = requests.find((r) => r.url.includes("/oauth/v2/token"));
    expect(oauth?.url).toContain("scope=ZohoCliq.Channels.READ");
    const get = requests.find((r) => r.url.includes("/api/v2/channelsbyname/dev-team"));
    expect(get?.auth).toBe("Zoho-oauthtoken tok");
  });

  it("resolves a channel wrapped under { channel: {...} }", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ channelBody: { channel: { chat_id: "CT_real", unique_name: "dev-team" } } });
    const client = new CliqClient("id", "secret", "bot");
    expect(await client.resolveChannelChatId("dev-team")).toBe("CT_real");
  });

  it("prefers chat_id over id when both are present", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ channelBody: { id: "channel-id-123", chat_id: "CT_chat_456" } });
    const client = new CliqClient("id", "secret", "bot");
    expect(await client.resolveChannelChatId("dev-team")).toBe("CT_chat_456");
  });

  it("caches the resolved chat id (no second GET on repeat calls)", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ channelBody: { id: "CT_cached" } });
    const client = new CliqClient("id", "secret", "bot");
    await client.resolveChannelChatId("dev-team");
    await client.resolveChannelChatId("dev-team");
    const gets = requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"));
    expect(gets).toHaveLength(1);
  });

  it("returns undefined (not throws) when the channel is not found", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ channelStatus: 404 });
    const client = new CliqClient("id", "secret", "bot");
    expect(await client.resolveChannelChatId("nope")).toBeUndefined();
  });

  it("resolves a channel wrapped under { data: { chat_id: ... } } (issue #290)", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({
      channelBody: {
        url: "/api/v2/channelsbyname/dev-team",
        type: "channel",
        id: "envelope-metadata-must-not-win",
        data: {
          chat_id: "CT_from_data",
          channel_id: "channel-id-123",
          unique_name: "dev-team",
        },
      },
    });
    const client = new CliqClient("id", "secret", "bot");
    expect(await client.resolveChannelChatId("dev-team")).toBe("CT_from_data");
  });

  it("negatively caches an unresolvable record for a bounded TTL (issue #290)", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ channelBody: { unique_name: "dev-team" } });
    const client = new CliqClient("id", "secret", "bot");

    // First call: GET performed, returns undefined, negatively cached.
    expect(await client.resolveChannelChatId("dev-team")).toBeUndefined();
    const getsAfterFirst = requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"));
    expect(getsAfterFirst).toHaveLength(1);

    // Second call within TTL: no GET performed.
    expect(await client.resolveChannelChatId("dev-team")).toBeUndefined();
    const getsAfterSecond = requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"));
    expect(getsAfterSecond).toHaveLength(1);
  });

  it("retries after negative-cache TTL expiry and recovers when id appears (issue #290)", async () => {
    const { CliqClient } = await import("./client.js");
    let currentBody: unknown = { unique_name: "dev-team" };
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
      requests.push({ url, auth });
      if (url.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), {
          status: 200,
        });
      }
      if (url.includes("/api/v2/channelsbyname/")) {
        return new Response(JSON.stringify(currentBody), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const originalNow = Date.now;
    let nowMs = 1_700_000_000_000;
    Date.now = () => nowMs;

    try {
      const client = new CliqClient("id", "secret", "bot");
      expect(await client.resolveChannelChatId("dev-team")).toBeUndefined();
      expect(requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"))).toHaveLength(1);

      // Within TTL: cached undefined, no new GET.
      nowMs += 60_000;
      expect(await client.resolveChannelChatId("dev-team")).toBeUndefined();
      expect(requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"))).toHaveLength(1);

      // Past 5-minute TTL: retried. Channel now exposes chat_id -> resolves and clears miss entry.
      nowMs += 5 * 60_000;
      currentBody = { data: { chat_id: "CT_recovered" } };
      expect(await client.resolveChannelChatId("dev-team")).toBe("CT_recovered");
      expect(requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"))).toHaveLength(2);

      // Follow-up call: positive cache serves immediately.
      expect(await client.resolveChannelChatId("dev-team")).toBe("CT_recovered");
      expect(requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"))).toHaveLength(2);
    } finally {
      Date.now = originalNow;
    }
  });

  it("does not negatively cache transient transport/API errors (issue #290)", async () => {
    const { CliqClient } = await import("./client.js");
    let shouldFail = true;
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
      requests.push({ url, auth });
      if (url.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), {
          status: 200,
        });
      }
      if (url.includes("/api/v2/channelsbyname/")) {
        if (shouldFail) {
          return new Response("server error", { status: 500 });
        }
        return new Response(JSON.stringify({ data: { chat_id: "CT_healthy" } }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const client = new CliqClient("id", "secret", "bot");
    expect(await client.resolveChannelChatId("dev-team")).toBeUndefined();
    expect(requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"))).toHaveLength(1);

    // Transport error was not recorded as a miss -> immediate retry allowed
    shouldFail = false;
    expect(await client.resolveChannelChatId("dev-team")).toBe("CT_healthy");
    expect(requests.filter((r) => r.url.includes("/api/v2/channelsbyname/"))).toHaveLength(2);
  });
});

describe("CliqClient.listChatMessages — recent chat messages (edit-recovery)", () => {
  let original: typeof fetch;
  let requests: { url: string; auth?: string }[];

  beforeEach(() => {
    setCliqClientRegistry(null);
    original = globalThis.fetch;
    requests = [];
  });
  afterEach(() => {
    globalThis.fetch = original;
  });

  function installFetch(opts: {
    messagesBody?: unknown;
    messagesStatus?: number;
  } = {}): void {
    globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
      requests.push({ url, auth });
      if (url.includes("/oauth/v2/token")) {
        // refresh-token grant: must NOT include a `scope` param.
        return new Response(JSON.stringify({ access_token: "refreshed-tok", expires_in: 3600 }), {
          status: 200,
        });
      }
      if (url.includes("/api/v2/chats/") && url.includes("/messages")) {
        const status = opts.messagesStatus ?? 200;
        if (status !== 200) {
          return new Response('{"error":"denied"}', { status });
        }
        return new Response(JSON.stringify(opts.messagesBody ?? { messages: [] }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
  }

  it("GETs /chats/{chatId}/messages with the refresh-token access token (no scope param)", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ messagesBody: { messages: [] } });
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      undefined,
      "refresh-tok",
    );
    const refs = await client.listChatMessages("CT_chat1");
    expect(refs).toEqual([]);
    // OAuth request used the refresh_token grant (no scope query param).
    const oauth = requests.find((r) => r.url.includes("/oauth/v2/token"));
    expect(oauth?.url).toContain("grant_type=refresh_token");
    expect(oauth?.url).not.toContain("scope=");
    // GET used the refreshed token.
    const get = requests.find((r) => r.url.includes("/api/v2/chats/CT_chat1/messages"));
    expect(get?.auth).toBe("Zoho-oauthtoken refreshed-tok");
    expect(get?.url).not.toContain("from=");
    expect(get?.url).toContain("limit=50");
  });

  it("parses { messages: [...] } into message refs (fallback chatId from request)", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({
      messagesBody: {
        messages: [
          { message_id: "m-1", chat_id: "CT_c", text: "hello" },
          { id: "m-2", chat_id: "CT_c" },
          { message_id: "m-3" /* no chat_id in body → falls back to request chatId "CT_c" */ },
        ],
      },
    });
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      undefined,
      "refresh-tok",
    );
    const refs = await client.listChatMessages("CT_c");
    expect(refs).toHaveLength(3);
    expect(refs[0]).toEqual({ messageId: "m-1", chatId: "CT_c", text: "hello" });
    expect(refs[1]).toEqual({ messageId: "m-2", chatId: "CT_c" });
    expect(refs[2]).toEqual({ messageId: "m-3", chatId: "CT_c" });
  });

  it("uses the request chatId as fallback when messages lack chat_id (issue #87)", async () => {
    const { CliqClient } = await import("./client.js");
    // Live-captured shape from a real org: messages have id + content.file but
    // NO chat_id per message — the chat id is only in the request URL.
    installFetch({
      messagesBody: {
        data: [
          {
            id: "1783502114151_267378657650",
            type: "file",
            sender: { name: "Gregor", id: "20098819618" },
            time: 1783502114151,
            content: {
              file: {
                name: "2020_03.png",
                type: "image/png",
                dimensions: { height: 400, width: 400, size: 8045 },
                id: "a_01016700908717835021141080_1_20098818989",
              },
              comment: "siehst du das Bild hier?",
            },
          },
        ],
      },
    });
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      undefined,
      "refresh-tok",
    );
    const refs = await client.listChatMessages("CT_request_chat");
    expect(refs).toHaveLength(1);
    expect(refs[0].chatId).toBe("CT_request_chat");
    expect(refs[0].messageId).toBe("1783502114151_267378657650");
    expect(refs[0].text).toBe("siehst du das Bild hier?");
    expect(refs[0].file).toEqual({
      id: "a_01016700908717835021141080_1_20098818989",
      name: "2020_03.png",
      type: "image/png",
      downloadUrl: undefined,
    });
  });

  it("extracts a top-level comment on attachment history entries (#412)", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({
      messagesBody: {
        data: [
          {
            id: "1783502114152_1",
            type: "attachment",
            sender: { id: "u-1" },
            comment: "top-level attachment caption",
            file: { id: "f-top", name: "photo.png", type: "image/png" },
          },
        ],
      },
    });
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      undefined,
      "refresh-tok",
    );
    const refs = await client.listChatMessages("CT_request_chat");
    expect(refs).toHaveLength(1);
    expect(refs[0].text).toBe("top-level attachment caption");
    expect(refs[0].file?.id).toBe("f-top");
  });

  it("parses nested history file ids and download URLs for voice-message variants", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({
      messagesBody: {
        data: [{
          id: "voice-message-id",
          type: "file",
          content: {
            file: {
              attachment: {
                file_id: "voice-file-id",
                file_name: "voice-sample.wav",
                content_type: "audio/wav",
              },
            },
          },
        }],
      },
    });
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      undefined,
      "refresh-tok",
    );
    const refs = await client.listChatMessages("CT_voice");
    expect(refs[0]?.file).toEqual({
      id: "voice-file-id",
      name: "voice-sample.wav",
      type: "audio/wav",
      downloadUrl: undefined,
    });
  });

  it("prefers the message's own chat_id over the request fallback", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({
      messagesBody: {
        messages: [
          { message_id: "m-own", chat_id: "CT_from_message", text: "has own chat_id" },
        ],
      },
    });
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      undefined,
      "refresh-tok",
    );
    const refs = await client.listChatMessages("CT_request");
    expect(refs).toHaveLength(1);
    expect(refs[0].chatId).toBe("CT_from_message");
  });

  it("parses a bare array response", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({
      messagesBody: [{ message_id: "x", chat_id: "CT_y" }],
    });
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      undefined,
      "refresh-tok",
    );
    const refs = await client.listChatMessages("CT_y");
    expect(refs).toEqual([{ messageId: "x", chatId: "CT_y" }]);
  });

  it("throws when no refresh token is configured", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({});
    const client = new CliqClient("id", "secret", "bot");
    await expect(client.listChatMessages("CT_c")).rejects.toThrow(/refreshToken/);
  });

  it("preserves history sender, numeric time, type, and forward metadata for bounded catch-up", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({
      messagesBody: {
        data: [{
          id: "forward-1",
          sender: { id: "u1", name: "Alice" },
          time: 1757066400000,
          type: "forwarded",
          text: "forward caption",
          forward_info: { content: { text: "original" } },
        }],
      },
    });
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "refresh-tok");
    await expect(client.listChatMessages("CT_c")).resolves.toEqual([{
      messageId: "forward-1",
      chatId: "CT_c",
      senderId: "u1",
      senderName: "Alice",
      timestamp: "2025-09-05T10:00:00.000Z",
      messageType: "forwarded",
      text: "forward caption",
      forwardInfo: { content: { text: "original" } },
      file: undefined,
    }]);
  });

  it("clamps the limit to [1, 200]", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ messagesBody: { messages: [] } });
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      undefined,
      undefined,
      "refresh-tok",
    );
    await client.listChatMessages("CT_c", { limit: 9999 });
    const get = requests.find((r) => r.url.includes("/api/v2/chats/CT_c/messages"));
    expect(get?.url).toContain("limit=200");
  });

  it("passes bounded Unix-millisecond time filters exactly once without a cursor", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ messagesBody: { data: [] } });
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "refresh-tok");
    await client.listChatMessages("CT_c", { limit: 25, fromTimeMs: 1700000000000, toTimeMs: 1700000099999, strictResponse: true });
    const urls = requests.filter((r) => r.url.includes("/api/v2/chats/CT_c/messages"));
    expect(urls).toHaveLength(1);
    const query = new URL(urls[0].url).searchParams;
    expect(Object.fromEntries(query)).toEqual({ limit: "25", fromtime: "1700000000000", totime: "1700000099999" });
  });

  it("rejects invalid or reversed times and non-integer limits before OAuth or network access", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch();
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "refresh-tok");
    for (const options of [
      { fromTimeMs: -1 }, { toTimeMs: 1.2 }, { fromTimeMs: NaN },
      { toTimeMs: Number.MAX_SAFE_INTEGER }, { fromTimeMs: 11, toTimeMs: 10 },
      { limit: NaN }, { limit: Infinity }, { limit: 1.5 },
    ]) {
      await expect(client.listChatMessages("CT_c", options)).rejects.toThrow();
    }
    expect(requests).toHaveLength(0);
  });

  it("strict explicit reads fail closed on malformed or oversized responses while legacy reads remain tolerant", async () => {
    const { CliqClient } = await import("./client.js");
    installFetch({ messagesBody: { data: [{ id: "m1" }, { text: "missing id" }] } });
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "refresh-tok");
    await expect(client.listChatMessages("CT_c", { strictResponse: true })).rejects.toThrow(/incomplete/);
    await expect(client.listChatMessages("CT_c")).resolves.toHaveLength(1);
    installFetch({ messagesBody: { data: [{ id: "m1" }, { id: "m2" }] } });
    await expect(client.listChatMessages("CT_c", { limit: 1, strictResponse: true })).rejects.toThrow(/exceeded/);
    installFetch({ messagesBody: { unexpected: [] } });
    await expect(client.listChatMessages("CT_c", { strictResponse: true })).rejects.toThrow(/invalid/);
  });
});
