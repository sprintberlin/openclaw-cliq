import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  CLIQ_DEFAULT_ACCOUNT_ID,
  DEFAULT_CLIQ_ACK_REACTION,
  resolveCliqConfig,
  type ResolvedCliqAccount,
} from "./client.js";
import {
  dispatchCliqInbound,
  parseCliqWebhookPayload,
  type CliqRuntime,
  type ParsedCliqInbound,
} from "./inbound.js";
import {
  extractCliqMessageDetailsDiagnostics,
  formatCliqInboundEventDiag,
  resolveCliqAckReactionDecision,
} from "./inbound-diagnostics.js";
import {
  CLIQ_DEBUG_CAPTURE_MAX_EVENTS,
  captureCliqRedactedPayload,
  normalizeCliqDebugCaptureConfig,
  redactCliqWebhookPayloadForCapture,
  resetCliqDebugCaptureCacheForTest,
} from "./inbound-payload-capture.js";
import {
  formatCliqInboundIdObservation,
  readCliqInboundIdObservation,
  recordCliqInboundIdObservation,
  resetCliqInboundIdStoreCacheForTest,
} from "./inbound-id-store.js";
import { runCliqDoctor } from "./doctor-runner.js";
import { setCliqDefaultLogger } from "./logger.js";

function makeAccount(overrides: Partial<ResolvedCliqAccount> = {}): ResolvedCliqAccount {
  return {
    accountId: CLIQ_DEFAULT_ACCOUNT_ID,
    enabled: true,
    configured: true,
    clientId: "cid",
    clientSecret: "csec",
    botId: "mybot",
    botName: "MyBot",
    webhookSecret: "wsec",
    allowFrom: ["*"],
    dmPolicy: "open",
    groupPolicy: "open",
    groups: {},
    blockStreaming: false,
    streaming: { mode: "off", progress: undefined },
    streamingMinEditIntervalMs: 1000,
    ackPolicy: "after_receive_record",
    ackReaction: DEFAULT_CLIQ_ACK_REACTION,
    replyToMode: "off",
    refreshToken: "rt-1",
    thinking: { mode: "off", text: "💭 …", animate: "off", animateFrames: [], animateIntervalMs: 1200 },
    welcome: { enabled: false, text: "hi", textRejoin: "hi" },
    pairing: {
      notifyOwnerTarget: null,
      approveLabel: "Approve",
      denyLabel: "Deny",
      approvalTitle: "Approve",
      approvedOwnerText: "ok",
      deniedOwnerText: "no",
    },
    ...overrides,
  } as ResolvedCliqAccount;
}

function makeRuntime(): CliqRuntime {
  return {
    channel: {
      inbound: {
        run: vi.fn(async () => ({})),
      },
      reply: {
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(async () => ({ queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } })),
        finalizeInboundContext: vi.fn((ctx) => ctx),
        resolveEnvelopeFormatOptions: vi.fn(() => ({})),
        formatAgentEnvelope: vi.fn(({ body }) => body),
      },
      session: {
        resolveStorePath: vi.fn(() => "/tmp/store"),
        readSessionUpdatedAt: vi.fn(() => undefined),
        recordInboundSession: vi.fn(async () => {}),
      },
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          agentId: "main",
          channel: "cliq",
          accountId: "default",
          sessionKey: "agent:main:cliq:dm:u1",
          mainSessionKey: "agent:main:main",
          matchedBy: "default",
        })),
      },
      pairing: {
        readAllowFromStore: vi.fn(async () => []),
        upsertPairingRequest: vi.fn(async () => ({ code: "1234", created: false })),
      },
    },
  } as unknown as CliqRuntime;
}

function makeClient(addReaction?: () => Promise<boolean>) {
  return {
    sendMessage: vi.fn(async () => ({ messageId: "bot-msg-1", chatId: "CT_dm_1" })),
    editMessage: vi.fn(async () => ({ messageId: "bot-msg-1", chatId: "CT_dm_1" })),
    sendCard: vi.fn(async () => ({ messageId: "bot-card-1", chatId: "CT_dm_1" })),
    sendMediaMessage: vi.fn(async () => ({ messageId: "bot-media-1", chatId: "CT_dm_1" })),
    resolveChannelChatId: vi.fn(async () => undefined),
    listChatMessages: vi.fn(async () => []),
    deleteMessage: vi.fn(async () => true),
    downloadAttachment: vi.fn(async () => ({ bytes: new Uint8Array(), contentType: "application/octet-stream" })),
    ...(addReaction ? { addMessageReaction: vi.fn(addReaction) } : {}),
  };
}

function makeParsed(overrides: Partial<ParsedCliqInbound> = {}): ParsedCliqInbound {
  return {
    text: "hello secret user text",
    messageId: "evt:abc-123",
    timestamp: "2026-12-22T12:00:00Z",
    senderId: "u-secret-1",
    senderName: "Alice Secret",
    chatId: "CT_secret_1",
    isGroup: false,
    isMention: false,
    mentionIds: [],
    mentionNames: [],
    attachments: [],
    handler: "message",
    handlerSchema: "current",
    handlerSchemaVersion: "v7",
    nativeMessageIdSource: "none",
    messageDetailsDiag: { present: true, keys: ["message", "time"], messageKeys: ["text", "type"] },
    ...overrides,
  };
}

describe("extractCliqMessageDetailsDiagnostics (#392)", () => {
  it("reports absent message_details cleanly", () => {
    expect(extractCliqMessageDetailsDiagnostics(undefined)).toEqual({
      present: false,
      keys: [],
      messageKeys: [],
    });
    expect(extractCliqMessageDetailsDiagnostics(null)).toEqual({
      present: false,
      keys: [],
      messageKeys: [],
    });
    expect(extractCliqMessageDetailsDiagnostics("")).toEqual({
      present: false,
      keys: [],
      messageKeys: [],
    });
  });

  it("extracts sorted sanitized key names from object and JSON-string message_details without values", () => {
    const raw = {
      time: 1734868800000,
      "weird key with spaces": "secret-val",
      message: {
        text: "private message body",
        id: "1734868800000 999999",
        type: "text",
      },
    };
    expect(extractCliqMessageDetailsDiagnostics(raw)).toEqual({
      present: true,
      keys: ["<other>", "message", "time"],
      messageKeys: ["id", "text", "type"],
    });
    expect(extractCliqMessageDetailsDiagnostics(JSON.stringify(raw))).toEqual({
      present: true,
      keys: ["<other>", "message", "time"],
      messageKeys: ["id", "text", "type"],
    });
  });

  it("caps large key lists with <more>", () => {
    const big: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) big[`k${i}`] = "secret";
    const diag = extractCliqMessageDetailsDiagnostics(big);
    expect(diag.present).toBe(true);
    expect(diag.keys.length).toBe(33);
    expect(diag.keys[32]).toBe("<more>");
  });

  it("is attached by parseCliqWebhookPayload without leaking values", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      message: "private body",
      message_details: { time: 123, message: { text: "private body", type: "text" } },
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_1" },
    });
    expect(parsed?.messageDetailsDiag).toEqual({
      present: true,
      keys: ["message", "time"],
      messageKeys: ["text", "type"],
    });
  });
});

describe("resolveCliqAckReactionDecision & formatCliqInboundEventDiag (#392)", () => {
  const baseDecision = {
    emoji: "👀",
    isAbort: false,
    isLikelyRedelivery: false,
    hasNativeMessageId: true,
    hasChatId: true,
    hasRefreshToken: true,
    canAddReaction: true,
    scopeAllowed: true,
  };

  it("returns every skip reason accurately", () => {
    expect(resolveCliqAckReactionDecision(baseDecision)).toEqual({ attempt: true });
    expect(resolveCliqAckReactionDecision({ ...baseDecision, emoji: "" })).toEqual({ attempt: false, reason: "emoji_empty" });
    expect(resolveCliqAckReactionDecision({ ...baseDecision, isAbort: true })).toEqual({ attempt: false, reason: "abort" });
    expect(resolveCliqAckReactionDecision({ ...baseDecision, isLikelyRedelivery: true })).toEqual({ attempt: false, reason: "redelivery" });
    expect(resolveCliqAckReactionDecision({ ...baseDecision, hasNativeMessageId: false })).toEqual({ attempt: false, reason: "no_id" });
    expect(resolveCliqAckReactionDecision({ ...baseDecision, hasChatId: false })).toEqual({ attempt: false, reason: "no_chat_id" });
    expect(resolveCliqAckReactionDecision({ ...baseDecision, hasRefreshToken: false })).toEqual({ attempt: false, reason: "no_refresh_token" });
    expect(resolveCliqAckReactionDecision({ ...baseDecision, canAddReaction: false })).toEqual({ attempt: false, reason: "no_refresh_token" });
    expect(resolveCliqAckReactionDecision({ ...baseDecision, scopeAllowed: false })).toEqual({ attempt: false, reason: "scope" });
  });

  it("emits one redacted info log line per dispatched inbound event", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    try {
      await dispatchCliqInbound({
        runtime: makeRuntime(),
        cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
        account: makeAccount(),
        parsed: makeParsed(),
        client: makeClient(async () => true),
      });
      expect(infos).toHaveLength(1);
      const line = infos[0]!;
      expect(line).toContain("handler=message");
      expect(line).toContain("schema=v7(current)");
      expect(line).toContain("chatType=dm");
      expect(line).toContain("nativeMessageIdSource=none");
      expect(line).toContain("hasNativeId=false");
      expect(line).toContain("messageDetailsPresent=true");
      expect(line).toContain("messageDetailsKeys=message,time");
      expect(line).toContain("messageDetailsMessageKeys=text,type");
      expect(line).toContain("ack=skipped");
      expect(line).toContain("ackSkip=no_id");
      // Must never contain any user text or ids.
      expect(line).not.toContain("secret");
      expect(line).not.toContain("u-secret-1");
      expect(line).not.toContain("CT_secret_1");
      expect(line).not.toContain("evt:abc-123");
    } finally {
      setCliqDefaultLogger(null);
    }
  });

  it("logs ack=sent when reaction succeeds and omits ackSkip", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    try {
      await dispatchCliqInbound({
        runtime: makeRuntime(),
        cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
        account: makeAccount(),
        parsed: makeParsed({
          messageId: "native-secret-msg",
          nativeMessageId: "native-secret-msg",
          nativeMessageIdSource: "message_details.message.id",
        }),
        client: makeClient(async () => true),
      });
      expect(infos).toHaveLength(1);
      expect(infos[0]).toContain("ack=sent");
      expect(infos[0]).toContain("ackClass=fresh");
      expect(infos[0]).not.toContain("ackSkip=");
      expect(infos[0]).not.toContain("native-secret-msg");
    } finally {
      setCliqDefaultLogger(null);
    }
  });

  it("logs ack=skipped ackSkip=scope when messages.ackReactionScope blocks the turn", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    try {
      await dispatchCliqInbound({
        runtime: makeRuntime(),
        cfg: { channels: { cliq: {} }, messages: { ackReactionScope: "off" } } as unknown as OpenClawConfig,
        account: makeAccount(),
        parsed: makeParsed({
          nativeMessageId: "native-msg-scope",
          nativeMessageIdSource: "message.id",
        }),
        client: makeClient(async () => true),
      });
      expect(infos).toHaveLength(1);
      expect(infos[0]).toContain("ack=skipped");
      expect(infos[0]).toContain("ackSkip=scope");
    } finally {
      setCliqDefaultLogger(null);
    }
  });

  it("logs ack=failed when reaction returns false or throws", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    try {
      await dispatchCliqInbound({
        runtime: makeRuntime(),
        cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
        account: makeAccount(),
        parsed: makeParsed({
          messageId: "native-fail-1",
          nativeMessageId: "native-fail-1",
          nativeMessageIdSource: "message_details.message.id",
        }),
        client: makeClient(async () => false),
      });
      await dispatchCliqInbound({
        runtime: makeRuntime(),
        cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
        account: makeAccount(),
        parsed: makeParsed({
          messageId: "native-fail-2",
          nativeMessageId: "native-fail-2",
          nativeMessageIdSource: "message.id",
        }),
        client: makeClient(async () => {
          throw new Error("boom");
        }),
      });
      expect(infos).toHaveLength(2);
      expect(infos[0]).toContain("ack=failed");
      expect(infos[0]).not.toContain("ackSkip=");
      expect(infos[1]).toContain("ack=failed");
      expect(infos[1]).not.toContain("boom");
    } finally {
      setCliqDefaultLogger(null);
    }
  });

  it("sanitizes unsafe handler/schema/ackClass strings in formatCliqInboundEventDiag", () => {
    const line = formatCliqInboundEventDiag({
      handler: "bad handler with secret",
      handlerSchema: "unsupported",
      handlerSchemaVersion: "weird-secret-version",
      chatType: "dm",
      nativeMessageIdSource: "bogus-value",
      hasNativeId: false,
      ackClass: "bogus-class" as never,
      ack: { status: "failed" },
    });
    expect(line).toContain("handler=unknown");
    expect(line).toContain("schema=unrecognised(unsupported)");
    expect(line).toContain("nativeMessageIdSource=none");
    expect(line).not.toContain("secret");
    expect(line).not.toContain("bogus-value");
    expect(line).not.toContain("ackClass=");

    const activeLine = formatCliqInboundEventDiag({
      handler: "message",
      chatType: "dm",
      hasNativeId: true,
      ackClass: "active_turn",
      ack: { status: "sent" },
    });
    expect(activeLine).toContain("ack=sent ackClass=active_turn");
  });
});

describe("debugCapturePayloads config and redacted bounded capture (#392)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "cliq-capture-"));
    prevStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    resetCliqDebugCaptureCacheForTest();
  });

  afterEach(() => {
    if (prevStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prevStateDir;
    rmSync(stateDir, { recursive: true, force: true });
    resetCliqDebugCaptureCacheForTest();
  });

  it("cannot be enabled by accident (fails closed on missing/invalid fields)", () => {
    expect(normalizeCliqDebugCaptureConfig(undefined)).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig(null)).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig(true)).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig("true")).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ enabled: false, maxEvents: 5 })).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ enabled: "true", maxEvents: 5 })).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ enabled: true })).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ maxEvents: 5 })).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ enabled: true, maxEvents: 0 })).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ enabled: true, maxEvents: -2 })).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ enabled: true, maxEvents: 1.5 })).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ enabled: true, maxEvents: CLIQ_DEBUG_CAPTURE_MAX_EVENTS + 1 })).toBeUndefined();
    expect(normalizeCliqDebugCaptureConfig({ enabled: true, maxEvents: 5 })).toEqual({ enabled: true, maxEvents: 5 });

    const base = { clientId: "cid", clientSecret: "csec", botId: "b", webhookSecret: "w" };
    expect(resolveCliqConfig({ channels: { cliq: base } } as unknown as OpenClawConfig).debugCapturePayloads).toBeUndefined();
    expect(
      resolveCliqConfig({
        channels: { cliq: { ...base, debugCapturePayloads: { enabled: true, maxEvents: 3 } } },
      } as unknown as OpenClawConfig).debugCapturePayloads,
    ).toEqual({ enabled: true, maxEvents: 3 });
  });

  it("replaces user text and non-structural strings with lengths and hides secrets without length", () => {
    const raw = {
      handler: "message",
      handlerSchema: "v7",
      message: "Hello secret world!",
      webhookSecret: "super-secret-value",
      user: { id: "123456", name: "Alice Example", email_id: "alice@example.org" },
      message_details: JSON.stringify({
        time: 1734868800,
        message: { id: "1734868800 42", text: "Hello secret world!", type: "text" },
      }),
    };
    const redacted = redactCliqWebhookPayloadForCapture(raw) as Record<string, unknown>;
    expect(redacted.handler).toBe("message");
    expect(redacted.handlerSchema).toBe("v7");
    expect(redacted.message).toBe(`<len:${"Hello secret world!".length}>`);
    expect(redacted.webhookSecret).toBe("<redacted>");
    expect((redacted.user as Record<string, unknown>).name).toBe(`<len:${"Alice Example".length}>`);
    expect((redacted.user as Record<string, unknown>).email_id).toBe(`<len:${"alice@example.org".length}>`);
    const details = redacted.message_details as {
      __parsedFromJsonString: boolean;
      length: number;
      value: { time: number; message: { id: string; text: string; type: string } };
    };
    expect(details.__parsedFromJsonString).toBe(true);
    expect(details.value.message.id).toBe(`<len:${"1734868800 42".length}>`);
    expect(details.value.message.text).toBe(`<len:${"Hello secret world!".length}>`);
    expect(details.value.message.type).toBe("text");
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("Hello secret world");
    expect(serialized).not.toContain("super-secret-value");
    expect(serialized).not.toContain("alice@example.org");
    expect(serialized).not.toContain("1734868800 42");
  });

  it("writes mode-600 files under stateDir and auto-disables after maxEvents (persisting across cache reset)", () => {
    const config = { enabled: true as const, maxEvents: 2 };
    const r1 = captureCliqRedactedPayload({
      config,
      accountId: "default",
      payload: { handler: "message", message: "first secret" },
      handler: "message",
      handlerSchema: "v7",
      nativeMessageIdSource: "none",
      now: new Date("2026-12-22T12:00:00Z"),
    });
    expect(r1.captured).toBe(true);
    if (r1.captured) {
      expect(r1.autoDisabled).toBe(false);
      expect(statSync(r1.path).mode & 0o777).toBe(0o600);
      expect(readFileSync(r1.path, "utf8")).not.toContain("first secret");
    }

    const r2 = captureCliqRedactedPayload({
      config,
      accountId: "default",
      payload: { handler: "message", message: "second secret" },
      handler: "message",
      handlerSchema: "v7",
      nativeMessageIdSource: "none",
      now: new Date("2026-12-22T12:00:01Z"),
    });
    expect(r2.captured).toBe(true);
    if (r2.captured) {
      expect(r2.autoDisabled).toBe(true);
      expect(statSync(r2.path).mode & 0o777).toBe(0o600);
    }

    // Same process: auto-disabled.
    const r3 = captureCliqRedactedPayload({
      config,
      accountId: "default",
      payload: { handler: "message", message: "third secret" },
    });
    expect(r3).toEqual({ captured: false, reason: "limit_reached" });

    // Simulate gateway restart (clear in-memory set): must remain disabled!
    resetCliqDebugCaptureCacheForTest();
    const r4 = captureCliqRedactedPayload({
      config,
      accountId: "default",
      payload: { handler: "message", message: "fourth secret" },
    });
    expect(r4).toEqual({ captured: false, reason: "limit_reached" });

    const captureDir = join(stateDir, "cliq", "debug-captures");
    expect(statSync(captureDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(captureDir, "state.json")).mode & 0o777).toBe(0o600);
    const captureFiles = readdirSync(captureDir).filter((f) => f.startsWith("capture-"));
    expect(captureFiles).toHaveLength(2);
  });

  it("does not touch disk when disabled", () => {
    const res = captureCliqRedactedPayload({
      config: undefined,
      accountId: "default",
      payload: { handler: "message", message: "hi" },
    });
    expect(res).toEqual({ captured: false, reason: "disabled" });
    expect(readdirSync(stateDir)).toEqual([]);
  });
});

describe("inbound id observation periodic persistence & doctor reporting (#392)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "cliq-id-obs-392-"));
    prevStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    resetCliqInboundIdStoreCacheForTest();
  });

  afterEach(() => {
    if (prevStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prevStateDir;
    rmSync(stateDir, { recursive: true, force: true });
    resetCliqInboundIdStoreCacheForTest();
  });

  it("persists repeated same-source events after the periodic interval and includes lastSeenAt", () => {
    const t0 = new Date("2026-12-22T12:00:00Z");
    const t1 = new Date("2026-12-22T12:00:10Z");
    const t2 = new Date("2026-12-22T12:01:05Z");
    recordCliqInboundIdObservation({ accountId: "default", source: "none", now: t0 });
    recordCliqInboundIdObservation({ accountId: "default", source: "none", now: t1 });
    // Within 60s, disk still shows the first write.
    expect(readCliqInboundIdObservation({ accountId: "default" })?.sources.none).toBe(1);

    recordCliqInboundIdObservation({ accountId: "default", source: "none", now: t2 });
    const after = readCliqInboundIdObservation({ accountId: "default" });
    expect(after?.sources.none).toBe(3);
    expect(after?.lastSeenAt).toBe(t2.toISOString());
    expect(formatCliqInboundIdObservation(after)).toContain(`lastSeenAt=${t2.toISOString()}`);
  });

  it("doctor includes native id observation even when inspectBot fails", async () => {
    recordCliqInboundIdObservation({
      accountId: "default",
      source: "none",
      now: new Date("2026-12-22T12:00:00Z"),
    });
    const cfg = {
      channels: {
        cliq: {
          clientId: "cid",
          clientSecret: "csec",
          botId: "mybot",
          webhookSecret: "wsec",
          refreshToken: "rt-1",
        },
      },
    } as unknown as OpenClawConfig;
    const report = await runCliqDoctor(cfg, {}, {
      probeStatus: async () => ({ ok: true, reason: "ok" }),
      probeCapability: async (cap) => ({ capabilityId: cap.id, scope: cap.scope, status: "ok" }),
      inspectBot: async () => {
        throw new Error("simulated offline");
      },
      getClient: () => ({
        getAccessToken: async () => "at",
        getRefreshedAccessToken: async () => "rt-at",
        getGrantedScopes: () => ["ZohoCliq.Webhooks.CREATE"],
        getApiBase: () => "https://cliq.zoho.eu",
        listUsers: async () => [],
        listChannels: async () => [],
        sendMessage: async () => ({}),
      }),
    });
    const botStage = report.stages.find((s) => s.id === "bot_handlers");
    expect(botStage?.evidence.some((e) => e.includes("native message id observation: not seen"))).toBe(true);
  });
});
