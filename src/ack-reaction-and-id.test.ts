import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  dispatchCliqInbound,
  parseCliqWebhookPayload,
  shouldSendCliqAckReaction,
  type CliqRuntime,
  type ParsedCliqInbound,
} from "./inbound.js";
import {
  normalizeCliqAckReactionScope,
  resolveCliqConfig,
  DEFAULT_CLIQ_ACK_REACTION,
  DEFAULT_CLIQ_ACK_REACTION_ACTIVE_TURN,
  type CliqChatMessageRef,
  type ResolvedCliqAccount,
} from "./client.js";
import { setCliqDefaultLogger } from "./logger.js";
import {
  buildCliqHandlerScript,
  planCliqHandlerProvisioning,
  applyCliqHandlerProvisioning,
} from "./bot-provisioning.js";
import {
  checkCliqHandlerConsistency,
  hasCliqFullPayloadForwarding,
  inspectCliqHandlerContentShapeCoverage,
} from "./handler-consistency.js";
import {
  CLIQ_HANDLER_SCHEMA_FIELD,
  CLIQ_HANDLER_SCHEMA_VERSION,
} from "./handler-schema.js";
import {
  formatCliqInboundIdObservation,
  readCliqInboundIdObservation,
  recordCliqInboundIdObservation,
  resetCliqInboundIdStoreCacheForTest,
} from "./inbound-id-store.js";
import { runCliqDoctor } from "./doctor-runner.js";
import { resetCliqDedupeForTest } from "./dedupe.js";

function makeAccount(overrides: Partial<ResolvedCliqAccount> = {}): ResolvedCliqAccount {
  return {
    accountId: "default",
    clientId: "cid",
    clientSecret: "csec",
    botId: "mybot",
    botName: "MyBot",
    allowFrom: ["u-1"],
    dmPolicy: "allowlist",
    groupPolicy: "open",
    selfSenderIds: [],
    ackPolicy: "after_receive_record",
    blockStreaming: false,
    streaming: { mode: "off", progress: {} },
    refreshToken: "rt-1",
    ackReaction: DEFAULT_CLIQ_ACK_REACTION,
    ackReactionActiveTurn: DEFAULT_CLIQ_ACK_REACTION_ACTIVE_TURN,
    thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
    welcome: { enabled: false, text: "", textRejoin: "" },
    pairing: {
      notifyOwnerTarget: null,
      approveLabel: "Approve",
      denyLabel: "Deny",
      approvalTitle: "Pairing",
      approvedOwnerText: "Approved",
      deniedOwnerText: "Denied",
    },
    ...overrides,
  };
}

function makeRuntime(): CliqRuntime {
  return {
    channel: {
      routing: {
        resolveAgentRoute: () => ({ agentId: "main", sessionKey: "s-1" }),
      },
      session: {
        resolveStorePath: () => "/tmp/store",
        recordInboundSession: vi.fn(),
      },
      reply: {
        resolveEnvelopeFormatOptions: () => ({}),
        formatAgentEnvelope: (p) => String(p.body ?? ""),
        finalizeInboundContext: (f) => f,
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(async () => ({})),
      },
      inbound: {
        run: vi.fn(async () => ({
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: { counts: { final: 1 } },
        })),
      },
      pairing: {
        buildPairingReply: () => "pair",
        upsertPairingRequest: async () => ({ code: "ABC", created: true }),
      },
    },
  };
}

describe("v7 handler payload forwarding and stale detection (#390)", () => {
  const URL_OK = "https://cliq.example.com/cliq/webhook";
  const SECRET = "secret-value-123";

  it("forwards message_details, mentions, links, and location on Message Handler (and omits links/attachments on Mention)", () => {
    const messageScript = buildCliqHandlerScript({
      handlerType: "message_handler",
      webhookUrl: URL_OK,
      webhookSecret: SECRET,
    });
    expect(messageScript).toContain(`payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "v7");`);
    expect(messageScript).toContain('payload.put("message_details", message_details);');
    expect(messageScript).toContain('payload.put("mentions", mentions);');
    expect(messageScript).toContain('payload.put("links", links);');
    expect(messageScript).toContain('payload.put("location", location);');
    expect(messageScript).toContain('partMessageTime.put("paramName", "messageTime");');
    expect(messageScript).toContain('partMessageId.put("paramName", "messageId");');
    expect(messageScript).not.toContain("payload.toString()");

    const mentionScript = buildCliqHandlerScript({
      handlerType: "mention_handler",
      webhookUrl: URL_OK,
      webhookSecret: SECRET,
    });
    expect(mentionScript).toContain(`payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "v7");`);
    expect(mentionScript).toContain('payload.put("message_details", message_details);');
    expect(mentionScript).toContain('payload.put("mentions", mentions);');
    expect(mentionScript).toContain('payload.put("location", location);');
    expect(mentionScript).not.toContain("attachments");
    expect(mentionScript).not.toContain("requestFiles");
    expect(mentionScript).not.toContain('"links"');

    const participationScript = buildCliqHandlerScript({
      handlerType: "participation_handler",
      webhookUrl: URL_OK,
      webhookSecret: SECRET,
    });
    expect(participationScript).toContain(`payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "v7");`);
    expect(participationScript).toContain('payload.put("message", data.get("message"));');
    expect(participationScript).toContain('payload.put("time", data.get("time"));');
    expect(participationScript).toContain('payload.put("data", data);');
  });

  it("flags pre-v7 handlers and v7 handlers missing full payload fields as stale", async () => {
    const v6Script = [
      `webhookUrl = "${URL_OK}";`,
      `webhookSecret = "${SECRET}";`,
      'payload = Map();',
      'payload.put("handlerSchema", "v6");',
      'payload.put("eventId", eventId);',
      'response.put("eventId", eventId);',
      'delivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];',
      'if (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299) { response = Map(); response.put("text", "Ref " + eventId); }',
      'try { } catch (e) { response = Map(); response.put("text", "Ref " + eventId); }',
    ].join("\n");
    const v7NoDetails = v6Script.replace('"v6"', '"v7"');

    expect(hasCliqFullPayloadForwarding(v7NoDetails, "message_handler")).toBe(false);
    expect(hasCliqFullPayloadForwarding(v7NoDetails, "mention_handler")).toBe(false);
    expect(hasCliqFullPayloadForwarding(v7NoDetails, "participation_handler")).toBe(false);

    const check = checkCliqHandlerConsistency({
      handlers: [
        { type: "message_handler", script: v7NoDetails },
        { type: "mention_handler", script: v7NoDetails },
        { type: "participation_handler", script: v7NoDetails },
      ],
      configSecret: SECRET,
      expectedWebhookUrl: URL_OK,
    });
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/full payload forwarding fields/i);

    const plan = await planCliqHandlerProvisioning({
      account: { botId: "franzi", webhookSecret: SECRET },
      publicWebhookUrl: URL_OK,
      reader: {
        listBots: async () => [{ id: "b-1", unique_name: "franzi" }],
        readHandlerScript: async () => ({ script: v6Script }),
      },
    });
    expect(plan.status).toBe("conflict");
    expect(plan.items.every((item) => item.action === "repair" && item.conflict === "stale_script")).toBe(true);

    // Apply verifies read-back includes full payload forwarding.
    const stored = new Map<string, string>();
    const applied = await applyCliqHandlerProvisioning({
      plan,
      account: { botId: "franzi", webhookSecret: SECRET },
      publicWebhookUrl: URL_OK,
      confirmed: true,
      writer: {
        createHandler: async () => ({ ok: true }),
        updateHandler: async (type, _botId, script) => {
          stored.set(type, script);
          return { ok: true };
        },
        readHandlerScript: async (type) => ({ script: stored.get(type) }),
      },
    });
    expect(applied.ok).toBe(true);
    expect(applied.results.every((r) => r.verified === true)).toBe(true);
  });

  it("reports extended handler field coverage without exposing values", () => {
    const coverage = inspectCliqHandlerContentShapeCoverage([
      {
        type: "message_handler",
        script: buildCliqHandlerScript({
          handlerType: "message_handler",
          webhookUrl: URL_OK,
          webhookSecret: SECRET,
        }),
      },
      {
        type: "participation_handler",
        script: buildCliqHandlerScript({
          handlerType: "participation_handler",
          webhookUrl: URL_OK,
          webhookSecret: SECRET,
        }),
      },
    ]);
    expect(coverage.detail).toContain("extended fields [message_details, mentions, links, location]");
    expect(coverage.detail).toContain("extended fields [data, time]");
    expect(coverage.detail).not.toContain(SECRET);
  });
});

describe("native message id extraction (#390)", () => {
  it("extracts native id from message_details.message.id and decodes URL encoding once", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: CLIQ_HANDLER_SCHEMA_VERSION,
      message: "hello",
      message_details: {
        time: "2026-12-22T12:00:00.000Z",
        message: { id: "1783489987995%20224416859547", type: "text", text: "hello" },
      },
      eventId: "20261222120000-111111222222",
      user: { id: "u-1", name: "Alice" },
      chat: { id: "CT_dm_1", type: "bot" },
    });
    expect(parsed?.nativeMessageId).toBe("1783489987995 224416859547");
    expect(parsed?.nativeMessageIdSource).toBe("message_details.message.id");
    expect(parsed?.messageId).toBe("1783489987995 224416859547");
    expect(parsed?.timestamp).toBe("2026-12-22T12:00:00.000Z");
  });

  it("extracts native id from object-form message.id", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "mention",
      message: { id: "msg-obj-42", text: "@mybot hi" },
      eventId: "20261222120000-333333444444",
      user: { id: "u-2", name: "Bob" },
      chat: { id: "CT_ch_1", type: "channel", channel_unique_name: "general" },
    });
    expect(parsed?.nativeMessageId).toBe("msg-obj-42");
    expect(parsed?.nativeMessageIdSource).toBe("message.id");
    expect(parsed?.messageId).toBe("msg-obj-42");
  });

  it("extracts native id from participation data.message.id and reads data.time", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "participation",
      operation: "message_sent",
      data: {
        time: "2026-12-22T12:05:00.000Z",
        message: JSON.stringify({ id: "msg-part-99", text: "hi channel" }),
      },
      eventId: "20261222120500-555555666666",
      user: { id: "u-3", name: "Carol" },
      chat: { id: "CT_ch_2", type: "channel", channel_unique_name: "team" },
    });
    expect(parsed?.nativeMessageId).toBe("msg-part-99");
    expect(parsed?.nativeMessageIdSource).toBe("data.message.id");
    expect(parsed?.messageId).toBe("msg-part-99");
    expect(parsed?.timestamp).toBe("2026-12-22T12:05:00.000Z");
  });

  it("degrades silently to eventId/syn when no native id is present", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: CLIQ_HANDLER_SCHEMA_VERSION,
      message: "plain text with no id",
      message_details: { time: "2026-12-22T12:10:00.000Z", message: { type: "text", text: "plain text with no id" } },
      eventId: "20261222121000-777777888888",
      user: { id: "u-1", name: "Alice" },
      chat: { id: "CT_dm_1", type: "bot" },
    });
    expect(parsed?.nativeMessageId).toBeUndefined();
    expect(parsed?.nativeMessageIdSource).toBe("none");
    expect(parsed?.messageId).toBe("evt:20261222121000-777777888888");
  });
});

describe("ackReaction config and scope gating (#390)", () => {
  it("defaults channels.cliq.ackReaction to 👀 and allows disabling with empty string", () => {
    const base = { clientId: "id", clientSecret: "sec", botId: "bot" };
    expect(resolveCliqConfig({ channels: { cliq: base } } as unknown as OpenClawConfig).ackReaction).toBe("👀");
    expect(resolveCliqConfig({ channels: { cliq: { ...base, ackReaction: "" } } } as unknown as OpenClawConfig).ackReaction).toBe("");
    expect(resolveCliqConfig({ channels: { cliq: { ...base, ackReaction: "👍" } } } as unknown as OpenClawConfig).ackReaction).toBe("👍");
  });

  it("defaults channels.cliq.ackReactionActiveTurn to a non-eyes emoji and allows disabling with empty string (#407)", () => {
    const base = { clientId: "id", clientSecret: "sec", botId: "bot" };
    const defaultCfg = resolveCliqConfig({ channels: { cliq: base } } as unknown as OpenClawConfig);
    expect(defaultCfg.ackReactionActiveTurn).toBe("⏳");
    expect(defaultCfg.ackReactionActiveTurn).not.toBe(defaultCfg.ackReaction);
    expect(resolveCliqConfig({ channels: { cliq: { ...base, ackReactionActiveTurn: "" } } } as unknown as OpenClawConfig).ackReactionActiveTurn).toBe("");
    expect(resolveCliqConfig({ channels: { cliq: { ...base, ackReactionActiveTurn: ":hourglass:" } } } as unknown as OpenClawConfig).ackReactionActiveTurn).toBe(":hourglass:");
    expect(resolveCliqConfig({ channels: { cliq: { ...base, ackReactionActiveTurn: "  🔁  " } } } as unknown as OpenClawConfig).ackReactionActiveTurn).toBe("🔁");
  });

  it("resolves channels.cliq.ackReactionScope as a Cliq-only override of messages.ackReactionScope", () => {
    const base = { clientId: "id", clientSecret: "sec", botId: "bot" };
    // Unset -> undefined, so the global scope keeps applying (no Telegram/other-channel impact).
    expect(resolveCliqConfig({ channels: { cliq: base } } as unknown as OpenClawConfig).ackReactionScope).toBeUndefined();
    expect(resolveCliqConfig({ channels: { cliq: { ...base, ackReactionScope: "direct" } } } as unknown as OpenClawConfig).ackReactionScope).toBe("direct");
    expect(resolveCliqConfig({ channels: { cliq: { ...base, ackReactionScope: " All " } } } as unknown as OpenClawConfig).ackReactionScope).toBe("all");
    // Invalid value falls back to inheriting the global scope instead of throwing.
    expect(resolveCliqConfig({ channels: { cliq: { ...base, ackReactionScope: "everything" } } } as unknown as OpenClawConfig).ackReactionScope).toBeUndefined();
    expect(normalizeCliqAckReactionScope("off")).toBe("off");
    expect(normalizeCliqAckReactionScope(42)).toBeUndefined();
  });

  it("honors messages.ackReactionScope", () => {
    expect(shouldSendCliqAckReaction({ scope: "all", isDirect: false, isGroup: true, effectiveWasMentioned: false, isReplyToBot: false })).toBe(true);
    expect(shouldSendCliqAckReaction({ scope: "direct", isDirect: true, isGroup: false, effectiveWasMentioned: true, isReplyToBot: false })).toBe(true);
    expect(shouldSendCliqAckReaction({ scope: "direct", isDirect: false, isGroup: true, effectiveWasMentioned: true, isReplyToBot: false })).toBe(false);
    expect(shouldSendCliqAckReaction({ scope: "group-all", isDirect: true, isGroup: false, effectiveWasMentioned: true, isReplyToBot: false })).toBe(false);
    expect(shouldSendCliqAckReaction({ scope: "group-all", isDirect: false, isGroup: true, effectiveWasMentioned: false, isReplyToBot: false })).toBe(true);
    expect(shouldSendCliqAckReaction({ scope: "group-mentions", isDirect: true, isGroup: false, effectiveWasMentioned: true, isReplyToBot: false })).toBe(false);
    expect(shouldSendCliqAckReaction({ scope: "group-mentions", isDirect: false, isGroup: true, effectiveWasMentioned: true, isReplyToBot: false })).toBe(true);
    expect(shouldSendCliqAckReaction({ scope: "group-mentions", isDirect: false, isGroup: true, effectiveWasMentioned: false, isReplyToBot: false })).toBe(false);
    expect(shouldSendCliqAckReaction({ scope: "off", isDirect: true, isGroup: false, effectiveWasMentioned: true, isReplyToBot: false })).toBe(false);
    expect(shouldSendCliqAckReaction({ scope: "none", isDirect: false, isGroup: true, effectiveWasMentioned: true, isReplyToBot: false })).toBe(false);
    // Unset scope defaults to DMs and directed channel turns, skipping ambient chatter.
    expect(shouldSendCliqAckReaction({ isDirect: true, isGroup: false, effectiveWasMentioned: true, isReplyToBot: false })).toBe(true);
    expect(shouldSendCliqAckReaction({ isDirect: false, isGroup: true, effectiveWasMentioned: true, isReplyToBot: false })).toBe(true);
    expect(shouldSendCliqAckReaction({ isDirect: false, isGroup: true, effectiveWasMentioned: false, isReplyToBot: false })).toBe(false);
  });
});

describe("dispatchCliqInbound ack reaction + placeholder suppression (#390)", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
  });

  function makeParsed(overrides: Partial<ParsedCliqInbound> = {}): ParsedCliqInbound {
    return {
      text: "hello",
      messageId: "native-msg-1",
      nativeMessageId: "native-msg-1",
      nativeMessageIdSource: "message_details.message.id",
      timestamp: "2026-12-22T12:00:00.000Z",
      senderId: "u-1",
      senderName: "Alice",
      chatId: "CT_dm_1",
      isGroup: false,
      isMention: false,
      mentionIds: [],
      attachments: [],
      handler: "message",
      ...overrides,
    };
  }

  function makeClient(addReaction: (opts: { chatId: string; messageId: string; emoji: string }) => Promise<boolean>) {
    return {
      sendMessage: vi.fn(async () => ({ messageId: "bot-msg-1", chatId: "CT_dm_1" })),
      sendCard: vi.fn(async () => ({ messageId: "bot-card-1", chatId: "CT_dm_1" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "bot-media-1", chatId: "CT_dm_1" })),
      editMessage: vi.fn(async () => ({ messageId: "bot-msg-1", chatId: "CT_dm_1" })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages: vi.fn(async () => []),
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => ({ bytes: new Uint8Array(), contentType: "application/octet-stream" })),
      addMessageReaction: addReaction,
      removeMessageReaction: vi.fn(async () => true),
    };
  }

  it("posts ack reaction and suppresses thinking placeholder on success (no removal)", async () => {
    const addReaction = vi.fn(async () => true);
    const client = makeClient(addReaction);
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed: makeParsed(),
      client,
    });
    expect(addReaction).toHaveBeenCalledTimes(1);
    expect(addReaction).toHaveBeenCalledWith({
      chatId: "CT_dm_1",
      messageId: "native-msg-1",
      emoji: "👀",
    });
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("lets channels.cliq.ackReactionScope override the global scope for Cliq only (DM ack despite messages.ackReactionScope=group-all)", async () => {
    const addReaction = vi.fn(async () => true);
    const client = makeClient(addReaction);
    const cfg = {
      channels: { cliq: { clientId: "id", clientSecret: "sec", botId: "bot", refreshToken: "rt", ackReactionScope: "all" } },
      messages: { ackReactionScope: "group-all" },
    } as unknown as OpenClawConfig;
    const account = resolveCliqConfig(cfg);
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg,
      account,
      parsed: makeParsed(),
      client,
    });
    expect(account.ackReactionScope).toBe("all");
    expect(addReaction).toHaveBeenCalledTimes(1);
    expect(addReaction).toHaveBeenCalledWith({ chatId: "CT_dm_1", messageId: "native-msg-1", emoji: "👀" });
    expect(client.sendMessage).not.toHaveBeenCalled();

    // Sanity: the same DM stays gated when the override is removed (global scope wins).
    const gatedAdd = vi.fn(async () => true);
    const gatedClient = makeClient(gatedAdd);
    const gatedCfg = {
      channels: { cliq: { clientId: "id", clientSecret: "sec", botId: "bot", refreshToken: "rt" } },
      messages: { ackReactionScope: "group-all" },
    } as unknown as OpenClawConfig;
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: gatedCfg,
      account: resolveCliqConfig(gatedCfg),
      parsed: makeParsed({ messageId: "native-msg-gated", nativeMessageId: "native-msg-gated" }),
      client: gatedClient,
    });
    expect(gatedAdd).not.toHaveBeenCalled();
  });

  it("falls back to thinking placeholder when ack reaction fails (false or throw) without failing turn", async () => {
    const addReactionFalse = vi.fn(async () => false);
    const clientFalse = makeClient(addReactionFalse);
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed: makeParsed({ messageId: "native-msg-2", nativeMessageId: "native-msg-2" }),
      client: clientFalse,
    });
    expect(addReactionFalse).toHaveBeenCalledTimes(1);
    expect(clientFalse.sendMessage).toHaveBeenCalledTimes(1);

    const addReactionThrow = vi.fn(async () => {
      throw new Error("oauthtoken_scope_invalid");
    });
    const clientThrow = makeClient(addReactionThrow);
    const onError = vi.fn();
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed: makeParsed({ messageId: "native-msg-3", nativeMessageId: "native-msg-3" }),
      client: clientThrow,
      onError,
    });
    expect(addReactionThrow).toHaveBeenCalledTimes(1);
    expect(clientThrow.sendMessage).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { kind: "ack-reaction" });
  });

  it("keeps thinking placeholder when native id is absent, refreshToken is missing, or ackReaction is empty", async () => {
    const addReaction = vi.fn(async () => true);
    const clientNoId = makeClient(addReaction);
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount(),
      parsed: makeParsed({ messageId: "evt:123", nativeMessageId: undefined, nativeMessageIdSource: "none" }),
      client: clientNoId,
    });
    expect(addReaction).not.toHaveBeenCalled();
    expect(clientNoId.sendMessage).toHaveBeenCalledTimes(1);

    const clientDisabled = makeClient(addReaction);
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount({ ackReaction: "" }),
      parsed: makeParsed({ messageId: "native-msg-4", nativeMessageId: "native-msg-4" }),
      client: clientDisabled,
    });
    expect(addReaction).not.toHaveBeenCalled();
    expect(clientDisabled.sendMessage).toHaveBeenCalledTimes(1);

    const clientNoRt = makeClient(addReaction);
    await dispatchCliqInbound({
      runtime: makeRuntime(),
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount({ refreshToken: undefined }),
      parsed: makeParsed({ messageId: "native-msg-5", nativeMessageId: "native-msg-5" }),
      client: clientNoRt,
    });
    expect(addReaction).not.toHaveBeenCalled();
    expect(clientNoRt.sendMessage).not.toHaveBeenCalled(); // placeholder also needs refreshToken
  });
});

describe("dispatchCliqInbound active-turn ack reaction (#407)", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
  });

  afterEach(() => {
    setCliqDefaultLogger(null);
  });

  function makeParsed(overrides: Partial<ParsedCliqInbound> = {}): ParsedCliqInbound {
    return {
      text: "first dm",
      messageId: "native-msg-1",
      nativeMessageId: "native-msg-1",
      nativeMessageIdSource: "message_details.message.id",
      timestamp: "2026-12-27T12:00:00.000Z",
      senderId: "u-1",
      senderName: "Alice",
      chatId: "CT_dm_1",
      isGroup: false,
      isMention: false,
      mentionIds: [],
      attachments: [],
      handler: "message",
      ...overrides,
    };
  }

  function makeClient(opts: {
    addReaction?: (params: { chatId: string; messageId: string; emoji: string }) => Promise<boolean>;
    listChatMessages?: () => Promise<CliqChatMessageRef[]>;
  } = {}) {
    return {
      sendMessage: vi.fn(async () => ({ messageId: "bot-msg-1", chatId: "CT_dm_1" })),
      sendCard: vi.fn(async () => ({ messageId: "bot-card-1", chatId: "CT_dm_1" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "bot-media-1", chatId: "CT_dm_1" })),
      editMessage: vi.fn(async () => ({ messageId: "bot-msg-1", chatId: "CT_dm_1" })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages: vi.fn(opts.listChatMessages ?? (async () => [])),
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => ({ bytes: new Uint8Array(), contentType: "application/octet-stream" })),
      addMessageReaction: vi.fn(opts.addReaction ?? (async () => true)),
      removeMessageReaction: vi.fn(async () => true),
    };
  }

  function makeDeferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function makeHeldRuntime(firstEntered: () => void, releaseFirst: Promise<void>): CliqRuntime {
    let call = 0;
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({ agentId: "main", sessionKey: "s-1" }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          recordInboundSession: vi.fn(),
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p) => String(p.body ?? ""),
          finalizeInboundContext: (f) => f,
          dispatchReplyWithBufferedBlockDispatcher: vi.fn(async () => ({})),
        },
        inbound: {
          run: vi.fn(async () => {
            call++;
            if (call === 1) {
              firstEntered();
              await releaseFirst;
            }
            return {
              admission: { kind: "dispatch" },
              dispatched: true,
              dispatchResult: { counts: { final: 1 } },
            };
          }),
        },
        pairing: {
          buildPairingReply: () => "pair",
          upsertPairingRequest: async () => ({ code: "ABC", created: true }),
        },
      },
    };
  }

  it("posts ackReaction on a fresh turn and ackReactionActiveTurn (add-only) on an overlapping DM, logging ackClass", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const entered = makeDeferred();
    const release = makeDeferred();
    const runtime = makeHeldRuntime(entered.resolve, release.promise);
    const client = makeClient();

    const firstTurn = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount({ ackReaction: "👀", ackReactionActiveTurn: "⏳" }),
      parsed: makeParsed({ text: "first", messageId: "m-1", nativeMessageId: "m-1" }),
      client,
    });
    await entered.promise;

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account: makeAccount({ ackReaction: "👀", ackReactionActiveTurn: "⏳" }),
      parsed: makeParsed({ text: "second", messageId: "m-2", nativeMessageId: "m-2" }),
      client,
    });

    release.resolve();
    await firstTurn;

    expect(client.addMessageReaction).toHaveBeenCalledTimes(2);
    expect(client.addMessageReaction).toHaveBeenNthCalledWith(1, {
      chatId: "CT_dm_1",
      messageId: "m-1",
      emoji: "👀",
    });
    expect(client.addMessageReaction).toHaveBeenNthCalledWith(2, {
      chatId: "CT_dm_1",
      messageId: "m-2",
      emoji: "⏳",
    });
    expect(client.removeMessageReaction).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(infos).toHaveLength(2);
    expect(infos[0]).toContain("ack=sent");
    expect(infos[0]).toContain("ackClass=fresh");
    expect(infos[1]).toContain("ack=sent");
    expect(infos[1]).toContain("ackClass=active_turn");
  });

  it("posts ackReaction on a fresh channel turn and ackReactionActiveTurn on an overlapping channel follow-up (#411)", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const entered = makeDeferred();
    const release = makeDeferred();
    const runtime = makeHeldRuntime(entered.resolve, release.promise);
    const client = makeClient();
    const account = makeAccount({
      ackReaction: "\u{1F440}",
      ackReactionActiveTurn: "\u23F3",
      groupPolicy: "open",
    });
    const channel = (text: string, messageId: string): Partial<ParsedCliqInbound> => ({
      text,
      messageId,
      nativeMessageId: messageId,
      chatId: "CT_ch_1",
      channelId: "CT_ch_1",
      channelUniqueName: "general",
      isGroup: true,
      isMention: true,
      mentionIds: ["mybot"],
    });

    const firstTurn = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed(channel("first channel", "m-ch-1")),
      client,
    });
    await entered.promise;

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed(channel("second channel", "m-ch-2")),
      client,
    });

    release.resolve();
    await firstTurn;

    expect(client.addMessageReaction).toHaveBeenNthCalledWith(1, {
      chatId: "CT_ch_1",
      messageId: "m-ch-1",
      emoji: "\u{1F440}",
    });
    expect(client.addMessageReaction).toHaveBeenNthCalledWith(2, {
      chatId: "CT_ch_1",
      messageId: "m-ch-2",
      emoji: "\u23F3",
    });
    expect(client.removeMessageReaction).not.toHaveBeenCalled();
    expect(infos[0]).toContain("ackClass=fresh");
    expect(infos[1]).toContain("ackClass=active_turn");
  });

  it("keeps different channels independent: a message in another channel while one is active still gets the fresh reaction (#411)", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const entered = makeDeferred();
    const release = makeDeferred();
    const runtime = makeHeldRuntime(entered.resolve, release.promise);
    const client = makeClient();
    const account = makeAccount({ ackReaction: "\u{1F440}", ackReactionActiveTurn: "\u23F3", groupPolicy: "open" });
    const channel = (uniqueName: string, chatId: string, messageId: string): Partial<ParsedCliqInbound> => ({
      text: `msg ${messageId}`,
      messageId,
      nativeMessageId: messageId,
      chatId,
      channelId: chatId,
      channelUniqueName: uniqueName,
      isGroup: true,
      isMention: true,
      mentionIds: ["mybot"],
    });
    const runtimeOther = makeRuntime();
    (runtimeOther.channel.routing as { resolveAgentRoute: unknown }).resolveAgentRoute = () => ({
      agentId: "main",
      sessionKey: "s-other",
    });

    const firstTurn = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed(channel("general", "CT_ch_1", "m-a")),
      client,
    });
    await entered.promise;

    await dispatchCliqInbound({
      runtime: runtimeOther,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed(channel("random", "CT_ch_2", "m-b")),
      client,
    });

    release.resolve();
    await firstTurn;

    expect(client.addMessageReaction).toHaveBeenCalledTimes(2);
    expect(client.addMessageReaction).toHaveBeenNthCalledWith(2, {
      chatId: "CT_ch_2",
      messageId: "m-b",
      emoji: "\u{1F440}",
    });
    expect(infos[1]).toContain("ackClass=fresh");
  });

  it("still honors the ack scope for overlapping channel messages: unmentioned follow-up gets no reaction under group-mentions (#411)", async () => {
    const entered = makeDeferred();
    const release = makeDeferred();
    const runtime = makeHeldRuntime(entered.resolve, release.promise);
    const client = makeClient();
    const account = makeAccount({
      ackReaction: "\u{1F440}",
      ackReactionActiveTurn: "\u23F3",
      ackReactionScope: "group-mentions",
      groupPolicy: "open",
    });
    const base: Partial<ParsedCliqInbound> = {
      chatId: "CT_ch_1",
      channelId: "CT_ch_1",
      channelUniqueName: "general",
      isGroup: true,
    };

    const firstTurn = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed({ ...base, text: "hi bot", messageId: "m-1", nativeMessageId: "m-1", isMention: true, mentionIds: ["mybot"] }),
      client,
    });
    await entered.promise;

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed({ ...base, text: "just chatting", messageId: "m-2", nativeMessageId: "m-2", isMention: false, mentionIds: [] }),
      client,
    });

    release.resolve();
    await firstTurn;

    expect(client.addMessageReaction).toHaveBeenCalledTimes(1);
    expect(client.addMessageReaction).toHaveBeenCalledWith({
      chatId: "CT_ch_1",
      messageId: "m-1",
      emoji: "\u{1F440}",
    });
  });

  it("supports Zomoji shortcode and guarded chat.history.id lookup on an overlapping DM", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const entered = makeDeferred();
    const release = makeDeferred();
    const runtime = makeHeldRuntime(entered.resolve, release.promise);
    const ts = Date.parse("2026-12-27T12:00:05.000Z");
    const client = makeClient({
      listChatMessages: async () => [
        {
          messageId: "hist-m-2",
          chatId: "CT_dm_1",
          text: "second from history",
          senderId: "u-1",
          timestamp: String(ts + 50),
        },
      ],
    });
    const account = makeAccount({ ackReaction: "👀", ackReactionActiveTurn: ":hourglass:" });

    const firstTurn = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed({ text: "first", messageId: "m-1", nativeMessageId: "m-1" }),
      client,
    });
    await entered.promise;

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed({
        text: "second from history",
        messageId: "evt:2",
        nativeMessageId: undefined,
        nativeMessageIdSource: "none",
        messageDetailsTimeMs: ts,
      }),
      client,
    });

    release.resolve();
    await firstTurn;

    expect(client.listChatMessages).toHaveBeenCalledTimes(1);
    expect(client.addMessageReaction).toHaveBeenNthCalledWith(2, {
      chatId: "CT_dm_1",
      messageId: "hist-m-2",
      emoji: ":hourglass:",
    });
    expect(client.removeMessageReaction).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(infos[1]).toContain("nativeMessageIdSource=chat.history.id");
    expect(infos[1]).toContain("ack=sent");
    expect(infos[1]).toContain("ackClass=active_turn");
  });

  it("disables only the overlapping-turn reaction when ackReactionActiveTurn is empty, without posting a placeholder", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const entered = makeDeferred();
    const release = makeDeferred();
    const runtime = makeHeldRuntime(entered.resolve, release.promise);
    const client = makeClient();
    const account = makeAccount({ ackReaction: "👀", ackReactionActiveTurn: "" });

    const firstTurn = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed({ text: "first", messageId: "m-1", nativeMessageId: "m-1" }),
      client,
    });
    await entered.promise;

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed({
        text: "second",
        messageId: "evt:2",
        nativeMessageId: undefined,
        nativeMessageIdSource: "none",
        messageDetailsTimeMs: Date.parse("2026-12-27T12:00:05.000Z"),
      }),
      client,
    });

    release.resolve();
    await firstTurn;

    expect(client.addMessageReaction).toHaveBeenCalledTimes(1);
    expect(client.addMessageReaction).toHaveBeenCalledWith({
      chatId: "CT_dm_1",
      messageId: "m-1",
      emoji: "👀",
    });
    expect(client.listChatMessages).not.toHaveBeenCalled();
    expect(client.removeMessageReaction).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(infos[0]).toContain("ack=sent");
    expect(infos[0]).toContain("ackClass=fresh");
    expect(infos[1]).toContain("ack=skipped");
    expect(infos[1]).toContain("ackSkip=emoji_empty");
    expect(infos[1]).toContain("ackClass=active_turn");
  });

  it("skips overlapping-turn reaction when normal ackReaction is empty (no history lookup, no placeholder)", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const entered = makeDeferred();
    const release = makeDeferred();
    const runtime = makeHeldRuntime(entered.resolve, release.promise);
    const client = makeClient();
    const account = makeAccount({ ackReaction: "", ackReactionActiveTurn: "⏳" });

    const firstTurn = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed({ text: "first", messageId: "m-1", nativeMessageId: "m-1" }),
      client,
    });
    await entered.promise;

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
      account,
      parsed: makeParsed({
        text: "second",
        messageId: "evt:2",
        nativeMessageId: undefined,
        nativeMessageIdSource: "none",
        messageDetailsTimeMs: Date.parse("2026-12-27T12:00:05.000Z"),
      }),
      client,
    });

    release.resolve();
    await firstTurn;

    expect(client.addMessageReaction).not.toHaveBeenCalled();
    expect(client.listChatMessages).not.toHaveBeenCalled();
    // Fresh turn keeps its placeholder; overlapping turn must NOT post a second placeholder.
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(infos[0]).toContain("ack=skipped");
    expect(infos[0]).toContain("ackSkip=emoji_empty");
    expect(infos[0]).toContain("ackClass=fresh");
    expect(infos[1]).toContain("ack=skipped");
    expect(infos[1]).toContain("ackSkip=emoji_empty");
    expect(infos[1]).toContain("ackClass=active_turn");
  });

  it("does not fail the turn or post a second placeholder when the overlapping-turn reaction fails or throws", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });

    for (const mode of ["false", "throw"] as const) {
      resetCliqDedupeForTest();
      infos.length = 0;
      const entered = makeDeferred();
      const release = makeDeferred();
      const runtime = makeHeldRuntime(entered.resolve, release.promise);
      let call = 0;
      const client = makeClient({
        addReaction: async () => {
          call++;
          if (call === 2) {
            if (mode === "throw") throw new Error("oauthtoken_scope_invalid");
            return false;
          }
          return true;
        },
      });
      const onError = vi.fn();
      const account = makeAccount({ ackReaction: "👀", ackReactionActiveTurn: "⏳" });

      const firstTurn = dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
        account,
        parsed: makeParsed({ text: "first", messageId: "m-1", nativeMessageId: "m-1" }),
        client,
        onError,
      });
      await entered.promise;

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: {} } } as unknown as OpenClawConfig,
        account,
        parsed: makeParsed({ text: "second", messageId: "m-2", nativeMessageId: "m-2" }),
        client,
        onError,
      });

      release.resolve();
      await firstTurn;

      expect(client.addMessageReaction).toHaveBeenCalledTimes(2);
      expect(client.removeMessageReaction).not.toHaveBeenCalled();
      expect(client.sendMessage).not.toHaveBeenCalled();
      expect(infos[1]).toContain("ack=failed");
      expect(infos[1]).toContain("ackClass=active_turn");
      if (mode === "throw") {
        expect(onError).toHaveBeenCalledWith(expect.any(Error), { kind: "ack-reaction" });
      }
    }
  });

  it("honors messages.ackReactionScope=off on an overlapping DM without posting a placeholder", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    const entered = makeDeferred();
    const release = makeDeferred();
    const runtime = makeHeldRuntime(entered.resolve, release.promise);
    const client = makeClient();
    const cfg = { channels: { cliq: {} }, messages: { ackReactionScope: "off" } } as unknown as OpenClawConfig;
    const account = makeAccount({ ackReaction: "👀", ackReactionActiveTurn: "⏳" });

    const firstTurn = dispatchCliqInbound({
      runtime,
      cfg,
      account,
      parsed: makeParsed({ text: "first", messageId: "m-1", nativeMessageId: "m-1" }),
      client,
    });
    await entered.promise;

    await dispatchCliqInbound({
      runtime,
      cfg,
      account,
      parsed: makeParsed({ text: "second", messageId: "m-2", nativeMessageId: "m-2" }),
      client,
    });

    release.resolve();
    await firstTurn;

    expect(client.addMessageReaction).not.toHaveBeenCalled();
    // Fresh turn keeps its placeholder; overlapping turn must NOT post a second placeholder.
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(infos[0]).toContain("ack=skipped");
    expect(infos[0]).toContain("ackSkip=scope");
    expect(infos[0]).toContain("ackClass=fresh");
    expect(infos[1]).toContain("ack=skipped");
    expect(infos[1]).toContain("ackSkip=scope");
    expect(infos[1]).toContain("ackClass=active_turn");
  });
});

describe("inbound id observation store + doctor reporting (#390)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "cliq-id-obs-"));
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

  it("persists value-free observation stats across source transitions", () => {
    recordCliqInboundIdObservation({ accountId: "default", source: "none" });
    const first = readCliqInboundIdObservation({ accountId: "default" });
    expect(first?.nativeSeen).toBe(false);
    expect(formatCliqInboundIdObservation(first)).toContain("not seen");

    recordCliqInboundIdObservation({ accountId: "default", source: "message_details.message.id" });
    const second = readCliqInboundIdObservation({ accountId: "default" });
    expect(second?.nativeSeen).toBe(true);
    expect(second?.lastSource).toBe("message_details.message.id");
    expect(formatCliqInboundIdObservation(second)).toContain("seen (last source=message_details.message.id");
  });

  it("doctor reports native id observation and reaction scope availability", async () => {
    recordCliqInboundIdObservation({ accountId: "default", source: "message_details.message.id" });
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
      getClient: () => ({
        getAccessToken: async () => "at",
        getRefreshedAccessToken: async () => "rt-at",
        getGrantedScopes: (grant) =>
          grant === "refresh_token"
            ? ["ZohoCliq.Channels.UPDATE", "ZohoCliq.Messages.UPDATE", "ZohoCliq.Chats.UPDATE", "ZohoCliq.messageactions.CREATE"]
            : ["ZohoCliq.Webhooks.CREATE", "ZohoCliq.Users.READ", "ZohoCliq.Channels.READ"],
        getApiBase: () => "https://cliq.zoho.eu",
        listUsers: async () => [],
        listChannels: async () => [],
        sendMessage: async () => ({}),
      }),
    });
    const capStage = report.stages.find((s) => s.id === "capabilities");
    expect(capStage?.evidence.some((e) => e.includes("reactions=granted"))).toBe(true);
    const botStage = report.stages.find((s) => s.id === "bot_handlers");
    expect(botStage?.evidence.some((e) => e.includes("native message id observation: seen"))).toBe(true);
  });
});
