import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  CLIQ_DEFAULT_ACCOUNT_ID,
  CliqChatHistoryHttpError,
  DEFAULT_CLIQ_ACK_REACTION,
  type ResolvedCliqAccount,
} from "./client.js";
import {
  dispatchCliqInbound,
  parseCliqWebhookPayload,
  type CliqRuntime,
  type ParsedCliqInbound,
} from "./inbound.js";
import {
  CLIQ_HISTORY_ID_FETCH_LIMIT,
  CLIQ_HISTORY_ID_WINDOW_MS,
  parseCliqEpochMs,
  resolveCliqNativeMessageIdFromHistory,
  type CliqHistoryIdCandidate,
} from "./inbound-history-id.js";
import {
  captureCliqRedactedPayload,
  rememberCliqCapturePathForMessage,
  resetCliqDebugCaptureCacheForTest,
  updateCliqCaptureNativeMessageIdSource,
} from "./inbound-payload-capture.js";
import {
  readCliqInboundIdObservation,
  resetCliqInboundIdStoreCacheForTest,
} from "./inbound-id-store.js";
import { formatCliqInboundEventDiag } from "./inbound-diagnostics.js";
import { mergeCliqInboundBatch } from "./inbound-debounce.js";
import { beginCliqContentTurn, resetCliqDedupeForTest } from "./dedupe.js";
import { setCliqDefaultLogger } from "./logger.js";

const ANCHOR_MS = 1_734_868_800_000; // 2024-12-22T12:00:00.000Z
const ANCHOR_ISO_PLUS_3MS = new Date(ANCHOR_MS + 3).toISOString();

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
    thinking: { mode: "placeholder", text: "💭 …", animate: "off", animateFrames: [], animateIntervalMs: 1200 },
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
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(async () => ({
          queuedFinal: false,
          counts: { block: 0, final: 0, tool: 0 },
        })),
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

function makeClient(params: {
  history?: CliqHistoryIdCandidate[] | (() => Promise<CliqHistoryIdCandidate[]>);
  addReaction?: (opts: { chatId: string; messageId: string; emoji: string }) => Promise<boolean>;
}) {
  const listChatMessages = vi.fn(async (chatId: string) => {
    const items =
      typeof params.history === "function" ? await params.history() : (params.history ?? []);
    return items.map((item) => ({ ...item, chatId }));
  });
  return {
    sendMessage: vi.fn(async () => ({ messageId: "bot-msg-1", chatId: "CT_dm_1" })),
    editMessage: vi.fn(async () => ({ messageId: "bot-msg-1", chatId: "CT_dm_1" })),
    sendCard: vi.fn(async () => ({ messageId: "bot-card-1", chatId: "CT_dm_1" })),
    sendMediaMessage: vi.fn(async () => ({ messageId: "bot-media-1", chatId: "CT_dm_1" })),
    resolveChannelChatId: vi.fn(async () => undefined),
    listChatMessages,
    deleteMessage: vi.fn(async () => true),
    downloadAttachment: vi.fn(async () => ({
      bytes: new Uint8Array(),
      contentType: "application/octet-stream",
    })),
    ...(params.addReaction ? { addMessageReaction: vi.fn(params.addReaction) } : {}),
  };
}

describe("parseCliqEpochMs (#398)", () => {
  it("parses epoch-ms numbers, epoch-s numbers, 13/10-digit strings, and ISO timestamps", () => {
    expect(parseCliqEpochMs(ANCHOR_MS)).toBe(ANCHOR_MS);
    expect(parseCliqEpochMs(1_734_868_800)).toBe(ANCHOR_MS);
    expect(parseCliqEpochMs(String(ANCHOR_MS))).toBe(ANCHOR_MS);
    expect(parseCliqEpochMs("1734868800")).toBe(ANCHOR_MS);
    expect(parseCliqEpochMs(new Date(ANCHOR_MS + 4).toISOString())).toBe(ANCHOR_MS + 4);
  });

  it("rejects missing, non-finite, and out-of-range values", () => {
    expect(parseCliqEpochMs(undefined)).toBeUndefined();
    expect(parseCliqEpochMs("")).toBeUndefined();
    expect(parseCliqEpochMs("not-a-date")).toBeUndefined();
    expect(parseCliqEpochMs(Number.NaN)).toBeUndefined();
    expect(parseCliqEpochMs(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(parseCliqEpochMs(0)).toBeUndefined();
    expect(parseCliqEpochMs(12345)).toBeUndefined();
    expect(parseCliqEpochMs("1999-12-31T23:59:59Z")).toBeUndefined();
  });
});

describe("resolveCliqNativeMessageIdFromHistory guards (#398)", () => {
  it("returns no_chat_id, no_sender_id, no_text, no_timestamp without calling listChatMessages", async () => {
    const listChatMessages = vi.fn(async () => []);
    const base = {
      client: { listChatMessages },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "hello",
      messageDetailsTimeMs: ANCHOR_MS,
    };

    expect(await resolveCliqNativeMessageIdFromHistory({ ...base, chatId: " " })).toEqual({
      source: "none",
      candidatesConsidered: 0,
      rejectReason: "no_chat_id",
    });
    expect(await resolveCliqNativeMessageIdFromHistory({ ...base, senderId: "" })).toEqual({
      source: "none",
      candidatesConsidered: 0,
      rejectReason: "no_sender_id",
    });
    expect(await resolveCliqNativeMessageIdFromHistory({ ...base, text: "   " })).toEqual({
      source: "none",
      candidatesConsidered: 0,
      rejectReason: "no_text",
    });
    expect(await resolveCliqNativeMessageIdFromHistory({ ...base, messageDetailsTimeMs: undefined })).toEqual({
      source: "none",
      candidatesConsidered: 0,
      rejectReason: "no_timestamp",
    });
    expect(listChatMessages).not.toHaveBeenCalled();
  });

  it("returns no_candidates on empty history and fetch_error on API failure (value-free)", async () => {
    const emptyClient = { listChatMessages: vi.fn(async () => []) };
    expect(
      await resolveCliqNativeMessageIdFromHistory({
        client: emptyClient,
        chatId: "CT_dm_1",
        senderId: "u-1",
        text: "hello",
        messageDetailsTimeMs: ANCHOR_MS,
      }),
    ).toEqual({
      source: "none",
      candidatesConsidered: 0,
      rejectReason: "no_candidates",
    });
    expect(emptyClient.listChatMessages).toHaveBeenCalledWith("CT_dm_1", {
      limit: CLIQ_HISTORY_ID_FETCH_LIMIT,
    });

    const onError = vi.fn();
    const failClient = {
      listChatMessages: vi.fn(async () => {
        throw new CliqChatHistoryHttpError(400, "operation_failed", "raw secret body");
      }),
    };
    expect(
      await resolveCliqNativeMessageIdFromHistory({
        client: failClient,
        chatId: "CT_secret",
        senderId: "u-1",
        text: "secret text",
        messageDetailsTimeMs: ANCHOR_MS,
        onError,
      }),
    ).toEqual({
      source: "none",
      candidatesConsidered: 0,
      rejectReason: "fetch_error",
    });
    expect(onError).toHaveBeenCalledTimes(1);
    const [reportedErr, reportedInfo] = onError.mock.calls[0]!;
    expect(reportedInfo).toEqual({ kind: "ack-reaction-history-id" });
    expect(String((reportedErr as Error).message)).toContain("HTTP 400");
    expect(String((reportedErr as Error).message)).toContain("operation_failed");
    expect(String((reportedErr as Error).message)).not.toContain("raw secret body");
    expect(String((reportedErr as Error).message)).not.toContain("CT_secret");
  });

  it("rejects mismatched sender, text, and timestamp outside ±1500 ms with specific reasons", async () => {
    const senderMismatch = await resolveCliqNativeMessageIdFromHistory({
      client: {
        listChatMessages: async () => [
          { messageId: "m-1", senderId: "other-user", text: "hello", timestamp: ANCHOR_ISO_PLUS_3MS },
        ],
      },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "hello",
      messageDetailsTimeMs: ANCHOR_MS,
    });
    expect(senderMismatch).toEqual({
      source: "none",
      candidatesConsidered: 1,
      rejectReason: "no_sender_match",
    });

    const textMismatch = await resolveCliqNativeMessageIdFromHistory({
      client: {
        listChatMessages: async () => [
          { messageId: "m-1", senderId: "u-1", text: "hello!", timestamp: ANCHOR_ISO_PLUS_3MS },
        ],
      },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "hello",
      messageDetailsTimeMs: ANCHOR_MS,
    });
    expect(textMismatch).toEqual({
      source: "none",
      candidatesConsidered: 1,
      rejectReason: "no_text_match",
    });

    const timeMismatch = await resolveCliqNativeMessageIdFromHistory({
      client: {
        listChatMessages: async () => [
          {
            messageId: "m-1",
            senderId: "u-1",
            text: "hello",
            timestamp: new Date(ANCHOR_MS + CLIQ_HISTORY_ID_WINDOW_MS + 1).toISOString(),
          },
        ],
      },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "hello",
      messageDetailsTimeMs: ANCHOR_MS,
    });
    expect(timeMismatch).toEqual({
      source: "none",
      candidatesConsidered: 1,
      rejectReason: "no_time_match",
    });
  });

  it("rejects duplicate DM entries ~1 s apart as ambiguous and rejects invalid/synthetic ids", async () => {
    const duplicateDm = await resolveCliqNativeMessageIdFromHistory({
      client: {
        listChatMessages: async () => [
          { messageId: "1734868800003 111", senderId: "u-1", text: "ping", timestamp: new Date(ANCHOR_MS + 3).toISOString() },
          { messageId: "1734868801003 222", senderId: "u-1", text: "ping", timestamp: new Date(ANCHOR_MS + 1003).toISOString() },
        ],
      },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "ping",
      messageDetailsTimeMs: ANCHOR_MS,
    });
    expect(duplicateDm).toEqual({
      source: "none",
      candidatesConsidered: 2,
      rejectReason: "ambiguous",
    });

    const validPlusInvalid = await resolveCliqNativeMessageIdFromHistory({
      client: {
        listChatMessages: async () => [
          { messageId: "1734868800003 111", senderId: "u-1", text: "ping", timestamp: ANCHOR_ISO_PLUS_3MS },
          { messageId: "evt:dup", senderId: "u-1", text: "ping", timestamp: ANCHOR_ISO_PLUS_3MS },
        ],
      },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "ping",
      messageDetailsTimeMs: ANCHOR_MS,
    });
    expect(validPlusInvalid).toEqual({
      source: "none",
      candidatesConsidered: 2,
      rejectReason: "ambiguous",
    });

    const syntheticOnly = await resolveCliqNativeMessageIdFromHistory({
      client: {
        listChatMessages: async () => [
          { messageId: "syn:abcdef1234567890", senderId: "u-1", text: "ping", timestamp: ANCHOR_ISO_PLUS_3MS },
        ],
      },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "ping",
      messageDetailsTimeMs: ANCHOR_MS,
    });
    expect(syntheticOnly).toEqual({
      source: "none",
      candidatesConsidered: 1,
      rejectReason: "invalid_id",
    });
  });

  it("resolves a unique matching candidate, decodes URL encoding once, and tolerates identical duplicate rows", async () => {
    const resolved = await resolveCliqNativeMessageIdFromHistory({
      client: {
        listChatMessages: async () => [
          { messageId: "prev-msg", senderId: "u-1", text: "previous longer message", timestamp: new Date(ANCHOR_MS - 10_000).toISOString() },
          { messageId: "1734868800003%20999888", senderId: "u-1", text: " hi there ", timestamp: ANCHOR_ISO_PLUS_3MS },
          { messageId: "1734868800003 999888", senderId: "u-1", text: "hi there", timestamp: ANCHOR_ISO_PLUS_3MS },
        ],
      },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "hi there",
      messageDetailsTimeMs: ANCHOR_MS,
    });
    expect(resolved).toEqual({
      source: "chat.history.id",
      messageId: "1734868800003 999888",
      candidatesConsidered: 3,
    });
  });

  it("accepts a candidate exactly at the 1500 ms boundary", async () => {
    const atBoundary = await resolveCliqNativeMessageIdFromHistory({
      client: {
        listChatMessages: async () => [
          {
            messageId: "1734868801500 777",
            senderId: "u-1",
            text: "edge",
            timestamp: new Date(ANCHOR_MS + CLIQ_HISTORY_ID_WINDOW_MS).toISOString(),
          },
        ],
      },
      chatId: "CT_dm_1",
      senderId: "u-1",
      text: "edge",
      messageDetailsTimeMs: ANCHOR_MS,
    });
    expect(atBoundary).toEqual({
      source: "chat.history.id",
      messageId: "1734868801500 777",
      candidatesConsidered: 1,
    });
  });
});

describe("dispatchCliqInbound guarded history-id lookup integration (#398)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "cliq-history-id-"));
    prevStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    resetCliqDedupeForTest();
    resetCliqInboundIdStoreCacheForTest();
    resetCliqDebugCaptureCacheForTest();
  });

  afterEach(() => {
    setCliqDefaultLogger(null);
    if (prevStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prevStateDir;
    rmSync(stateDir, { recursive: true, force: true });
    resetCliqDedupeForTest();
    resetCliqInboundIdStoreCacheForTest();
    resetCliqDebugCaptureCacheForTest();
  });

  it("ignores chat.recent_messages, resolves chat.history.id once, reacts, logs value-free, and updates capture header + id store", async () => {
    const rawPayload = {
      handler: "message",
      handlerSchema: "v7",
      eventId: "20241222120000-111122223333",
      message: "private user msg",
      message_details: {
        time: ANCHOR_MS,
        message: { content: {}, mentions: [], text: "private user msg", type: "text" },
      },
      user: { id: "u-alice", name: "Alice Example", email_id: "alice@example.org" },
      chat: {
        id: "CT_dm_alice",
        type: "bot",
        recent_messages: [
          {
            id: "wrong-prev-id",
            time: ANCHOR_MS - 5000,
            sender: { id: "u-alice", name: "Alice Example" },
            text: "much earlier message text that is not the trigger",
            type: "text",
          },
        ],
      },
    };
    const parsed = parseCliqWebhookPayload(rawPayload)!;
    expect(parsed.nativeMessageId).toBeUndefined();
    expect(parsed.nativeMessageIdSource).toBe("none");
    expect(parsed.messageDetailsTimeMs).toBe(ANCHOR_MS);

    const capture = captureCliqRedactedPayload({
      config: { enabled: true, maxEvents: 5 },
      accountId: CLIQ_DEFAULT_ACCOUNT_ID,
      payload: rawPayload,
      handler: "message",
      handlerSchema: "v7",
      nativeMessageIdSource: "none",
    });
    expect(capture.captured).toBe(true);
    if (capture.captured) {
      rememberCliqCapturePathForMessage({
        accountId: CLIQ_DEFAULT_ACCOUNT_ID,
        messageId: parsed.messageId,
        path: capture.path,
      });
    }

    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const addReaction = vi.fn(async () => true);
    const client = makeClient({
      history: [
        { messageId: "wrong-prev-id", senderId: "u-alice", text: "much earlier message text that is not the trigger", timestamp: new Date(ANCHOR_MS - 5000).toISOString() },
        { messageId: "1734868800003 555666", senderId: "u-alice", text: "private user msg", timestamp: ANCHOR_ISO_PLUS_3MS },
      ],
      addReaction,
    });

    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed,
      client,
    });

    expect(client.listChatMessages).toHaveBeenCalledTimes(1);
    expect(addReaction).toHaveBeenCalledTimes(1);
    expect(addReaction).toHaveBeenCalledWith({
      chatId: "CT_dm_alice",
      messageId: "1734868800003 555666",
      emoji: DEFAULT_CLIQ_ACK_REACTION,
    });
    // Thinking placeholder is suppressed on successful ack reaction.
    expect(client.sendMessage).not.toHaveBeenCalled();
    // Must not mutate the parsed event passed in.
    expect(parsed.nativeMessageId).toBeUndefined();
    expect(parsed.nativeMessageIdSource).toBe("none");

    // Value-free info log contains source, candidates considered, and outcome.
    expect(infos).toHaveLength(1);
    const line = infos[0]!;
    expect(line).toContain("nativeMessageIdSource=chat.history.id");
    expect(line).toContain("hasNativeId=true");
    expect(line).toContain("historyCandidates=2");
    expect(line).not.toContain("historyReject=");
    expect(line).toContain("ack=sent");
    expect(line).not.toContain("private user msg");
    expect(line).not.toContain("Alice");
    expect(line).not.toContain("alice@example.org");
    expect(line).not.toContain("1734868800003 555666");
    expect(line).not.toContain("wrong-prev-id");

    // Observation store records chat.history.id as nativeSeen.
    const obs = readCliqInboundIdObservation({ accountId: CLIQ_DEFAULT_ACCOUNT_ID });
    expect(obs?.nativeSeen).toBe(true);
    expect(obs?.lastSource).toBe("chat.history.id");

    // Capture file header is updated atomically to chat.history.id with mode 0600.
    if (capture.captured) {
      const updated = JSON.parse(readFileSync(capture.path, "utf8")) as Record<string, unknown>;
      expect(updated.nativeMessageIdSource).toBe("chat.history.id");
      expect(statSync(capture.path).mode & 0o777).toBe(0o600);
    }
  });

  it("logs rejection reason and falls back to thinking placeholder on duplicate DM ambiguity", async () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      eventId: "20241222120000-444455556666",
      message: "secret dup",
      message_details: { time: ANCHOR_MS, message: { text: "secret dup", type: "text" } },
      user: { id: "u-alice", name: "Alice" },
      chat: { id: "CT_dm_alice", type: "bot" },
    })!;
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const addReaction = vi.fn(async () => true);
    const client = makeClient({
      history: [
        { messageId: "dup-1", senderId: "u-alice", text: "secret dup", timestamp: new Date(ANCHOR_MS + 2).toISOString() },
        { messageId: "dup-2", senderId: "u-alice", text: "secret dup", timestamp: new Date(ANCHOR_MS + 950).toISOString() },
      ],
      addReaction,
    });

    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed,
      client,
    });

    expect(client.listChatMessages).toHaveBeenCalledTimes(1);
    expect(addReaction).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(infos[0]).toContain("nativeMessageIdSource=none");
    expect(infos[0]).toContain("hasNativeId=false");
    expect(infos[0]).toContain("historyCandidates=2");
    expect(infos[0]).toContain("historyReject=ambiguous");
    expect(infos[0]).toContain("ack=skipped");
    expect(infos[0]).toContain("ackSkip=no_id");
    expect(infos[0]).not.toContain("secret dup");
  });

  it("skips history lookup when payload id is present, scope blocks reaction, emoji empty, refreshToken missing, abort, redelivery, or catchup", async () => {
    const baseParsed: ParsedCliqInbound = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      eventId: "20241222120000-777788889999",
      message: "hi",
      message_details: { time: ANCHOR_MS, message: { text: "hi", type: "text" } },
      user: { id: "u-1", name: "Alice" },
      chat: { id: "CT_dm_1", type: "bot" },
    })!;

    // 1. Payload id already present
    const c1 = makeClient({ addReaction: async () => true });
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed: { ...baseParsed, nativeMessageId: "native-1", nativeMessageIdSource: "message_details.message.id" },
      client: c1,
    });
    expect(c1.listChatMessages).not.toHaveBeenCalled();

    // 2. Scope blocks reaction
    const c2 = makeClient({ addReaction: async () => true });
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} }, messages: { ackReactionScope: "off" } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed: baseParsed,
      client: c2,
    });
    expect(c2.listChatMessages).not.toHaveBeenCalled();

    // 3. Emoji empty
    const c3 = makeClient({ addReaction: async () => true });
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount({ ackReaction: "" }),
      parsed: baseParsed,
      client: c3,
    });
    expect(c3.listChatMessages).not.toHaveBeenCalled();

    // 4. Refresh token missing
    const c4 = makeClient({ addReaction: async () => true });
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount({ refreshToken: undefined }),
      parsed: baseParsed,
      client: c4,
    });
    expect(c4.listChatMessages).not.toHaveBeenCalled();

    // 5. Abort intent
    const c5 = makeClient({ addReaction: async () => true });
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed: { ...baseParsed, text: "/stop" },
      client: c5,
    });
    expect(c5.listChatMessages).not.toHaveBeenCalled();

    // 6. Redelivery (in-flight content turn for syn: id)
    const redeliveryParsed: ParsedCliqInbound = {
      ...baseParsed,
      messageId: "syn:abcdef0123456789",
    };
    const account = makeAccount();
    const inFlight = beginCliqContentTurn(redeliveryParsed, account);
    const c6 = makeClient({ addReaction: async () => true });
    try {
      await dispatchCliqInbound({
        runtime: makeRuntime(),
        cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
        account,
        parsed: redeliveryParsed,
        client: c6,
      });
    } finally {
      inFlight?.finish();
    }
    expect(c6.listChatMessages).not.toHaveBeenCalled();

    // 7. Catchup re-entry
    const c7 = makeClient({ addReaction: async () => true });
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed: { ...baseParsed, handler: "catchup" },
      client: c7,
    });
    expect(c7.listChatMessages).not.toHaveBeenCalled();
  });

  it("clears messageDetailsTimeMs when merging a multi-item DM batch so it cannot match one history entry", () => {
    const first = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      eventId: "20241222120000-0001",
      message: "part 1",
      message_details: { time: ANCHOR_MS, message: { text: "part 1", type: "text" } },
      user: { id: "u-1", name: "Alice" },
      chat: { id: "CT_dm_1", type: "bot" },
    })!;
    const second = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      eventId: "20241222120000-0002",
      message: "part 2",
      message_details: { time: ANCHOR_MS + 100, message: { text: "part 2", type: "text" } },
      user: { id: "u-1", name: "Alice" },
      chat: { id: "CT_dm_1", type: "bot" },
    })!;
    expect(mergeCliqInboundBatch([first]).messageDetailsTimeMs).toBe(ANCHOR_MS);
    expect(mergeCliqInboundBatch([first, second]).messageDetailsTimeMs).toBeUndefined();
  });

  it("rejects bogus capture source updates and invalid reject reasons in diag formatter", () => {
    expect(
      updateCliqCaptureNativeMessageIdSource({
        accountId: CLIQ_DEFAULT_ACCOUNT_ID,
        messageId: "evt:unknown",
        source: "chat.history.id",
      }),
    ).toBe(false);
    expect(
      updateCliqCaptureNativeMessageIdSource({
        accountId: CLIQ_DEFAULT_ACCOUNT_ID,
        messageId: "evt:unknown",
        source: "none",
      }),
    ).toBe(false);

    const line = formatCliqInboundEventDiag({
      handler: "message",
      handlerSchema: "current",
      handlerSchemaVersion: "v7",
      chatType: "dm",
      nativeMessageIdSource: "chat.history.id",
      hasNativeId: true,
      historyId: {
        candidatesConsidered: 3,
        rejectReason: "bogus-secret" as never,
      },
      ack: { status: "sent" },
    });
    expect(line).toContain("nativeMessageIdSource=chat.history.id");
    expect(line).toContain("historyCandidates=3");
    expect(line).not.toContain("historyReject=");
    expect(line).not.toContain("bogus-secret");
  });
});
