import { describe, it, expect, vi } from "vitest";
import { cliqPlugin } from "./channel.js";
import {
  chunkMessage,
  normalizeCliqRouteTarget,
  resolveCliqApiVersion,
  resolveCliqConfig,
} from "./client.js";
import { setCliqClientRegistry } from "./runtime-api.js";
import type { CliqClient } from "./client.js";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { createCliqTestConfig as cfgWith } from "./test-api.js";
import { DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES } from "./media-limits.js";

describe("cliq plugin", () => {
  it("resolves account from config", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
      allowFrom: ["user1"],
    });
    const account = cliqPlugin.config.resolveAccount(cfg, undefined);
    expect(account.clientId).toBe("id");
    expect(account.botId).toBe("bot");
    expect(account.allowFrom).toEqual(["user1"]);
    expect(account.accountId).toBeNull();
    expect(account.enabled).toBe(true);
  });

  it("resolves channels.cliq.enabled and exposes it through the channel adapter", async () => {
    const enabled = cfgWith({
      enabled: true,
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const disabled = cfgWith({
      enabled: false,
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const enabledAccount = cliqPlugin.config.resolveAccount(enabled, undefined);
    const disabledAccount = cliqPlugin.config.resolveAccount(disabled, undefined);

    expect(enabledAccount.enabled).toBe(true);
    expect(disabledAccount.enabled).toBe(false);
    expect(await cliqPlugin.config.isEnabled!(enabledAccount, enabled)).toBe(true);
    expect(await cliqPlugin.config.isEnabled!(disabledAccount, disabled)).toBe(false);
    expect(await cliqPlugin.config.disabledReason!(disabledAccount, disabled)).toMatch(
      /channels\.cliq\.enabled: false/,
    );
  });

  it("defaults enabled to true when the key is omitted", async () => {
    const cfg = cfgWith({ clientId: "id", clientSecret: "secret", botId: "bot" });
    const account = cliqPlugin.config.resolveAccount(cfg, undefined);
    expect(account.enabled).toBe(true);
    expect(await cliqPlugin.config.isEnabled!(account, cfg)).toBe(true);
  });

  it("inspects configured account", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const result = cliqPlugin.config.inspectAccount!(cfg, undefined) as {
      configured: boolean;
      tokenStatus: string;
    };
    expect(result.configured).toBe(true);
    expect(result.tokenStatus).toBe("available");
  });

  it("reports missing config", () => {
    const cfg = cfgWith({});
    const result = cliqPlugin.config.inspectAccount!(cfg, undefined) as {
      configured: boolean;
      tokenStatus: string;
    };
    expect(result.configured).toBe(false);
    expect(result.tokenStatus).toBe("missing");
  });

  it("throws when required fields are missing", () => {
    const cfg = cfgWith({ clientId: "id" });
    expect(() => resolveCliqConfig(cfg)).toThrow(/clientSecret/);
  });

  it("preserves accountId when provided", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const account = resolveCliqConfig(cfg, "acct-1");
    expect(account.accountId).toBe("acct-1");
  });

  it("lists configured account ids", () => {
    const cfg = {
      channels: { cliq: { accounts: { a: {}, b: {} } } },
    } as unknown as OpenClawConfig;
    expect(cliqPlugin.config.listAccountIds(cfg).sort()).toEqual(["a", "b"]);
  });

  it("applies account config writing fields", () => {
    const cfg = cfgWith({});
    const next = cliqPlugin.setup!.applyAccountConfig({
      cfg,
      accountId: "default",
      input: {
        clientId: "cid",
        clientSecret: "sec",
        botId: "bot",
        botName: "Bot",
      },
    } as any);
    const section = (next as any).channels.cliq;
    expect(section.clientId).toBe("cid");
    expect(section.clientSecret).toBe("sec");
    expect(section.botId).toBe("bot");
    expect(section.botName).toBe("Bot");
  });

  it("advertises direct + group chat types, reply, and media capabilities", () => {
    expect(cliqPlugin.capabilities.chatTypes).toEqual(["direct", "group"]);
    expect(cliqPlugin.capabilities.reply).toBe(true);
    expect(cliqPlugin.capabilities.media).toBe(true);
  });

  it("advertises block-streaming + edit capabilities for streaming previews", () => {
    expect(cliqPlugin.capabilities.blockStreaming).toBe(true);
    expect(cliqPlugin.capabilities.edit).toBe(true);
  });

  it("wires presentation capabilities + renderPresentation + sendPayload on the outbound adapter", () => {
    const outbound = cliqPlugin.outbound as {
      presentationCapabilities?: { supported?: boolean; buttons?: boolean };
      renderPresentation?: unknown;
      sendPayload?: unknown;
    };
    expect(outbound.presentationCapabilities?.supported).toBe(true);
    expect(outbound.presentationCapabilities?.buttons).toBe(true);
    expect(typeof outbound.renderPresentation).toBe("function");
    expect(typeof outbound.sendPayload).toBe("function");
  });

  it("publishes block-streaming coalesce defaults tuned for Cliq", () => {
    const streaming = (cliqPlugin as { streaming?: { blockStreamingCoalesceDefaults?: { minChars: number; idleMs: number } } }).streaming;
    expect(streaming?.blockStreamingCoalesceDefaults).toBeDefined();
    const coalesce = streaming!.blockStreamingCoalesceDefaults!;
    expect(coalesce.minChars).toBeGreaterThan(0);
    expect(coalesce.idleMs).toBeGreaterThanOrEqual(0);
    // minChars must stay well under the 5000-char message cap so blocks flush.
    expect(coalesce.minChars).toBeLessThanOrEqual(5000);
  });

  it("resolves streaming.preview=on into blockStreaming=true on the account", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
      streaming: { preview: "on" },
    });
    const account = resolveCliqConfig(cfg);
    expect(account.blockStreaming).toBe(true);
  });

  it("resolves the OpenClaw config-set shape (issue #184)", () => {
    // `openclaw config set channels.cliq.streaming.preview on` writes a nested
    // `channels.cliq.streaming` object, not a flattened `streaming.preview` key.
    const cfg = {
      channels: {
        cliq: {
          clientId: "id",
          clientSecret: "secret",
          botId: "bot",
          streaming: { preview: "on", minEditIntervalMs: 1000 },
        },
      },
    } as unknown as OpenClawConfig;
    const account = cliqPlugin.config.resolveAccount(cfg, undefined);
    expect(account.blockStreaming).toBe(true);
    expect(account.streamingMinEditIntervalMs).toBe(1000);
  });

  it("inherits top-level streaming.preview=on into a nested account", () => {
    const cfg = {
      channels: {
        cliq: {
          clientId: "id",
          clientSecret: "secret",
          botId: "bot",
          streaming: { preview: "on" },
          accounts: {
            franzi: {
              clientId: "id-f",
              clientSecret: "secret-f",
              botId: "bot-f",
            },
          },
        },
      },
    } as unknown as OpenClawConfig;
    expect(cliqPlugin.config.resolveAccount(cfg, "franzi").blockStreaming).toBe(true);
  });

  it("defaults blockStreaming=true when streaming.preview is unset", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    expect(resolveCliqConfig(cfg).blockStreaming).toBe(true);
  });

  it("keeps blockStreaming=false when streaming.preview is explicitly off", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
      streaming: { preview: "off" },
    });
    expect(resolveCliqConfig(cfg).blockStreaming).toBe(false);
  });

  it("applies streaming config through applyAccountConfig", () => {
    const cfg = cfgWith({});
    const next = cliqPlugin.setup!.applyAccountConfig({
      cfg,
      accountId: "default",
      input: { streaming: { preview: "on" } },
    } as any);
    const section = (next as any).channels.cliq;
    expect(section.streaming).toEqual({ preview: "on" });
  });

  it("resolves streaming.minEditIntervalMs onto the account", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
      streaming: { preview: "on", minEditIntervalMs: 2_500 },
    });
    const account = resolveCliqConfig(cfg);
    expect(account.blockStreaming).toBe(true);
    expect(account.streamingMinEditIntervalMs).toBe(2_500);
  });

  it("defaults streaming.minEditIntervalMs conservatively when unset", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
      streaming: { preview: "on" },
    });
    expect(resolveCliqConfig(cfg).streamingMinEditIntervalMs).toBe(1000);
  });

  it("keeps the 1000 ms edit throttle when streaming.preview is omitted", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const account = resolveCliqConfig(cfg);
    expect(account.blockStreaming).toBe(true);
    expect(account.streamingMinEditIntervalMs).toBe(1000);
  });

  it("wires the threading adapter (not the legacy topLevelReplyToMode shape)", () => {
    const threading = cliqPlugin.threading as {
      resolveReplyToMode?: unknown;
      allowExplicitReplyTagsWhenOff?: boolean;
      buildToolContext?: unknown;
      resolveReplyTransport?: unknown;
      resolveCurrentChannelId?: unknown;
      topLevelReplyToMode?: unknown;
    };
    expect(typeof threading.resolveReplyToMode).toBe("function");
    expect(threading.allowExplicitReplyTagsWhenOff).toBe(true);
    expect(typeof threading.buildToolContext).toBe("function");
    expect(typeof threading.resolveReplyTransport).toBe("function");
    expect(typeof threading.resolveCurrentChannelId).toBe("function");
    // The broken `topLevelReplyToMode: "reply"` (treated as a channel id,
    // resolved to "off" via a non-existent cfg.channels["reply"] lookup)
    // must NOT be present — the resolver form replaces it.
    expect(threading.topLevelReplyToMode).toBeUndefined();
  });

  it("threading.resolveReplyToMode defaults to off and honors channels.cliq.replyToMode", () => {
    const threading = cliqPlugin.threading as {
      resolveReplyToMode: (p: { cfg: any; chatType?: string | null }) => string;
    };
    expect(
      threading.resolveReplyToMode({ cfg: cfgWith({ clientId: "id", clientSecret: "s", botId: "b" }), chatType: "group" }),
    ).toBe("off");
    expect(
      threading.resolveReplyToMode({
        cfg: cfgWith({ clientId: "id", clientSecret: "s", botId: "b", replyToMode: "all" }),
        chatType: "group",
      }),
    ).toBe("all");
  });

  it("wires a pairing adapter with the cliq id label", () => {
    expect(cliqPlugin.pairing).toBeDefined();
    const pairing = cliqPlugin.pairing as { idLabel?: string };
    expect(pairing.idLabel).toBe("cliqSenderId");
  });

  it("wires a heartbeat adapter with checkReady + sendTyping + clearTyping", () => {
    expect(cliqPlugin.heartbeat).toBeDefined();
    const heartbeat = cliqPlugin.heartbeat as {
      checkReady?: unknown;
      sendTyping?: unknown;
      clearTyping?: unknown;
    };
    expect(typeof heartbeat.checkReady).toBe("function");
    expect(typeof heartbeat.sendTyping).toBe("function");
    expect(typeof heartbeat.clearTyping).toBe("function");
  });

  it("applies markdown→cliq formatting on outbound sendText", async () => {
    // Reset the client registry so this test starts with no cached OAuth
    // token and the mocked fetch OAuth branch is exercised deterministically.
    setCliqClientRegistry(null);
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const seen: { url: string; body: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (init?.method === "POST") {
        seen.push({ url: urlStr, body: init.body as string });
        return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await cliqPlugin.outbound!.sendText!({
        cfg,
        to: "user-1",
        text: "**bold** and *italic*",
        accountId: undefined,
      } as any);
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toHaveLength(1);
    const parsed = JSON.parse(seen[0].body) as { text: string };
    // Markdown must be converted to Cliq-native formatting before sending.
    expect(parsed.text).toBe("*bold* and _italic_");
    // A bare target with no `cliq:` prefix defaults to group/channel delivery,
    // which now routes through the channelsbyname endpoint (no chatid key).
    expect(seen[0].url).toContain("/channelsbyname/user-1/message");
    expect(seen[0].url).toContain("bot_unique_name=bot");
    expect(parsed).not.toHaveProperty("chatid");
    expect(parsed).not.toHaveProperty("userids");
  });

  it("sendText routes DM targets via userids with isDm (issue #11)", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const seen: { url: string; body: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (init?.method === "POST") {
        seen.push({ url: urlStr, body: init.body as string });
        return new Response(JSON.stringify({ id: "msg-dm-1" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await cliqPlugin.outbound!.sendText!({
        cfg,
        to: "cliq:user:20098819618",
        text: "hello dm",
        accountId: undefined,
      } as any);
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toHaveLength(1);
    const parsed = JSON.parse(seen[0].body) as { text: string; userids?: string };
    // DMs route to the bot-message endpoint with userids (no chatid).
    expect(seen[0].url).toContain("/bots/bot/message");
    expect(parsed.userids).toBe("20098819618");
    expect(parsed).not.toHaveProperty("chatid");
  });

  it("sendText routes group chat targets through channelsbyname (issue #26)", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const seen: { url: string; body: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (init?.method === "POST") {
        seen.push({ url: urlStr, body: init.body as string });
        return new Response(JSON.stringify({ id: "msg-grp-1" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await cliqPlugin.outbound!.sendText!({
        cfg,
        to: "cliq:chat:CT_channel_chat",
        text: "hello group",
        accountId: undefined,
      } as any);
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toHaveLength(1);
    const parsed = JSON.parse(seen[0].body) as { text: string };
    // Channel posts default to v3: channelsbyname/<unique_name>/messages with
    // bot_unique_name query param and { text, sync_message: true } (issue #379).
    expect(seen[0].url).toContain("/channelsbyname/CT_channel_chat/messages");
    expect(seen[0].url).toContain("bot_unique_name=bot");
    expect(parsed).not.toHaveProperty("chatid");
    expect(parsed).not.toHaveProperty("userids");
    expect(parsed).toEqual({ text: "hello group", sync_message: true });
  });

  it("sendText routes cliq:channel:<name> through channelsbyname (issue #26)", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const seen: { url: string; body: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (init?.method === "POST") {
        seen.push({ url: urlStr, body: init.body as string });
        return new Response(JSON.stringify({ id: "msg-grp-2" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await cliqPlugin.outbound!.sendText!({
        cfg,
        to: "cliq:channel:dev-team",
        text: "hi team",
        accountId: undefined,
      } as any);
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toContain("/api/v3/channelsbyname/dev-team/messages");
    expect(seen[0].url).toContain("bot_unique_name=bot");
    expect(JSON.parse(seen[0].body)).toEqual({ text: "hi team", sync_message: true });
  });

  it("sendText uses ZohoCliq.Channels.UPDATE scope for explicit v2 channels, Webhooks.CREATE for DMs and default v3 channels", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
      apiVersion: { channelPost: "v2" },
    });
    const oauthScopes: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const scope = new URL(urlStr).searchParams.get("scope");
        oauthScopes.push(scope ?? "");
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ id: "m" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await cliqPlugin.outbound!.sendText!({ cfg, to: "cliq:user:u1", text: "dm", accountId: undefined } as any);
      setCliqClientRegistry(null);
      await cliqPlugin.outbound!.sendText!({ cfg, to: "cliq:channel:dev-team", text: "chan", accountId: undefined } as any);
    } finally {
      globalThis.fetch = original;
    }
    expect(oauthScopes).toContain("ZohoCliq.Webhooks.CREATE");
    expect(oauthScopes).toContain("ZohoCliq.Channels.UPDATE");
  });

  it("uploads an http media attachment via multipart to the bot DM API", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const seen: { url: string; method: string; body: unknown; headers: Record<string, string> }[] = [];
    const mediaBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (urlStr.includes("/media/file.png")) {
        return new Response(mediaBytes, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (init?.method === "POST") {
        const headers: Record<string, string> = {};
        const h = init.headers;
        if (h instanceof Headers) {
          h.forEach((v, k) => { headers[k.toLowerCase()] = v; });
        } else if (h && typeof h === "object") {
          for (const [k, v] of Object.entries(h as Record<string, string>)) headers[k.toLowerCase()] = v;
        }
        seen.push({ url: urlStr, method: init.method ?? "POST", body: init.body, headers });
        return new Response(JSON.stringify({ id: "msg-media-1" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      const result = await cliqPlugin.outbound!.sendMedia!({
        cfg,
        to: "cliq:user:user-1",
        text: "**see this**",
        mediaUrl: "https://example.com/media/file.png",
        accountId: undefined,
      } as any);
      expect(result.messageId).toBe("msg-media-1");
    } finally {
      globalThis.fetch = original;
    }
    // Uploads go to the dedicated Files API, never the message endpoint
    // (issue #242: /bots/{bot}/message rejects multipart outright).
    expect(seen.find((s) => s.url.includes("/bots/bot/message"))).toBeUndefined();
    const post = seen.find((s) => s.url.includes("/bots/bot/files"));
    expect(post).toBeDefined();
    const form = post!.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    // files.yml: the DM recipient is `user_id`, not the message-path `userids`.
    expect(form.get("user_id")).toBe("user-1");
    expect(form.get("userids")).toBeNull();
    // The caption must be a JSON array — a bare string returns input_json_invalid.
    expect(form.get("comments")).toBe(JSON.stringify(["*see this*"]));
    expect(form.get("chatid")).toBeNull();
    const file = form.get("files") as File;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe("file.png");
    expect(file.type).toBe("image/png");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(mediaBytes);
    // Authorization must be the OAuth token; body is a FormData (multipart) instance.
    expect(post!.headers["authorization"]).toBe("Zoho-oauthtoken tok");
  });

  it("uploads a media attachment to a channel via the channelsbyname endpoint (issue #26)", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const seen: { url: string; body: unknown }[] = [];
    const mediaBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (urlStr.includes("/media/file.png")) {
        return new Response(mediaBytes, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (init?.method === "POST") {
        seen.push({ url: urlStr, body: init.body });
        return new Response(JSON.stringify({ id: "msg-media-chan" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      const result = await cliqPlugin.outbound!.sendMedia!({
        cfg,
        to: "cliq:channel:dev-team",
        text: "see this",
        mediaUrl: "https://example.com/media/file.png",
        accountId: undefined,
      } as any);
      expect(result.messageId).toBe("msg-media-chan");
    } finally {
      globalThis.fetch = original;
    }
    const post = seen.find((s) => s.url.includes("/channelsbyname/dev-team/files"));
    expect(post).toBeDefined();
    const form = post!.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    // A channel file share identifies the sending bot through a form field
    // (files.yml), not the message endpoint's query param.
    expect(form.get("bot_unique_name")).toBe("bot");
    // Channel media posts must NOT carry a chatid or userids key (issue #26).
    expect(form.get("chatid")).toBeNull();
    expect(form.get("userids")).toBeNull();
    expect(form.get("comments")).toBe(JSON.stringify(["see this"]));
    const file = form.get("files") as File;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe("file.png");
  });

  it("reads a local media file via mediaReadFile and uploads it to a DM", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot",
    });
    const seen: { url: string; body: unknown }[] = [];
    const fileBytes = Buffer.from("hello world");
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (init?.method === "POST") {
        seen.push({ url: urlStr, body: init.body });
        return new Response(JSON.stringify({ id: "msg-media-2" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      const result = await cliqPlugin.outbound!.sendMedia!({
        cfg,
        to: "cliq:user:u-1",
        text: "doc",
        mediaUrl: "/tmp/report.txt",
        mediaReadFile: async () => fileBytes,
        accountId: undefined,
      } as any);
      expect(result.messageId).toBe("msg-media-2");
    } finally {
      globalThis.fetch = original;
    }
    const post = seen.find((s) => s.url.includes("/bots/bot/files"));
    expect(post).toBeDefined();
    const form = post!.body as FormData;
    expect(form.get("user_id")).toBe("u-1");
    expect(form.get("comments")).toBe(JSON.stringify(["doc"]));
    expect(form.get("chatid")).toBeNull();
    const file = form.get("files") as File;
    expect(file.name).toBe("report.txt");
    expect(file.type).toBe("text/plain");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array(fileBytes));
  });

  it("throws when sendMedia is called without a mediaUrl", async () => {
    const cfg = cfgWith({ clientId: "id", clientSecret: "secret", botId: "bot" });
    await expect(
      cliqPlugin.outbound!.sendMedia!({
        cfg,
        to: "user-1",
        text: "no media",
        accountId: undefined,
      } as any),
    ).rejects.toThrow(/mediaUrl/);
  });

  it("rejects an oversized remote media response before uploading (#441)", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({ clientId: "id", clientSecret: "secret", botId: "bot" });
    let canceled = false;
    let uploaded = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/media/huge.png")) {
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "content-length": String(DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES + 1),
          },
        });
      }
      uploaded = true;
      return new Response("", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      await expect(
        cliqPlugin.outbound!.sendMedia!({
          cfg,
          to: "cliq:user:user-1",
          text: "too big",
          mediaUrl: "https://example.com/media/huge.png",
          accountId: undefined,
        } as any),
      ).rejects.toThrow(/outbound limit/);
    } finally {
      globalThis.fetch = original;
    }
    expect(canceled).toBe(true);
    expect(uploaded).toBe(false);
  });
});

describe("CliqClient.sendMediaMessage v3 dead-end (issue #65)", () => {
  /**
   * v3 dead-end guard. v3 has NO byte-upload / multipart-attachment
   * mechanism: the v3 Messages post endpoints take a JSON `{ text,
   * reply_to?, sync_message? }` body (no `attachments` field), v3 has no
   * Files API (FILE_ID appears in the glossary but no endpoint exists), and
   * the only v3 image surface is a Message-Card `images` slide that accepts
   * PUBLIC HTTPS image URLs only (no raw bytes) via the Message-Card channel
   * endpoint — which posts as the authenticated USER (not the bot) and needs
   * the user-context refresh token (`Channels.CREATE`). That path is strictly
   * worse than the v2 multipart path (bot sender identity, raw bytes, any
   * MIME type) for the plugin's media-upload use case, so media posts stay on
   * `/api/v2/...` REGARDLESS of the `apiVersion` opt-in, indefinitely. This
   * test locks that invariant so a future contributor does not wire media to a
   * v3 path that cannot carry raw bytes.
   */
  it("channel media posts stay on /api/v2 multipart even when apiVersion==='v3'", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id", "secret", "bot",
      undefined, undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined, "rt-token", "v3",
    );
    const seen: { url: string; method?: string; body?: unknown; scope?: string | null; grantType?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const u = new URL(urlStr);
        seen.push({ url: "oauth", scope: u.searchParams.get("scope"), grantType: u.searchParams.get("grant_type") });
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method, body: init?.body });
      return new Response(JSON.stringify({ id: "msg-media-v3" }), { status: 200 });
    }) as typeof fetch;
    try {
      await client.sendMediaMessage({
        to: "dev-team",
        isDm: false,
        text: "img",
        attachment: { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), fileName: "file.png", mimeType: "image/png" },
      });
    } finally {
      globalThis.fetch = original;
    }
    // Channel file shares authorize with the bot scope too (files.yml) —
    // no user-context refresh token is needed anymore.
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.grantType).toBe("client_credentials");
    expect(oauth?.scope).toBe("ZohoCliq.Webhooks.CREATE");
    // And must hit the v2 channelsbyname Files endpoint, never /api/v3/.
    const post = seen.find((s) => s.method === "POST" && s.url.includes("/channelsbyname/"));
    expect(post).toBeDefined();
    expect(post!.url).toContain("/api/v2/channelsbyname/dev-team/files");
    expect(post!.url).not.toContain("/api/v3/");
    expect(post!.body).toBeInstanceOf(FormData);
    const form = post!.body as FormData;
    // The sending bot is identified by a form field on the files endpoint
    // (files.yml), not by the message endpoint's query param.
    expect(form.get("bot_unique_name")).toBe("bot");
    expect(form.get("comments")).toBe(JSON.stringify(["img"]));
    expect((form.get("files") as File).name).toBe("file.png");
  });

  it("DM media posts stay on /api/v2 multipart even when apiVersion==='v3'", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id", "secret", "bot",
      undefined, undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined, undefined, "v3",
    );
    const seen: { url: string; method?: string; scope?: string | null; grantType?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const u = new URL(urlStr);
        seen.push({ url: "oauth", scope: u.searchParams.get("scope"), grantType: u.searchParams.get("grant_type") });
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method });
      return new Response(JSON.stringify({ id: "msg-media-dm-v3" }), { status: 200 });
    }) as typeof fetch;
    try {
      await client.sendMediaMessage({
        to: "u-1",
        isDm: true,
        attachment: { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), fileName: "file.png", mimeType: "image/png" },
      });
    } finally {
      globalThis.fetch = original;
    }
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.scope).toBe("ZohoCliq.Webhooks.CREATE");
    expect(oauth?.grantType).toBe("client_credentials");
    const post = seen.find((s) => s.method === "POST" && s.url.includes("/bots/"));
    expect(post).toBeDefined();
    expect(post!.url).toContain("/api/v2/bots/bot/files");
    expect(post!.url).not.toContain("/api/v3/");
  });
});

describe("CliqClient.editMessage — Cliq message edit API (streaming preview building block)", () => {
  it("PUTs to /chats/{chatId}/messages/{messageId} with the Messages.UPDATE scope", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot");
    const seen: { url: string; method?: string; body?: string; auth?: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        // Capture the scope requested — editMessage must use Messages.UPDATE.
        const scope = new URL(urlStr).searchParams.get("scope");
        seen.push({ url: `oauth?scope=${scope}` });
        return new Response(JSON.stringify({ access_token: "edit-tok", expires_in: 3600 }), { status: 200 });
      }
      seen.push({
        url: urlStr,
        method: init?.method,
        body: init?.body as string,
        auth: (init?.headers as Record<string, string>)?.["Authorization"],
      });
      return new Response(JSON.stringify({ message_id: "m-1", chat_id: "CT_x" }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await client.editMessage({ chatId: "CT_chat1", messageId: "m-1", text: "*updated*" });
      expect(result.messageId).toBe("m-1");
      expect(result.chatId).toBe("CT_x");
    } finally {
      globalThis.fetch = original;
    }
    // The OAuth token request must have asked for the Messages.UPDATE scope.
    const oauth = seen.find((s) => s.url.startsWith("oauth?scope="));
    expect(oauth?.url).toContain("ZohoCliq.Messages.UPDATE");
    const put = seen.find((s) => s.method === "PUT");
    expect(put).toBeDefined();
    expect(put!.url).toContain("/chats/CT_chat1/messages/m-1");
    expect(put!.auth).toBe("Zoho-oauthtoken edit-tok");
    expect(JSON.parse(put!.body!)).toEqual({ text: "*updated*" });
  });

  it("classifies a 400 format error as format_rejected (no retry fallback inside editMessage)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, {
      maxAttempts: 2,
      baseDelayMs: 1,
      maxDelayMs: 5,
      sleep: async () => {},
      random: () => 0.1,
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      return new Response("invalid markdown format", { status: 400 });
    }) as typeof fetch;
    try {
      await expect(
        client.editMessage({ chatId: "CT_chat1", messageId: "m-1", text: "x" }),
      ).rejects.toMatchObject({ kind: "format_rejected", status: 400 });
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("CliqClient.sendChatActivity — native v3 typing (issue #178)", () => {
  it("POSTs {action:typing} to /api/v3/chats/{chatId}/activities with a refresh-token grant", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined,
      "rt-secret",
    );
    const seen: { url: string; method?: string; body?: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      seen.push({ url: urlStr, method: init?.method, body: init?.body as string });
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "rt-tok", expires_in: 3600 }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      await client.sendChatActivity({ chatId: "CT_dm", action: "typing" });
    } finally {
      globalThis.fetch = original;
    }
    const oauth = seen.find((s) => s.url.includes("/oauth/v2/token"));
    expect(oauth?.url).toContain("grant_type=refresh_token");
    const post = seen.find((s) => s.method === "POST" && s.url.includes("/activities"));
    expect(post).toBeDefined();
    expect(post!.url).toContain("/api/v3/chats/CT_dm/activities");
    expect(JSON.parse(post!.body!)).toEqual({ action: "typing" });
  });

  it("throws CliqSendError on a 429 without retrying", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5, sleep: async () => {}, random: () => 0 },
      undefined,
      "rt-secret",
    );
    let activityCalls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      activityCalls++;
      return new Response("rate", { status: 429, headers: { "Retry-After": "2" } });
    }) as typeof fetch;
    try {
      await expect(
        client.sendChatActivity({ chatId: "CT_dm", action: "typing" }),
      ).rejects.toMatchObject({ status: 429, kind: "transient" });
      expect(activityCalls).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("CliqClient.sendMessage message-ref parsing", () => {
  it("extracts messageId + chatId from a bot-DM message_details response", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot");
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      const body = JSON.parse(init?.body as string) as { userids?: string };
      return new Response(
        JSON.stringify({
          message_details: { [body.userids!]: { chat_id: "CT_dm-1", message_id: "msg-99" } },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    try {
      const result = await client.sendMessage({ to: "u-1", isDm: true, text: "hi" });
      expect(result.messageId).toBe("msg-99");
      expect(result.chatId).toBe("CT_dm-1");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("extracts messageId from a top-level { id } channel response", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot");
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "msg-chan-1" }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await client.sendMessage({ to: "CT_channel", isDm: false, text: "hi" });
      expect(result.messageId).toBe("msg-chan-1");
      expect(result.chatId).toBeUndefined();
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("CliqClient.sendMessage v3 channel post (apiVersion==='v3')", () => {
  it("POSTs to /api/v3/channelsbyname/{name}/messages with the Webhooks.CREATE scope (no refresh token)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    // v3 channel post opts in via the 9th constructor param.
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, undefined, "v3");
    const seen: { url: string; method?: string; body?: string; scope?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const scope = new URL(urlStr).searchParams.get("scope");
        seen.push({ url: "oauth", scope });
        return new Response(JSON.stringify({ access_token: "v3-tok", expires_in: 3600 }), { status: 200 });
      }
      seen.push({
        url: urlStr,
        method: init?.method,
        body: init?.body as string,
      });
      // Live v3 channel response with sync_message: 200 { message_id } (issue #379).
      return new Response(JSON.stringify({ message_id: "1797929349257%2019812888713" }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await client.sendMessage({ to: "dev-team", isDm: false, text: "hello v3" });
      expect(result.messageId).toBe("1797929349257 19812888713");
      expect(result.chatId).toBeUndefined();
    } finally {
      globalThis.fetch = original;
    }
    // OAuth must use the Webhooks.CREATE scope (client_credentials) — NOT Channels.UPDATE.
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.scope).toBe("ZohoCliq.Webhooks.CREATE");
    // The send must hit the v3 channelsbyname messages endpoint.
    const post = seen.find((s) => s.method === "POST" && s.url.includes("/channelsbyname/"));
    expect(post).toBeDefined();
    expect(post!.url).toContain("/api/v3/channelsbyname/dev-team/messages");
    expect(post!.url).toContain("bot_unique_name=bot");
    // The body is the v3 shape: { text, sync_message } (no userids, no chatid).
    expect(JSON.parse(post!.body!)).toEqual({ text: "hello v3", sync_message: true });
  });

  it("defaults to v3 channel post with sync_message: true when apiVersion is unset", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot");
    const seen: { url: string; method?: string; body?: string; scope?: string | null; grantType?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const u = new URL(urlStr);
        seen.push({ url: "oauth", scope: u.searchParams.get("scope"), grantType: u.searchParams.get("grant_type") });
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method, body: init?.body as string });
      return new Response(JSON.stringify({ message_id: "1797929349257%2019812888713" }), { status: 200 });
    }) as typeof fetch;
    let ref;
    try {
      ref = await client.sendMessage({ to: "dev-team", isDm: false, text: "hi" });
    } finally {
      globalThis.fetch = original;
    }
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.grantType).toBe("client_credentials");
    expect(oauth?.scope).toBe("ZohoCliq.Webhooks.CREATE");
    const post = seen.find((s) => s.method === "POST");
    expect(post?.url).toContain("/api/v3/channelsbyname/dev-team/messages?bot_unique_name=bot");
    expect(JSON.parse(post!.body!)).toEqual({ text: "hi", sync_message: true });
    expect(ref).toEqual({ messageId: "1797929349257 19812888713", chatId: undefined });
  });

  it("explicit apiVersion channelPost='v2' keeps v2 endpoint, Channels.UPDATE scope, and { text } body (no sync_message)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "rt-tok", { channelPost: "v2" });
    const seen: { url: string; method?: string; body?: string; scope?: string | null; grantType?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const u = new URL(urlStr);
        seen.push({ url: "oauth", scope: u.searchParams.get("scope"), grantType: u.searchParams.get("grant_type") });
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method, body: init?.body as string });
      return new Response(JSON.stringify({ id: "msg-v2" }), { status: 200 });
    }) as typeof fetch;
    let ref;
    try {
      ref = await client.sendMessage({ to: "dev-team", isDm: false, text: "hi" });
    } finally {
      globalThis.fetch = original;
    }
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.grantType).toBe("refresh_token");
    expect(oauth?.scope).toBeNull();
    const post = seen.find((s) => s.method === "POST");
    expect(post?.url).toContain("/api/v2/channelsbyname/dev-team/message?bot_unique_name=bot");
    expect(JSON.parse(post!.body!)).toEqual({ text: "hi" });
    expect(ref).toEqual({ messageId: "msg-v2", chatId: undefined });
  });

  it("decodes v3 channel { message_id } once and re-encodes %20 exactly once on editMessage", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "rt-tok");
    const seen: { url: string; method?: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method });
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ message_id: "1797929349257%2019812888713" }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      const ref = await client.sendMessage({ to: "dev-team", isDm: false, text: "💭 …" });
      expect(ref.messageId).toBe("1797929349257 19812888713");
      await client.editMessage({ chatId: "CT_chan", messageId: ref.messageId!, text: "done" });
    } finally {
      globalThis.fetch = original;
    }
    const put = seen.find((s) => s.method === "PUT");
    expect(put?.url).toContain("/api/v2/chats/CT_chan/messages/1797929349257%2019812888713");
    expect(put?.url).not.toContain("%2520");
  });

  it("v3 channel post still uses client_credentials Webhooks.CREATE even when a refresh token is configured", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "rt-token", "v3");
    const seen: { url: string; scope?: string | null; grantType?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const u = new URL(urlStr);
        seen.push({ url: "oauth", scope: u.searchParams.get("scope"), grantType: u.searchParams.get("grant_type") });
        return new Response(JSON.stringify({ access_token: "v3-tok", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ "Response Code": "204 No response" }), { status: 200 });
    }) as typeof fetch;
    try {
      await client.sendMessage({ to: "dev-team", isDm: false, text: "hi" });
    } finally {
      globalThis.fetch = original;
    }
    // v3 channel post must NOT use the refresh-token grant even when one is configured.
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.grantType).toBe("client_credentials");
    expect(oauth?.scope).toBe("ZohoCliq.Webhooks.CREATE");
  });
});

describe("CliqClient.sendMessage v3 bot DM post (dmPost resolves to v3)", () => {
  it("POSTs to /api/v3/bots/{botId}/messages with userids + sync_message, Webhooks.CREATE scope (no refresh token), and parses message_details into a message ref", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    // v3 DM opts in via the 9th constructor param. The default (unset) also
    // resolves dmPost to v3, but the explicit string keeps this test focused.
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, undefined, "v3");
    const seen: { url: string; method?: string; body?: string; scope?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const scope = new URL(urlStr).searchParams.get("scope");
        seen.push({ url: "oauth", scope });
        return new Response(JSON.stringify({ access_token: "v3-dm-tok", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method, body: init?.body as string });
      // Captured live v3 bot-DM sync_message response: the message_id is
      // URL-encoded (`%20` = a space) and nested under message_details.<uid>.
      return new Response(
        JSON.stringify({
          user_ids: ["20098819618"],
          message_details: {
            "20098819618": {
              chat_id: "CT_dm-B2",
              message_id: "1783489987995%20224416859547",
            },
          },
          users: ["20098819618"],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    let result;
    try {
      result = await client.sendMessage({ to: "20098819618", isDm: true, text: "hi v3 dm" });
    } finally {
      globalThis.fetch = original;
    }
    // OAuth must use the Webhooks.CREATE scope (client_credentials) — NOT a refresh-token grant.
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.scope).toBe("ZohoCliq.Webhooks.CREATE");
    // The send must hit the v3 bot-message endpoint (bot id in the path → posts AS the bot).
    const post = seen.find((s) => s.method === "POST" && s.url.includes("/bots/bot/messages"));
    expect(post).toBeDefined();
    expect(post!.url).toContain("/api/v3/bots/bot/messages");
    // The body uses `userids` (v2-style, NO underscore) — a `user_ids` key is
    // rejected by the live endpoint with `extra_key_found`.
    expect(JSON.parse(post!.body!)).toEqual({ text: "hi v3 dm", userids: "20098819618", sync_message: true });
    // The v3 sync_message response (message_details.<uid>) is parsed into a
    // message ref, with the URL-encoded message_id decoded once.
    expect(result).toEqual({
      messageId: "1783489987995 224416859547",
      chatId: "CT_dm-B2",
    });
  });

  it("defaults to v3 bot DM when apiVersion is unset (dmPost default = v3)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot");
    const seen: { url: string; method?: string; body?: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method, body: init?.body as string });
      return new Response(
        JSON.stringify({ message_details: { "u1": { chat_id: "CT_d", message_id: "m1" } } }),
        { status: 200 },
      );
    }) as typeof fetch;
    let result;
    try {
      result = await client.sendMessage({ to: "u1", isDm: true, text: "hi" });
    } finally {
      globalThis.fetch = original;
    }
    // Default dmPost = v3 → v3 bot-message endpoint + userids + sync_message.
    const post = seen.find((s) => s.method === "POST" && s.url.includes("/bots/bot/messages"));
    expect(post).toBeDefined();
    expect(post!.url).toContain("/api/v3/bots/bot/messages");
    expect(JSON.parse(post!.body!)).toEqual({ text: "hi", userids: "u1", sync_message: true });
    expect(result).toEqual({ messageId: "m1", chatId: "CT_d" });
  });

  it("opts back to v2 bot DM via apiVersion { dmPost: 'v2' } (v2 userids + /api/v2/bots/{botId}/message)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, undefined, { dmPost: "v2" });
    const seen: { url: string; method?: string; body?: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method, body: init?.body as string });
      // v2 DM response: { message_details: { <userId>: { chat_id, message_id } } }.
      return new Response(
        JSON.stringify({ message_details: { "20098819618": { chat_id: "CT_dm", message_id: "v2-msg" } } }),
        { status: 200 },
      );
    }) as typeof fetch;
    let result;
    try {
      result = await client.sendMessage({ to: "20098819618", isDm: true, text: "hi" });
    } finally {
      globalThis.fetch = original;
    }
    const post = seen.find((s) => s.method === "POST" && s.url.includes("/bots/bot/message"));
    expect(post).toBeDefined();
    expect(post!.url).toContain("/api/v2/bots/bot/message");
    expect(JSON.parse(post!.body!)).toEqual({ text: "hi", userids: "20098819618" });
    expect(result).toEqual({ messageId: "v2-msg", chatId: "CT_dm" });
  });

  it("v3 bot DM still uses client_credentials Webhooks.CREATE even when a refresh token is configured", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "rt-token", "v3");
    const seen: { url: string; scope?: string | null; grantType?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const u = new URL(urlStr);
        seen.push({ url: "oauth", scope: u.searchParams.get("scope"), grantType: u.searchParams.get("grant_type") });
        return new Response(JSON.stringify({ access_token: "v3-dm-tok", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { message_id: "m", chat_id: "c" } }), { status: 200 });
    }) as typeof fetch;
    try {
      await client.sendMessage({ to: "u1", isDm: true, text: "hi" });
    } finally {
      globalThis.fetch = original;
    }
    // v3 DM must NOT use the refresh-token grant even when one is configured.
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.grantType).toBe("client_credentials");
    expect(oauth?.scope).toBe("ZohoCliq.Webhooks.CREATE");
  });

  it("v3 bot DM tolerates a 204 No response (no message id) — live-edit degrades to block-streaming", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, undefined, "v3");
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ "Response Code": "204 No response" }), { status: 200 });
    }) as typeof fetch;
    let result;
    try {
      result = await client.sendMessage({ to: "u1", isDm: true, text: "hi" });
    } finally {
      globalThis.fetch = original;
    }
    // No message id / chat id in a 204 response → undefined ref (no throw).
    expect(result).toEqual({});
  });
});

describe("CliqClient.deleteMessage v3 (apiVersion==='v3')", () => {
  it("DELETEs to /api/v3/chats/{chatId}/messagess?message_ids=<id> with the Messages.DELETE scope (refresh-token grant)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    // v3 delete opts in via the 9th constructor param (apiVersion). A
    // refreshToken (8th param) is required because Messages.DELETE is a
    // user-context scope (same constraint as Messages.UPDATE — issue #27).
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined,
      "rt-secret",
      "v3",
    );
    const seen: { url: string; method?: string; grantType?: string | null; scope?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const u = new URL(urlStr);
        seen.push({
          url: "oauth",
          grantType: u.searchParams.get("grant_type"),
          scope: u.searchParams.get("scope"),
        });
        return new Response(JSON.stringify({ access_token: "v3-del-tok", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method });
      // v3 delete-multiple 2xx response: per-message result list.
      return new Response(
        JSON.stringify({
          type: "message.delete_result",
          data: [{ id: "msg-1", status: "success" }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    let ok: boolean | undefined;
    try {
      ok = await client.deleteMessage({ chatId: "CT_chat", messageId: "msg-1" });
    } finally {
      globalThis.fetch = original;
    }
    expect(ok).toBe(true);
    // OAuth must use the refresh-token grant (NOT client_credentials) because
    // Messages.DELETE is a user-context scope.
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.grantType).toBe("refresh_token");
    // No per-scope param on a refresh-token request (carries consented scopes).
    expect(oauth?.scope).toBeNull();
    // The delete must hit the v3 bulk-delete endpoint (path `messagess`, query
    // `message_ids=<id>`, no body).
    const del = seen.find((s) => s.method === "DELETE" && s.url.includes("/chats/"));
    expect(del).toBeDefined();
    expect(del!.url).toContain("/api/v3/chats/CT_chat/messagess");
    expect(del!.url).toContain("message_ids=msg-1");
  });

  it("returns false on a 2xx whose data[0].status === 'failed' (logical failure, no throw)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined,
      "rt-secret",
      "v3",
    );
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      // 2xx but the per-message delete failed (e.g. access_denied).
      return new Response(
        JSON.stringify({
          type: "message.delete_result",
          data: [{ id: "msg-x", status: "failed", error: { code: "access_denied", message: "no perms" } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    let ok: boolean | undefined;
    try {
      ok = await client.deleteMessage({ chatId: "CT_c", messageId: "msg-x" });
    } finally {
      globalThis.fetch = original;
    }
    expect(ok).toBe(false);
  });

  it("returns false on a 2xx with no/empty data array (defensive, no throw)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined,
      "rt-secret",
      "v3",
    );
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ type: "message.delete_result", data: [] }), { status: 200 });
    }) as typeof fetch;
    let ok: boolean | undefined;
    try {
      ok = await client.deleteMessage({ chatId: "CT_c", messageId: "msg-y" });
    } finally {
      globalThis.fetch = original;
    }
    expect(ok).toBe(false);
  });

  it("defaults to v2 single-message delete when apiVersion is unset (Messages.UPDATE scope, refresh-token grant)", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined,
      "rt-secret",
    );
    const seen: { url: string; method?: string; scope?: string | null; grantType?: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        const u = new URL(urlStr);
        seen.push({ url: "oauth", scope: u.searchParams.get("scope"), grantType: u.searchParams.get("grant_type") });
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method });
      // v2 single-message delete returns 204 No Content on success.
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    let ok: boolean | undefined;
    try {
      ok = await client.deleteMessage({ chatId: "CT_c", messageId: "m" });
    } finally {
      globalThis.fetch = original;
    }
    expect(ok).toBe(true);
    const oauth = seen.find((s) => s.url === "oauth");
    expect(oauth?.grantType).toBe("refresh_token");
    // The v2 delete path uses the refresh-token grant (which carries consented
    // scopes — no per-scope param), routing through Messages.UPDATE.
    expect(oauth?.scope).toBeNull();
    const del = seen.find((s) => s.method === "DELETE" && s.url.includes("/chats/"));
    expect(del).toBeDefined();
    expect(del!.url).toContain("/api/v2/chats/CT_c/messages/m");
  });

  it("throws on a fatal 4xx (no retry, no fallback) — matches v2 delete behavior", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined,
      "rt-secret",
      "v3",
    );
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      return new Response("chat_not_found", { status: 404 });
    }) as typeof fetch;
    try {
      await expect(
        client.deleteMessage({ chatId: "CT_missing", messageId: "m" }),
      ).rejects.toMatchObject({ kind: "fatal", status: 404 });
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("CliqClient placeholder delete cleanup (issue #352)", () => {
  const REFUSAL_BODY = JSON.stringify({
    message: "Unerwarteter Fehler beim Löschen der Mitteilung.",
    code: "message_delete_failed",
  });
  const retry = {
    maxAttempts: 1,
    baseDelayMs: 1,
    maxDelayMs: 1,
    sleep: async () => {},
    random: () => 0,
  };

  function capturingLogger() {
    const lines: { level: string; msg: string }[] = [];
    const logger = {
      debug: (msg: string) => lines.push({ level: "debug", msg }),
      info: (msg: string) => lines.push({ level: "info", msg }),
      warn: (msg: string) => lines.push({ level: "warn", msg }),
      error: (msg: string) => lines.push({ level: "error", msg }),
    };
    return { logger, lines };
  }

  function mockFetch(
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ): () => void {
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      return handler(urlStr, init);
    }) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }

  async function withClient(
    version: "v2" | "v3",
    run: (client: CliqClient, logger: ReturnType<typeof capturingLogger>) => Promise<void>,
  ): Promise<void> {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const captured = capturingLogger();
    const client = new CliqClient(
      "id",
      "secret",
      "bot",
      undefined,
      undefined,
      retry,
      captured.logger,
      "rt-secret",
      version === "v3" ? "v3" : undefined,
    );
    await run(client, captured);
  }

  it.each(["v2", "v3"] as const)(
    "%s delete issues the actual DELETE request and returns true on success",
    async (version) => {
      const seen: { url: string; method?: string }[] = [];
      const restore = mockFetch((url, init) => {
        seen.push({ url, method: init?.method });
        if (version === "v3") {
          return new Response(
            JSON.stringify({ type: "message.delete_result", data: [{ id: "msg-1", status: "success" }] }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 204 });
      });
      try {
        await withClient(version, async (client) => {
          await expect(client.deleteMessage({ chatId: "CT_chat", messageId: "msg-1" })).resolves.toBe(true);
        });
      } finally {
        restore();
      }
      const del = seen.find((entry) => entry.method === "DELETE");
      expect(del).toBeDefined();
      if (version === "v3") {
        expect(del!.url).toContain("/api/v3/chats/CT_chat/messagess");
        expect(del!.url).toContain("message_ids=msg-1");
      } else {
        expect(del!.url).toContain("/api/v2/chats/CT_chat/messages/msg-1");
      }
    },
  );

  it.each(["v2", "v3"] as const)(
    "%s classifies the exact message_delete_failed code as delete_unsupported and logs it at warn without the raw body",
    async (version) => {
      const restore = mockFetch(() => new Response(REFUSAL_BODY, { status: 400 }));
      try {
        await withClient(version, async (client, { lines }) => {
          await expect(
            client.deleteMessage({ chatId: "CT_chat", messageId: "msg-1" }),
          ).rejects.toMatchObject({ kind: "delete_unsupported", status: 400 });
          const errors = lines.filter((line) => line.level === "error");
          expect(errors).toHaveLength(0);
          const warnings = lines.filter((line) => line.level === "warn").map((line) => line.msg);
          expect(warnings.some((msg) => msg.includes("delete_unsupported"))).toBe(true);
          for (const line of lines) {
            expect(line.msg).not.toContain(REFUSAL_BODY);
            expect(line.msg).not.toContain("Unerwarteter Fehler");
            expect(line.msg).not.toContain("body=");
          }
        });
      } finally {
        restore();
      }
    },
  );

  it.each(["v2", "v3"] as const)(
    "%s treats an unrelated 400 as a fatal delete error",
    async (version) => {
      const restore = mockFetch(
        () => new Response(JSON.stringify({ message: "Bad Request" }), { status: 400 }),
      );
      try {
        await withClient(version, async (client) => {
          await expect(
            client.deleteMessage({ chatId: "CT_chat", messageId: "msg-1" }),
          ).rejects.toMatchObject({ kind: "fatal", status: 400 });
        });
      } finally {
        restore();
      }
    },
  );

  it.each(["v2", "v3"] as const)(
    "%s skips further cleanup deletes for a refused chat but not for another chat, while deleteMessage always retries HTTP",
    async (version) => {
      const deletes: string[] = [];
      const restore = mockFetch((url, init) => {
        if (init?.method === "DELETE") deletes.push(url);
        return new Response(REFUSAL_BODY, { status: 400 });
      });
      try {
        await withClient(version, async (client) => {
          await expect(
            client.deletePlaceholderCleanup({ chatId: "CT_a", messageId: "ph-1" }),
          ).rejects.toMatchObject({ kind: "delete_unsupported" });
          await expect(
            client.deletePlaceholderCleanup({ chatId: "CT_a", messageId: "ph-2" }),
          ).resolves.toBe(false);
          await expect(
            client.deletePlaceholderCleanup({ chatId: "CT_b", messageId: "ph-3" }),
          ).rejects.toMatchObject({ kind: "delete_unsupported" });
          await expect(
            client.deleteMessage({ chatId: "CT_a", messageId: "ph-4" }),
          ).rejects.toMatchObject({ kind: "delete_unsupported" });
        });
      } finally {
        restore();
      }
      expect(deletes).toHaveLength(3);
      expect(deletes.filter((url) => url.includes("CT_a"))).toHaveLength(2);
      expect(deletes.filter((url) => url.includes("CT_b"))).toHaveLength(1);
    },
  );

  it("keeps the refusal memo for the lifetime of a cached client and isolates it per client", async () => {
    setCliqClientRegistry(null);
    const { CliqClientRegistry, resolveCliqClient } = await import("./runtime-api.js");
    const deletes: string[] = [];
    const restore = mockFetch((url, init) => {
      if (init?.method === "DELETE") deletes.push(url);
      return new Response(REFUSAL_BODY, { status: 400 });
    });
    const account = resolveCliqConfig(
      cfgWith({ clientId: "id", clientSecret: "secret", botId: "bot", refreshToken: "rt-secret" }),
    );
    try {
      const cached = resolveCliqClient(account);
      await expect(
        cached.deletePlaceholderCleanup({ chatId: "CT_a", messageId: "ph-1" }),
      ).rejects.toMatchObject({ kind: "delete_unsupported" });
      await expect(
        resolveCliqClient(account).deletePlaceholderCleanup({ chatId: "CT_a", messageId: "ph-2" }),
      ).resolves.toBe(false);

      const fresh = new CliqClientRegistry().getOrCreate(account);
      await expect(
        fresh.deletePlaceholderCleanup({ chatId: "CT_a", messageId: "ph-3" }),
      ).rejects.toMatchObject({ kind: "delete_unsupported" });
    } finally {
      restore();
      setCliqClientRegistry(null);
    }
    expect(deletes).toHaveLength(2);
  });

});

describe("resolveCliqApiVersion — per-family resolution + locked v2 families", () => {
  it("applies built-in defaults when config is unset (dmPost=v3, channelPost=v3, others v2)", () => {
    expect(resolveCliqApiVersion(undefined, "dmPost")).toBe("v3");
    expect(resolveCliqApiVersion(undefined, "channelPost")).toBe("v3");
    expect(resolveCliqApiVersion(undefined, "channelCard")).toBe("v2");
    expect(resolveCliqApiVersion(undefined, "delete")).toBe("v2");
  });

  it("a string 'v3' forces ALL migratable families to v3 (global override)", () => {
    for (const fam of ["dmPost", "channelPost", "channelCard", "delete"] as const) {
      expect(resolveCliqApiVersion("v3", fam)).toBe("v3");
    }
  });

  it("a string 'v2' forces ALL migratable families to v2", () => {
    expect(resolveCliqApiVersion("v2", "dmPost")).toBe("v2");
    expect(resolveCliqApiVersion("v2", "channelPost")).toBe("v2");
  });

  it("a per-family object overrides only the named families (others keep defaults)", () => {
    const cfg = { dmPost: "v2", channelPost: "v3" } as const;
    expect(resolveCliqApiVersion(cfg, "dmPost")).toBe("v2");
    expect(resolveCliqApiVersion(cfg, "channelPost")).toBe("v3");
    // channelCard + delete unset → built-in defaults (v2).
    expect(resolveCliqApiVersion(cfg, "channelCard")).toBe("v2");
    expect(resolveCliqApiVersion(cfg, "delete")).toBe("v2");
  });

  it("an unknown per-family value falls back to the family default (never throws)", () => {
    const cfg = { dmPost: "v9" as unknown as "v3" };
    expect(resolveCliqApiVersion(cfg, "dmPost")).toBe("v3");
  });
});

describe("CliqClient locked-v2 families — never route to v3 (issue #85)", () => {
  // The edit / chat-id-resolution / message-list families have NO v3 endpoint
  // (confirmed against the v3 REST docs). They never consult `resolveApiVersion`
  // and stay on `/api/v2/...` regardless of the apiVersion config — locked so a
  // future change can't accidentally route them to a non-existent v3 path.

  it("editMessage stays on /api/v2/chats/{chatId}/messages/{messageId} even when apiVersion==='v3'", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id", "secret", "bot", undefined, undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined, "rt-secret", "v3",
    );
    const seen: { url: string; method?: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      seen.push({ url: urlStr, method: init?.method });
      return new Response(JSON.stringify({ id: "edited" }), { status: 200 });
    }) as typeof fetch;
    try {
      await client.editMessage({ chatId: "CT_c", messageId: "m1", text: "edited" });
    } finally {
      globalThis.fetch = original;
    }
    const put = seen.find((s) => s.method === "PUT");
    expect(put).toBeDefined();
    expect(put!.url).toContain("/api/v2/chats/CT_c/messages/m1");
    expect(put!.url).not.toContain("/api/v3/");
  });

  it("resolveChannelChatId stays on /api/v2/channelsbyname/{name} even when apiVersion==='v3'", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    const client = new CliqClient(
      "id", "secret", "bot", undefined, undefined,
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
      undefined, "rt-secret", "v3",
    );
    const seen: { url: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      seen.push({ url: urlStr });
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ channel_id: "CT_chan" }), { status: 200 });
    }) as typeof fetch;
    try {
      await client.resolveChannelChatId("dev-team");
    } catch {
      // resolveChannelChatId never throws; ignore.
    } finally {
      globalThis.fetch = original;
    }
    const get = seen.find((s) => s.url.includes("/channelsbyname/dev-team"));
    expect(get).toBeDefined();
    expect(get!.url).toContain("/api/v2/channelsbyname/dev-team");
    expect(get!.url).not.toContain("/api/v3/");
  });
});

describe("v3 DM message_id → v2 edit URL round-trip (issue #85, %20 handling)", () => {
  // The v3 bot-DM sync_message response URL-encodes the message_id (e.g.
  // `1783489987995%20224416859547` — `%20` = a space). parseCliqMessageRef
  // decodes it once; the v2 edit URL builder (editMessage) re-encodes it
  // exactly once via encodeURIComponent — no double-encode / stray `%2520`.

  it("a v3 DM send returns a decoded message_id, and editMessage encodes it exactly once", async () => {
    setCliqClientRegistry(null);
    const { CliqClient } = await import("./client.js");
    // dmPost defaults to v3 — no apiVersion needed.
    const client = new CliqClient("id", "secret", "bot", undefined, undefined, undefined, undefined, "rt-secret");
    let sendResponse = "";
    const seenUrls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      seenUrls.push(urlStr);
      sendResponse = JSON.stringify({
        message_details: { "u1": { chat_id: "CT_dm-B2", message_id: "1783489987995%20224416859547" } },
      });
      // First POST = the DM send; subsequent PUT = the edit.
      if (init?.method === "PUT") {
        return new Response(JSON.stringify({ id: "edited" }), { status: 200 });
      }
      return new Response(sendResponse, { status: 200 });
    }) as typeof fetch;
    let ref;
    try {
      ref = await client.sendMessage({ to: "u1", isDm: true, text: "draft" });
      // The decoded message_id (space, not %20).
      expect(ref.messageId).toBe("1783489987995 224416859547");
      expect(ref.chatId).toBe("CT_dm-B2");
      await client.editMessage({ chatId: ref.chatId!, messageId: ref.messageId!, text: "final" });
    } finally {
      globalThis.fetch = original;
    }
    // The edit URL must encode the message_id exactly once (`%20`, NOT `%2520`).
    const editUrl = seenUrls.find((u) => u.includes("/api/v2/chats/CT_dm-B2/messages/"));
    expect(editUrl).toBeDefined();
    expect(editUrl!).toContain("/api/v2/chats/CT_dm-B2/messages/1783489987995%20224416859547");
    expect(editUrl!).not.toContain("%2520");
  });
});

describe("normalizeCliqRouteTarget (issue #11)", () => {
  it("routes cliq:user:<id> to a DM user target", () => {
    expect(normalizeCliqRouteTarget("cliq:user:20098819618")).toEqual({
      to: "20098819618",
      isDm: true,
    });
  });

  it("routes cliq:dm:<id> to a DM user target", () => {
    expect(normalizeCliqRouteTarget("cliq:dm:20098819618")).toEqual({
      to: "20098819618",
      isDm: true,
    });
  });

  it("routes cliq:chat:<id> to a group chat target", () => {
    expect(normalizeCliqRouteTarget("cliq:chat:CT_channel_chat")).toEqual({
      to: "CT_channel_chat",
      isDm: false,
    });
  });

  it("routes cliq:channel:<name> to a group chat target", () => {
    expect(normalizeCliqRouteTarget("cliq:channel:dev-team")).toEqual({
      to: "dev-team",
      isDm: false,
    });
  });

  it("routes Core-stripped channel:<name> to the same group target", () => {
    expect(normalizeCliqRouteTarget("channel:dev-team")).toEqual({
      to: "dev-team",
      isDm: false,
    });
  });

  it("routes Core-stripped user:<id> to a DM user target", () => {
    expect(normalizeCliqRouteTarget("user:20000000001")).toEqual({
      to: "20000000001",
      isDm: true,
    });
  });

  it("defaults a bare id to group delivery (backward compat)", () => {
    expect(normalizeCliqRouteTarget("20098819618")).toEqual({
      to: "20098819618",
      isDm: false,
    });
  });

  it("handles empty input", () => {
    expect(normalizeCliqRouteTarget("")).toEqual({ to: "", isDm: false });
  });
});

describe("chunkMessage", () => {
  it("returns single chunk when under limit", () => {
    expect(chunkMessage("hello")).toEqual(["hello"]);
  });

  it("splits long text on newline boundaries", () => {
    const line = "x".repeat(80) + "\n";
    const text = line.repeat(100);
    const chunks = chunkMessage(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(text);
  });

  it("falls back to hard cut when no newline", () => {
    const text = "x".repeat(1200);
    const chunks = chunkMessage(text, 500);
    expect(chunks.length).toBe(3);
    expect(chunks.join("")).toBe(text);
  });
});

describe("outbound error classification + retry (Closes #15)", () => {
  function mockFetchSeq(statuses: number[], opts?: { bodies?: string[]; retryAfter?: string }) {
    const calls: { url: string; body: string }[] = [];
    const original = globalThis.fetch;
    const bodies = opts?.bodies ?? statuses.map(() => JSON.stringify({ id: "m-1" }));
    let i = 0;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      const status = statuses[Math.min(i, statuses.length - 1)];
      const body = bodies[Math.min(i, bodies.length - 1)];
      calls.push({ url: urlStr, body: init?.body as string });
      i++;
      const headers: Record<string, string> = {};
      if (opts?.retryAfter) headers["retry-after"] = opts.retryAfter;
      return new Response(body, { status, headers });
    }) as typeof fetch;
    return {
      calls,
      restore: () => { globalThis.fetch = original; },
    };
  }

  it("retries transient (5xx) then succeeds on a follow-up 200", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({ clientId: "id", clientSecret: "secret", botId: "bot" });
    const mock = mockFetchSeq([500, 200]);
    try {
      // Patch the client factory to use a fast backoff for this test.
      const { setCliqClientRegistry, getCliqClientRegistry } = await import("./runtime-api.js");
      setCliqClientRegistry(null);
      // Inject a client with a tiny sleep so the test runs fast.
      const { CliqClient } = await import("./client.js");
      const fastClient = new CliqClient("id", "secret", "bot", undefined, undefined, {
        maxAttempts: 3,
        baseDelayMs: 1,
        maxDelayMs: 5,
        sleep: async () => {},
        random: () => 0.1,
      });
      // Reach into the registry cache and replace the client the outbound path resolves.
      const reg = getCliqClientRegistry();
      (reg as unknown as { clients: Map<string, unknown> }).clients.set("cc:id:bot", fastClient);
      await cliqPlugin.outbound!.sendText!({
        cfg,
        to: "cliq:user:user-1",
        text: "hello",
        accountId: undefined,
      } as any);
    } finally {
      mock.restore();
    }
    // Two send attempts: the 500 retry and the 200 success.
    const sendCalls = mock.calls.filter((c) => c.url.includes("/bots/bot/message"));
    expect(sendCalls).toHaveLength(2);
  });

  it("falls back rich→plain on a format_rejected 400", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({ clientId: "id", clientSecret: "secret", botId: "bot" });
    const calls: { text: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (init?.method === "POST") {
        const parsed = JSON.parse(init.body as string) as { text: string };
        // First send (rich, markdown-converted) is rejected as a format error.
        // Second send (plain raw text) succeeds.
        const isRich = parsed.text !== "raw **agent** text";
        calls.push({ text: parsed.text });
        if (isRich) {
          return new Response("invalid markdown format", { status: 400 });
        }
        return new Response(JSON.stringify({ id: "m-plain" }), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      const result = await cliqPlugin.outbound!.sendText!({
        cfg,
        to: "user-1",
        text: "raw **agent** text",
        accountId: undefined,
      } as any);
      expect(result.messageId).toBe("m-plain");
    } finally {
      globalThis.fetch = original;
    }
    // Two sends: first rich (converted), second raw fallback.
    expect(calls).toHaveLength(2);
    expect(calls[0].text).not.toBe("raw **agent** text"); // rich (converted)
    expect(calls[1].text).toBe("raw **agent** text");       // plain fallback
  });

  it("surfaces fatal (404) without retry or fallback", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({ clientId: "id", clientSecret: "secret", botId: "bot" });
    let attempts = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (init?.method === "POST") {
        attempts++;
        return new Response("bot not found", { status: 404 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await expect(
        cliqPlugin.outbound!.sendText!({
          cfg,
          to: "user-1",
          text: "hello",
          accountId: undefined,
        } as any),
      ).rejects.toThrow(/fatal/);
    } finally {
      globalThis.fetch = original;
    }
    expect(attempts).toBe(1);
  });

  it("surfaces transient exhausts as CliqSendError(transient) without fallback", async () => {
    setCliqClientRegistry(null);
    const cfg = cfgWith({ clientId: "id", clientSecret: "secret", botId: "bot" });
    let attempts = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (init?.method === "POST") {
        attempts++;
        return new Response("boom", { status: 500 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await expect(
        cliqPlugin.outbound!.sendText!({
          cfg,
          to: "user-1",
          text: "hello",
          accountId: undefined,
        } as any),
      ).rejects.toThrow(/transient/);
    } finally {
      globalThis.fetch = original;
    }
    // Retried up to maxAttempts (default 3), no plain fallback.
    expect(attempts).toBe(3);
  });
});
