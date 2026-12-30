const { saveMediaBufferMock } = vi.hoisted(() => ({
  saveMediaBufferMock: vi.fn(async (
    _buffer: Buffer,
    contentType?: string,
    _subdir?: string,
    _maxBytes?: number,
    originalFilename?: string,
  ) => ({
    id: `mock-${originalFilename ?? "file"}`,
    path: `/mocked/media-store/inbound/${originalFilename ?? "file"}`,
    size: 4,
    contentType,
  })),
}));

vi.mock("openclaw/plugin-sdk/media-store", () => ({
  saveMediaBuffer: saveMediaBufferMock,
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import {
  finalizeInboundContext as finalizeSdkInboundContext,
  type GetReplyOptions,
} from "openclaw/plugin-sdk/reply-runtime";
import {
  parseCliqWebhookPayload,
  describeCliqPayloadRejection,
  readJsonBody,
  resolveCliqMentionDecision,
  resolveCliqMentionFacts,
  dispatchCliqInbound,
  isCliqSessionConflictError,
  isCliqSilentDispatchResult,
  cliqThinkingAbortSignal,
  deliverCliqQueuedFollowupBatch,
  isCliqUnmentionedGroupTurn,
  isCliqExplicitBotMention,
  resolveCliqThinkingUnmentioned,
  cliqUnmentionedPlaceholderAdmitted,
  cliqUnmentionedProgressAdmitted,
  resolveCliqCommandUnmentioned,
  cliqUnmentionedCommandAuthorized,
  CLIQ_UNMENTIONED_GROUP_PROMPT,
  type CliqWebhookPayload,
  type ParsedCliqInbound,
  type CliqRuntime,
} from "./inbound.js";
import {
  CLIQ_HANDLER_SCHEMA_VERSION,
} from "./handler-schema.js";
import { verifyWebhookSecret } from "./webhook-security.js";
import { lookupCliqChatId, resetCliqTypingState } from "./heartbeat.js";
import { resolveCliqConfig, CliqChatHistoryHttpError, type ResolvedCliqAccount } from "./client.js";
import { setCliqDefaultLogger } from "./logger.js";

function account(overrides: Partial<ResolvedCliqAccount> = {}): ResolvedCliqAccount {
  return {
    accountId: null,
    clientId: "id",
    clientSecret: "secret",
    botId: "bot",
    botName: "Bot",
    webhookSecret: undefined,
    allowFrom: [],
    dmPolicy: undefined,
    ackPolicy: "after_dispatch",
    selfSenderIds: [],
    blockStreaming: false,
    streaming: { mode: "off", progress: {} },
    thinking: { mode: "off", text: "💭 …" },
    welcome: { enabled: false, text: "", textRejoin: "" },
    pairing: { notifyOwnerTarget: null, approveLabel: "Approve", denyLabel: "Deny", approvalTitle: "🔐 Pairing request", approvedOwnerText: "✅ Approved.", deniedOwnerText: "🚫 Denied." },
    ...overrides,
  };
}

function reqWithHeaders(
  headers: Record<string, string | string[] | undefined>,
): Pick<IncomingMessage, "headers"> {
  return { headers } as Pick<IncomingMessage, "headers">;
}

function dmPayload(overrides: Partial<CliqWebhookPayload> = {}): CliqWebhookPayload {
  return {
    handler: "message",
    message: "hello bot",
    user: { id: "u1", name: "Alice" },
    chat: { id: "CT_dm_chat-B1" },
    ...overrides,
  };
}

function groupPayload(overrides: Partial<CliqWebhookPayload> = {}): CliqWebhookPayload {
  return {
    handler: "mention",
    message: "hey @bot please help",
    user: { id: "u2", name: "Bob" },
    chat: {
      id: "CT_channel_chat",
      type: "channel",
      chat_type: "channel",
      channel_unique_name: "dev-team",
      title: "#dev-team",
    },
    mentions: [{ id: "bot", name: "Bot", type: "bot" }],
    ...overrides,
  };
}

describe("verifyWebhookSecret", () => {
  it("fails closed when no secret is configured", () => {
    expect(verifyWebhookSecret(reqWithHeaders({}), undefined)).toBe(false);
  });

  it("rejects when secret configured but header missing", () => {
    expect(verifyWebhookSecret(reqWithHeaders({}), "s3cr3t")).toBe(false);
  });

  it("matches x-cliq-webhook-secret header", () => {
    expect(
      verifyWebhookSecret(
        reqWithHeaders({ "x-cliq-webhook-secret": "s3cr3t" }),
        "s3cr3t",
      ),
    ).toBe(true);
  });

  it("rejects non-canonical headers (single-header enforcement)", () => {
    // Only `x-cliq-webhook-secret` is honored; Authorization / x-webhook-secret
    // must NOT bypass the secret check even when they carry the right value.
    expect(
      verifyWebhookSecret(
        reqWithHeaders({ authorization: `Bearer s3cr3t` }),
        "s3cr3t",
      ),
    ).toBe(false);
    expect(
      verifyWebhookSecret(
        reqWithHeaders({ "x-webhook-secret": "s3cr3t" }),
        "s3cr3t",
      ),
    ).toBe(false);
  });

  it("uses constant-time comparison (does not short-circuit on length)", () => {
    // A mismatched-length secret should still be rejected, and a matching
    // secret accepted. The exact timing is not asserted here (that would be
    // flaky in CI), only correctness.
    expect(
      verifyWebhookSecret(
        reqWithHeaders({ "x-cliq-webhook-secret": "s3cr" }),
        "s3cr3t-longer",
      ),
    ).toBe(false);
    expect(
      verifyWebhookSecret(
        reqWithHeaders({ "x-cliq-webhook-secret": "s3cr3t-longer" }),
        "s3cr3t-longer",
      ),
    ).toBe(true);
  });

  it("rejects mismatched secret", () => {
    expect(
      verifyWebhookSecret(
        reqWithHeaders({ "x-cliq-webhook-secret": "wrong" }),
        "s3cr3t",
      ),
    ).toBe(false);
  });
});

describe("parseCliqWebhookPayload", () => {
  it("parses a DM message-handler payload with string message", () => {
    const parsed = parseCliqWebhookPayload(dmPayload());
    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("hello bot");
    expect(parsed!.senderId).toBe("u1");
    expect(parsed!.senderName).toBe("Alice");
    expect(parsed!.chatId).toBe("CT_dm_chat-B1");
    expect(parsed!.isGroup).toBe(false);
    expect(parsed!.isMention).toBe(false);
    expect(parsed!.handler).toBe("message");
    expect(parsed!.organization?.source).toBe("absent");
  });

  it("classifies organization_id as unverified handler-forwarded evidence", () => {
    const parsed = parseCliqWebhookPayload(
      dmPayload({ user: { id: "u1", name: "Alice", organization_id: "org-1" } }),
    );
    expect(parsed!.organization).toMatchObject({
      organizationId: "org-1",
      trust: "handler_forwarded_unverified",
    });
  });

  it("parses a group mention payload with object message", () => {
    const parsed = parseCliqWebhookPayload(
      groupPayload({ message: { text: "  hi @bot  ", id: "m1", time: "2024-01-01" } }),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("hi @bot");
    expect(parsed!.messageId).toBe("m1");
    expect(parsed!.timestamp).toBe("2024-01-01");
    expect(parsed!.isGroup).toBe(true);
    expect(parsed!.channelUniqueName).toBe("dev-team");
    expect(parsed!.channelName).toBe("dev-team");
    expect(parsed!.isMention).toBe(true);
    expect(parsed!.mentionIds).toEqual(["bot"]);
  });

  it("extracts channel name from chat.title when channel object absent", () => {
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        channel: undefined,
        chat: {
          id: "CT_x_y",
          type: "channel",
          chat_type: "channel",
          title: "#announcements",
        },
      }),
    );
    expect(parsed!.channelName).toBe("announcements");
    expect(parsed!.isGroup).toBe(true);
  });

  it("unwraps a wrapped params payload", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "mention",
      params: {
        message: { text: "via params" },
        user: { id: "u3", name: "Carol" },
        chat: { id: "CT_p" },
      },
    } as CliqWebhookPayload);
    expect(parsed!.text).toBe("via params");
    expect(parsed!.senderId).toBe("u3");
    expect(parsed!.chatId).toBe("CT_p");
  });

  it("retains a wrapped eventId as the runtime MessageSid (issue #204)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      params: {
        message: { text: "/new" },
        eventId: "wrapped-delivery-1",
        user: { id: "u3", name: "Carol" },
        chat: { id: "CT_p" },
      },
    } as CliqWebhookPayload);
    expect(parsed!.messageId).toBe("evt:wrapped-delivery-1");
  });

  it("falls back to payload.text when message missing", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      text: "fallback text",
      user: { id: "u4" },
      chat: { id: "CT_fb" },
    } as CliqWebhookPayload);
    expect(parsed!.text).toBe("fallback text");
  });

  it("returns null when text missing", () => {
    expect(parseCliqWebhookPayload({ user: { id: "u" } })).toBeNull();
  });

  it.each(["", "   ", null, { text: " " }])(
    "accepts a directed textless handler message while retaining event identity: %j",
    (message) => {
      const parsed = parseCliqWebhookPayload({
        handler: "mention", handlerSchema: "v6", message,
        eventId: "event-334", user: { id: "u1" },
        chat: { id: "CT_channel", type: "channel" },
      });
      expect(parsed?.text).toBe("");
      expect(parsed?.isMention).toBe(true);
      expect(parsed?.messageId).toBe("evt:event-334");
    },
  );

  it("admits a Message-handler textless reply with an explicit parent", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message", message: { text: "", id: "m-new", reply_to: "m-parent" },
      user: { id: "u1" }, chat: { id: "CT_dm" },
    });
    expect(parsed?.messageId).toBe("m-new");
    expect(parsed?.replyTo?.messageId).toBe("m-parent");
    const withoutTextField = parseCliqWebhookPayload({
      handler: "message", message: { id: "m-new", reply_to: "m-parent" },
      user: { id: "u1" }, chat: { id: "CT_dm" },
    });
    expect(withoutTextField?.replyTo?.messageId).toBe("m-parent");
  });

  it("does not accept malformed or unidentified empty messages", () => {
    const base = { handler: "mention", message: "", user: { id: "u1" }, chat: { id: "CT1" } };
    expect(parseCliqWebhookPayload({ ...base, message: undefined })).toBeNull();
    expect(parseCliqWebhookPayload({ ...base, message: {} })).toBeNull();
    expect(parseCliqWebhookPayload({ ...base, handler: "unknown" })).toBeNull();
    expect(parseCliqWebhookPayload({ ...base, user: {} })).toBeNull();
    expect(parseCliqWebhookPayload({ ...base, user: { id: " " } })).toBeNull();
    expect(parseCliqWebhookPayload({ ...base, chat: {} })).toBeNull();
  });

  it("returns null when user id missing", () => {
    expect(
      parseCliqWebhookPayload({ message: "hi", user: {} } as CliqWebhookPayload),
    ).toBeNull();
  });

  it("returns null for non-object payloads", () => {
    expect(parseCliqWebhookPayload("nope")).toBeNull();
    expect(parseCliqWebhookPayload(null)).toBeNull();
    expect(parseCliqWebhookPayload([1, 2])).toBeNull();
  });

  it("promotes a forwarded_message body to the turn text (issue #223)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "",
      user: { id: "u-gregor", name: "Gregor" },
      chat: { id: "CT_dm" },
      forwarded_message: {
        text: "Hi Gregor\nHier nochmal etwas für die Wand",
        sender: { id: "u-seb", name: "Sebastian" },
        time: "22 Juli 2026, 10:58 AM",
      },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("Hi Gregor\nHier nochmal etwas für die Wand");
    expect(parsed!.forward).toEqual({
      text: "Hi Gregor\nHier nochmal etwas für die Wand",
      senderName: "Sebastian",
      senderId: "u-seb",
      time: "22 Juli 2026, 10:58 AM",
      messageId: undefined,
      sourceTitle: undefined,
    });
  });

  it("keeps a caption and still surfaces the forwarded original (issue #223)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "kannst du den Inhalt sehen?",
      user: { id: "u-gregor" },
      chat: { id: "CT_dm" },
      forwarded: { text: "original body", sender: { name: "Ada" } },
    } as CliqWebhookPayload);
    expect(parsed!.text).toBe("kannst du den Inhalt sehen?");
    expect(parsed!.forward?.text).toBe("original body");
    expect(parsed!.forward?.senderName).toBe("Ada");
  });

  it("does not reject a recognized forward that carried no readable text (issue #223)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "",
      user: { id: "u1" },
      chat: { id: "CT_dm" },
      is_forwarded: true,
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("<forwarded message>");
  });

  describe("describeCliqPayloadRejection (issue #224)", () => {
    it("names missing user.id without leaking values", () => {
      const reason = describeCliqPayloadRejection({
        message: "secret body",
        user: {},
      });
      expect(reason).toMatch(/no user\.id/);
      expect(reason).toMatch(/top-level keys: message,user/);
      expect(reason).not.toContain("secret body");
    });

    it("names a textless payload without leaking values", () => {
      const reason = describeCliqPayloadRejection({ user: { id: "u1" } });
      expect(reason).toMatch(/no usable message text/);
      expect(reason).not.toContain("u1");
    });

    it("names a non-object payload", () => {
      expect(describeCliqPayloadRejection(null)).toMatch(/not a JSON object/);
      expect(describeCliqPayloadRejection("x")).toMatch(/string/);
    });
  });

  describe("Cliq Form submissions (Phase 3)", () => {
    it("synthesizes the body from form values + surfaces structured fields", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "form",
        form: { name: "approval_request" },
        values: {
          approver: "alice@corp.com",
          priority: { label: "High", value: "high" },
          reason: "prod deploy gate",
        },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm_chat-B1" },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe(
        [
          "Form: approval_request",
          "approver: alice@corp.com",
          "priority: High",
          "reason: prod deploy gate",
        ].join("\n"),
      );
      expect(parsed!.formName).toBe("approval_request");
      expect(parsed!.formValues).toEqual({
        approver: "alice@corp.com",
        priority: { label: "High", value: "high" },
        reason: "prod deploy gate",
      });
      // A form submission is a directed action at the bot → implicit mention.
      expect(parsed!.isMention).toBe(true);
      expect(parsed!.handler).toBe("form");
    });

    it("recognizes a form submission via values-only payload (no handler marker)", () => {
      const parsed = parseCliqWebhookPayload({
        values: { x: "1", y: "2" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe("x: 1\ny: 2");
      expect(parsed!.formValues).toEqual({ x: "1", y: "2" });
      expect(parsed!.isMention).toBe(true);
    });

    it("marks a group form submission as an implicit mention (admitted without @mention)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "form",
        form: { name: "param_capture" },
        values: { model: "gpt-4" },
        user: { id: "u2", name: "Bob" },
        chat: {
          id: "CT_channel_chat",
          type: "channel",
          chat_type: "channel",
          channel_unique_name: "dev-team",
          title: "#dev-team",
        },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.isGroup).toBe(true);
      expect(parsed!.channelUniqueName).toBe("dev-team");
      expect(parsed!.isMention).toBe(true);
      expect(parsed!.formValues).toEqual({ model: "gpt-4" });
    });

    it("unwraps a params-wrapped form payload", () => {
      const parsed = parseCliqWebhookPayload({
        params: {
          form: { name: "wrapped" },
          values: { a: "1" },
          user: { id: "u1", name: "Alice" },
          chat: { id: "CT_dm" },
        },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe("Form: wrapped\na: 1");
      expect(parsed!.formName).toBe("wrapped");
    });

    it("returns null when a form payload carries no values", () => {
      expect(
        parseCliqWebhookPayload({
          handler: "form",
          form: { name: "empty" },
          user: { id: "u1", name: "Alice" },
          chat: { id: "CT_dm" },
        } as CliqWebhookPayload),
      ).toBeNull();
    });

    it("returns null when a form has only empty field values", () => {
      expect(
        parseCliqWebhookPayload({
          handler: "form",
          form: { name: "f" },
          values: { a: "", b: null },
          user: { id: "u1", name: "Alice" },
          chat: { id: "CT_dm" },
        } as CliqWebhookPayload),
      ).toBeNull();
    });

    it("still requires a user id for a form submission", () => {
      expect(
        parseCliqWebhookPayload({
          handler: "form",
          values: { a: "1" },
          user: {},
          chat: { id: "CT_dm" },
        } as CliqWebhookPayload),
      ).toBeNull();
    });
  });

  describe("Bot Participation Handler (issue #279)", () => {
    it("parses a participation_handler message_sent payload with message in data", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "participation",
        operation: "message_sent",
        data: {
          message: "Hallo alle zusammen im Kanal!",
        },
        user: { id: "u123", name: "Gregor Sprint" },
        chat: {
          id: "CT_channel_123",
          type: "channel",
          chat_type: "channel",
          channel_unique_name: "gregorfinnitest",
          title: "#GregorFinniTest",
        },
        eventId: "ev-part-1",
      } as CliqWebhookPayload);

      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe("Hallo alle zusammen im Kanal!");
      expect(parsed!.senderId).toBe("u123");
      expect(parsed!.senderName).toBe("Gregor Sprint");
      expect(parsed!.isGroup).toBe(true);
      expect(parsed!.channelUniqueName).toBe("gregorfinnitest");
      expect(parsed!.channelName).toBe("GregorFinniTest");
      expect(parsed!.handler).toBe("participation");
      expect(parsed!.isMention).toBe(false);
      expect(parsed!.messageId).toBe("evt:ev-part-1");
    });

    it("parses a participation_handler payload when message is at top-level", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "participation",
        operation: "message_sent",
        message: "Direkte Nachricht im Root",
        user: { id: "u123", name: "Gregor Sprint" },
        chat: {
          id: "CT_channel_123",
          type: "channel",
          channel_unique_name: "gregorfinnitest",
        },
      } as CliqWebhookPayload);

      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe("Direkte Nachricht im Root");
      expect(parsed!.isGroup).toBe(true);
      expect(parsed!.handler).toBe("participation");
    });

    it("parses a v6 participation_handler message_sent where data.message is a JSON string (issue #315)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "participation",
        operation: "message_sent",
        data: {
          message: JSON.stringify({
            text: "Hallo Kanal",
            id: "m-v6-1",
            attachments: [{ id: "voice-1", name: "voice-note.wav", type: "audio/wav" }],
          }),
        },
        user: { id: "u123", name: "Gregor Sprint" },
        chat: {
          id: "CT_channel_123",
          type: "channel",
          chat_type: "channel",
          channel_unique_name: "gregorfinnitest",
          title: "#GregorFinniTest",
        },
        eventId: "ev-part-v6",
      } as CliqWebhookPayload);

      expect(parsed).not.toBeNull();
      // The stringified object is normalized before unwrapping: the agent sees
      // the text, not the raw JSON, and the voice attachment survives.
      expect(parsed!.text).toBe("Hallo Kanal");
      expect(parsed!.text).not.toContain("{");
      expect(parsed!.attachments).toEqual([
        { fileId: "voice-1", fileName: "voice-note.wav", mimeType: "audio/wav" },
      ]);
      expect(parsed!.messageId).toBe("m-v6-1");
      expect(parsed!.isGroup).toBe(true);
      expect(parsed!.channelUniqueName).toBe("gregorfinnitest");
      expect(parsed!.handler).toBe("participation");
      expect(parsed!.isMention).toBe(false);
    });

    it("parses a v6 participation payload whose top-level message is a JSON string (issue #315)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "participation",
        operation: "message_sent",
        message: JSON.stringify({ text: "Root-JSON", attachments: ["voice-sample.wav"] }),
        user: { id: "u123", name: "Gregor Sprint" },
        chat: { id: "CT_channel_123", type: "channel", channel_unique_name: "gregorfinnitest" },
      } as CliqWebhookPayload);

      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe("<file: voice-sample.wav>\nRoot-JSON");
      expect(parsed!.attachments).toEqual([{ fileName: "voice-sample.wav" }]);
    });

    it("leaves a non-JSON string message untouched (issue #315)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "participation",
        operation: "message_sent",
        data: { message: "{this is not json" },
        user: { id: "u123", name: "Gregor Sprint" },
        chat: { id: "CT_channel_123", type: "channel", channel_unique_name: "gregorfinnitest" },
      } as CliqWebhookPayload);

      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe("{this is not json");
      expect(parsed!.attachments).toEqual([]);
    });

    it("leaves user-typed JSON without message-object keys as plain text (issue #315)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: '{"a": 1}',
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);

      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe('{"a": 1}');
    });

    it("leaves a stringified JSON array message untouched (issue #315)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "participation",
        operation: "message_sent",
        data: { message: '["not", "an", "object"]' },
        user: { id: "u123", name: "Gregor Sprint" },
        chat: { id: "CT_channel_123", type: "channel" },
      } as CliqWebhookPayload);

      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe('["not", "an", "object"]');
    });

    it("returns null for non-message participation operations (e.g. bot_added)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "participation",
        operation: "bot_added",
        user: { id: "u123", name: "Gregor Sprint" },
        chat: { id: "CT_channel_123" },
      } as CliqWebhookPayload);

      expect(parsed).toBeNull();
    });
  });

  describe("Agent-rendered form button-click response (Phase 3, sub-part c)", () => {
    it("parses a __cliq_form__ sentinel payload into structured FormValues", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: { text: "__cliq_form__ priority=high", id: "m1" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      // The sentinel is stripped from the agent-visible body; the
      // human-readable `<field>: <value>` rendering remains.
      expect(parsed!.text).toBe("priority: high");
      // The structured field/value is surfaced for a tool call.
      expect(parsed!.formValues).toEqual({ priority: "high" });
      // No form name on the agent-rendered path (the agent knows its form).
      expect(parsed!.formName).toBeUndefined();
      // A button click is a directed action at the bot → implicit mention.
      expect(parsed!.isMention).toBe(true);
    });

    it("preserves spaces and = in the button-click value", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: { text: "__cliq_form__ reason=deploy the prod=build", id: "m2" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.formValues).toEqual({ reason: "deploy the prod=build" });
      expect(parsed!.text).toBe("reason: deploy the prod=build");
    });

    it("marks a group button-click response as an implicit mention", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: { text: "__cliq_form__ env=prod", id: "m3" },
        user: { id: "u2", name: "Bob" },
        chat: {
          id: "CT_channel_chat",
          type: "channel",
          chat_type: "channel",
          channel_unique_name: "dev-team",
          title: "#dev-team",
        },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.isGroup).toBe(true);
      // Admitted without a separate @mention (directed action at the bot).
      expect(parsed!.isMention).toBe(true);
      expect(parsed!.formValues).toEqual({ env: "prod" });
    });

    it("treats a free-text `field: value` reply as an ordinary message (no FormValues)", () => {
      // A summary-card text-field reply is NOT sentinel-prefixed → it stays
      // plain text. Only prompt-card button clicks are structured.
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: { text: "version: 1.2.3", id: "m4" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe("version: 1.2.3");
      expect(parsed!.formValues).toBeUndefined();
      expect(parsed!.isMention).toBe(false);
    });

    it("a malformed sentinel payload (no =) still dispatches with empty FormValues", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: { text: "__cliq_form__ bogus", id: "m5" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.text).toBe("bogus");
      expect(parsed!.formValues).toBeUndefined();
      expect(parsed!.isMention).toBe(true);
    });
  });

  it("parses a file attachment (type=file) with caption and synthesizes text", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: { id: "m-file-1", time: "1700000000000" },
      content: {
        file: {
          id: "fileid-abc",
          name: "report.pdf",
          type: "application/pdf",
        },
        comment: "here is the report",
      },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.attachments).toEqual([
      {
        fileId: "fileid-abc",
        fileName: "report.pdf",
        mimeType: "application/pdf",
        caption: "here is the report",
      },
    ]);
    // The comment surfaces as text when the message body is empty.
    expect(parsed!.text).toBe("here is the report");
    expect(parsed!.messageId).toBe("m-file-1");
  });

  it("synthesizes a <media> placeholder when a file has no caption or text", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: { id: "m-file-2" },
      content: {
        file: { id: "img-1", name: "photo.png", type: "image/png" },
      },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("<media:image>");
    expect(parsed!.attachments).toHaveLength(1);
    expect(parsed!.attachments[0].caption).toBeUndefined();
  });

  it("parses an attachments array fallback", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: "see this",
      attachments: [
        { id: "att-1", name: "slide.png", type: "image/png" },
        { id: "att-2", name: "voice.mp3", type: "audio/mpeg" },
      ],
    } as CliqWebhookPayload);
    expect(parsed!.attachments).toHaveLength(2);
    expect(parsed!.attachments[0].fileId).toBe("att-1");
    expect(parsed!.attachments[1].fileId).toBe("att-2");
  });

  it("returns null when a file payload carries no resolvable file id", () => {
    // A bare `file` string is the file NAME only — no id — so it is not
    // downloadable and there is no text/caption to dispatch → drop the event.
    expect(
      parseCliqWebhookPayload({
        handler: "message",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm_chat-B1" },
        file: "some-file.txt",
      } as CliqWebhookPayload),
    ).toBeNull();
  });

  it("parses a name-only attachments array (bot Message handler strings, issue #84)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "was siehst du?",
      user: { id: "20000000001", name: "Alice" },
      chat: { id: "CT_dm-B2", type: "bot" },
      attachments: ["2020_03.png"],
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.attachments).toEqual([{ fileName: "2020_03.png" }]);
    // No fileId — the body prepends the file name alongside the caption.
    expect(parsed!.text).toBe("<file: 2020_03.png>\nwas siehst du?");
  });

  it("parses the live voice-message name-only form without inventing an id", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "",
      user: { id: "20000000001", name: "Alice" },
      chat: { id: "CT_dm-B2", type: "bot" },
      attachments: ["voice-sample.wav"],
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.attachments).toEqual([
      { fileName: "voice-sample.wav" },
    ]);
    expect(parsed!.text).toBe("<file: voice-sample.wav>");
  });

  it("parses nested IDs and download URLs from params-wrapped attachment variants", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      params: {
        message: { text: "voice" },
        user: { id: "u1" },
        chat: { id: "CT_dm" },
        attachments: {
          files: [{
            attachment: {
              file_id: "voice-file-1",
              file_name: "voice.wav",
              content_type: "audio/wav",
            },
          }],
        },
      },
    } as CliqWebhookPayload);
    expect(parsed?.attachments).toEqual([{
      fileId: "voice-file-1",
      downloadUrl: undefined,
      fileName: "voice.wav",
      mimeType: "audio/wav",
      caption: undefined,
      bytes: undefined,
    }]);
  });

  it("parses message-nested and root download descriptors", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: {
        text: "voice",
        attachments: [{
          file: {
            downloadUrl: "https://cliq.zoho.eu/api/v2/attachments/download?signature=opaque",
            filename: "voice.wav",
            mimeType: "audio/wav",
          },
        }],
      },
      user: { id: "u1" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    expect(parsed?.attachments).toMatchObject([{
      downloadUrl: "https://cliq.zoho.eu/api/v2/attachments/download?signature=opaque",
      fileName: "voice.wav",
      mimeType: "audio/wav",
    }]);
  });

  it("synthesizes a <file: name> body for a caption-less name-only attachment (issue #84)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "",
      user: { id: "20000000001", name: "Alice" },
      chat: { id: "CT_dm-B2", type: "bot" },
      attachments: ["2020_03.png"],
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.attachments).toHaveLength(1);
    expect(parsed!.attachments[0].fileId).toBeUndefined();
    expect(parsed!.text).toBe("<file: 2020_03.png>");
  });

  it("synthesizes a <file> body for a name-only attachment with no file name", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
      attachments: [""],
    } as CliqWebhookPayload);
    // An empty string entry is skipped (no name); with no text either, the
    // payload is dropped (no body to dispatch).
    expect(parsed).toBeNull();
  });

  it("keeps existing object attachments with id working (no name-only prepend)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "see this",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
      attachments: [{ id: "att-1", name: "slide.png", type: "image/png" }],
    } as CliqWebhookPayload);
    expect(parsed!.text).toBe("see this");
    expect(parsed!.attachments[0].fileId).toBe("att-1");
  });

  describe("Synthetic message id for empty-id image/file messages (issue #88)", () => {
    it("derives a synthetic id (syn:...) when messageId is empty and attachments are present", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: "look at this",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
        attachments: ["photo.png"],
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.messageId).toMatch(/^syn:[0-9a-f]{16}$/);
    });

    it("derives a synthetic id for a caption-less file message (empty text + attachment)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: "",
        user: { id: "20000000001", name: "Alice" },
        chat: { id: "CT_dm-B2", type: "bot" },
        attachments: ["2020_03.png"],
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.messageId).toMatch(/^syn:[0-9a-f]{16}$/);
    });

    it("produces a deterministic id for the same payload", () => {
      const payload = {
        handler: "message",
        message: "look at this",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
        attachments: ["photo.png"],
      } as CliqWebhookPayload;
      const a = parseCliqWebhookPayload(payload);
      const b = parseCliqWebhookPayload(payload);
      expect(a!.messageId).toBe(b!.messageId);
    });

    it("produces different ids for different senders", () => {
      const a = parseCliqWebhookPayload({
        handler: "message",
        message: "hi",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
        attachments: ["photo.png"],
      } as CliqWebhookPayload);
      const b = parseCliqWebhookPayload({
        handler: "message",
        message: "hi",
        user: { id: "u2", name: "Bob" },
        chat: { id: "CT_dm" },
        attachments: ["photo.png"],
      } as CliqWebhookPayload);
      expect(a!.messageId).not.toBe(b!.messageId);
    });

    it("produces different ids for different attachment names", () => {
      const a = parseCliqWebhookPayload({
        handler: "message",
        message: "",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
        attachments: ["photo.png"],
      } as CliqWebhookPayload);
      const b = parseCliqWebhookPayload({
        handler: "message",
        message: "",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
        attachments: ["other.png"],
      } as CliqWebhookPayload);
      expect(a!.messageId).not.toBe(b!.messageId);
    });

    it("also synthesizes an id for text-only messages without a real messageId", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: "just text",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      // Text messages from the Deluge handler always have message.id set in
      // practice, but when it's missing we still derive a synthetic id so
      // dedupe + session init are robust.
      expect(parsed!.messageId).toMatch(/^syn:[0-9a-f]{16}$/);
    });

    it("produces different ids for different message text (same sender + chat, no real id/time)", () => {
      // Regression: a Cliq bot Message handler delivers `message` as a bare
      // string with no `message.id` and no `message.time`. Before including the
      // text in the synthetic id, every DM message from the same sender hashed
      // to one constant id → the 30-min dedupe TTL dropped every message after
      // the first (e.g. "hallo" worked, a following "/model" was skipped as a
      // duplicate) until a gateway restart cleared the cache.
      const a = parseCliqWebhookPayload({
        handler: "message",
        message: "/model",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      const b = parseCliqWebhookPayload({
        handler: "message",
        message: "hallo",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(a!.messageId).toMatch(/^syn:[0-9a-f]{16}$/);
      expect(b!.messageId).toMatch(/^syn:[0-9a-f]{16}$/);
      expect(a!.messageId).not.toBe(b!.messageId);
    });

    it("prefers a real messageId over the synthetic one", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: { text: "see this", id: "real-id-123" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
        attachments: [{ id: "att-1", name: "slide.png", type: "image/png" }],
      } as CliqWebhookPayload);
      expect(parsed).not.toBeNull();
      expect(parsed!.messageId).toBe("real-id-123");
    });

  it("uses a Deluge eventId as MessageSid when message.id is absent (issue #196)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "/new",
      eventId: "abc123def456",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.messageId).toBe("evt:abc123def456");
  });

  it("accepts a current versioned handler payload and retains its schema state (#228)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: CLIQ_HANDLER_SCHEMA_VERSION,
      message: "still plain text",
      eventId: "schema-current",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("still plain text");
    expect(parsed!.handlerSchema).toBe("current");
    expect(parsed!.handlerSchemaVersion).toBe(CLIQ_HANDLER_SCHEMA_VERSION);
  });

  it("keeps legacy ordinary text compatible while marking its schema as missing (#228)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "legacy ordinary text",
      eventId: "schema-legacy",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("legacy ordinary text");
    expect(parsed!.messageId).toBe("evt:schema-legacy");
    expect(parsed!.handlerSchema).toBe("missing");
  });

  it("keeps an unknown future marker compatible while making it observable (#228)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v999",
      message: "future handler text",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("future handler text");
    expect(parsed!.handlerSchema).toBe("unsupported");
    expect(parsed!.handlerSchemaVersion).toBe("v999");
  });

  it("uses a snake_case event_id as MessageSid (issue #204)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "/new",
      event_id: "snake-delivery",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    expect(parsed!.messageId).toBe("evt:snake-delivery");
  });

    it("keeps two identical commands independent when each has its own eventId (issue #196)", () => {
      const first = parseCliqWebhookPayload({
        handler: "message",
        message: "/new",
        eventId: "evt-1",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      const second = parseCliqWebhookPayload({
        handler: "message",
        message: "/new",
        eventId: "evt-2",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(first!.messageId).toBe("evt:evt-1");
      expect(second!.messageId).toBe("evt:evt-2");
      expect(first!.messageId).not.toBe(second!.messageId);
    });

    it("replays the same eventId as the same MessageSid (issue #196)", () => {
      const payload = {
        handler: "message",
        message: "/new",
        eventId: "same-delivery",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload;
      const a = parseCliqWebhookPayload(payload);
      const b = parseCliqWebhookPayload(payload);
      expect(a!.messageId).toBe("evt:same-delivery");
      expect(b!.messageId).toBe(a!.messageId);
    });

    it("prefers a real message.id over a Deluge eventId (issue #196)", () => {
      const parsed = parseCliqWebhookPayload({
        handler: "message",
        message: { text: "/new", id: "real-id-123" },
        eventId: "evt-ignored",
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm" },
      } as CliqWebhookPayload);
      expect(parsed!.messageId).toBe("real-id-123");
    });
  });

  it("parses replyTo from message.reply_to (string id)", () => {
    const parsed = parseCliqWebhookPayload(
      dmPayload({
        message: { text: "agreed", id: "m2", time: "" },
      }),
    );
    // No reply_to → undefined.
    expect(parsed?.replyTo).toBeUndefined();
    const withReply = parseCliqWebhookPayload(
      dmPayload({
        message: { text: "agreed", id: "m2", time: "" },
      }) as CliqWebhookPayload,
    );
    expect(withReply?.replyTo).toBeUndefined();
    // Now with reply_to string id.
    const r = parseCliqWebhookPayload(
      {
        handler: "message",
        message: { text: "agreed", id: "m2", reply_to: "m1" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm_chat-B1" },
      } as CliqWebhookPayload,
    )!;
    expect(r.replyTo).toEqual({ messageId: "m1" });
  });

  it("parses replyTo from a root-level parent object", () => {
    const parsed = parseCliqWebhookPayload(
      {
        handler: "message",
        message: { text: "yes", id: "m2" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm_chat-B1" },
        parent: {
          id: "m1",
          text: "the original",
          sender: { id: "u2", name: "Bob" },
        },
      } as CliqWebhookPayload,
    )!;
    expect(parsed.replyTo).toEqual({
      messageId: "m1",
      text: "the original",
      senderId: "u2",
      senderName: "Bob",
    });
  });
});

describe("resolveCliqMentionFacts", () => {
  it("always reports mentioned=true for DMs", () => {
    const parsed: ParsedCliqInbound = {
      text: "hi",
      messageId: "m",
      timestamp: "",
      senderId: "u",
      senderName: "U",
      chatId: "c",
      isGroup: false,
      isMention: false,
      mentionIds: [],
      attachments: [],
      handler: "message",
    };
    const facts = resolveCliqMentionFacts(parsed, account());
    expect(facts.wasMentioned).toBe(true);
    expect(facts.canDetectMention).toBe(true);
  });

  it("reports wasMentioned from parsed.isMention for groups", () => {
    const parsed: ParsedCliqInbound = {
      text: "hi",
      messageId: "m",
      timestamp: "",
      senderId: "u",
      senderName: "U",
      chatId: "c",
      isGroup: true,
      isMention: true,
      mentionIds: ["bot"],
      attachments: [],
      handler: "mention",
    };
    const facts = resolveCliqMentionFacts(parsed, account());
    expect(facts.wasMentioned).toBe(true);
    expect(facts.hasAnyMention).toBe(true);
  });
});

describe("resolveCliqMentionDecision", () => {
  it("allows DMs without mention requirement", () => {
    const parsed = parseCliqWebhookPayload(dmPayload())!;
    const decision = resolveCliqMentionDecision(parsed, account(), {
      requireMention: false,
    });
    expect(decision.shouldSkip).toBe(false);
    expect(decision.effectiveWasMentioned).toBe(true);
  });

  it("proceeds for group message with explicit mention", () => {
    const parsed = parseCliqWebhookPayload(groupPayload())!;
    const decision = resolveCliqMentionDecision(parsed, account(), {
      requireMention: true,
    });
    expect(decision.shouldSkip).toBe(false);
    expect(decision.effectiveWasMentioned).toBe(true);
  });

  it("skips group messages without mention when requireMention is true", () => {
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        handler: "message",
        mentions: undefined,
        message: "just chatting",
      }),
    )!;
    expect(parsed.isMention).toBe(false);
    const decision = resolveCliqMentionDecision(parsed, account(), {
      requireMention: true,
    });
    expect(decision.shouldSkip).toBe(true);
  });

  it("proceeds for group messages when requireMention is false", () => {
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        handler: "message",
        mentions: undefined,
        message: "just chatting",
      }),
    )!;
    const decision = resolveCliqMentionDecision(parsed, account(), {
      requireMention: false,
    });
    expect(decision.shouldSkip).toBe(false);
  });
});

/** Minimal request shape that readJsonBody needs (EventEmitter + headers). */
function makeBodyReq(
  raw: string,
  headers: Record<string, string | string[] | undefined> = {},
): Pick<IncomingMessage, "on" | "removeAllListeners" | "destroy"> & {
  headers: IncomingMessage["headers"];
} {
  const ee = new EventEmitter() as unknown as IncomingMessage & {
    headers: IncomingMessage["headers"];
  };
  ee.destroy = (() => {
    /* no-op */
  }) as IncomingMessage["destroy"];
  ee.headers = headers as IncomingMessage["headers"];
  queueMicrotask(() => {
    ee.emit("data", Buffer.from(raw, "utf8"));
    ee.emit("end");
  });
  return ee as Pick<IncomingMessage, "on" | "removeAllListeners" | "destroy"> & {
    headers: IncomingMessage["headers"];
  };
}

describe("readJsonBody (issue #10)", () => {
  it("parses a raw JSON body", async () => {
    const req = makeBodyReq(
      JSON.stringify({ handler: "message", message: "hi" }),
      { "content-type": "application/json" },
    );
    const result = await readJsonBody(req);
    expect(result.ok).toBe(true);
    expect((result as { value: unknown }).value).toEqual({
      handler: "message",
      message: "hi",
    });
  });

  it("rejects an empty body", async () => {
    const req = makeBodyReq("");
    const result = await readJsonBody(req);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toBe("empty payload");
  });

  it("rejects a payload larger than maxBytes", async () => {
    const req = makeBodyReq("x".repeat(100));
    const result = await readJsonBody(req, 50);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toBe("payload too large");
  });

  it("rejects non-JSON, non-form bodies with a helpful error", async () => {
    const req = makeBodyReq("plain text not json at all", {
      "content-type": "text/plain",
    });
    const result = await readJsonBody(req);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/not valid JSON/);
  });

  it("normalizes a Deluge form-urlencoded body (parameters:) with form content-type", async () => {
    // Simulates `parameters: payload.toString()` in Deluge — each Map entry
    // becomes a form field. Nested values are URL-encoded JSON.
    const raw = new URLSearchParams({
      handler: "message",
      message: JSON.stringify({ text: "hi from deluge", id: "m1" }),
      user: JSON.stringify({ id: "u1", name: "Alice" }),
    }).toString();
    const req = makeBodyReq(raw, {
      "content-type": "application/x-www-form-urlencoded",
    });
    const result = await readJsonBody(req);
    expect(result.ok).toBe(true);
    const value = (result as { value: unknown }).value as Record<string, unknown>;
    expect(value.handler).toBe("message");
    expect(value.message).toEqual({ text: "hi from deluge", id: "m1" });
    expect(value.user).toEqual({ id: "u1", name: "Alice" });
    // The normalized value must round-trip through parseCliqWebhookPayload.
    expect(parseCliqWebhookPayload(value as CliqWebhookPayload)).not.toBeNull();
  });

  it("normalizes a Deluge form-urlencoded body without explicit content-type (looks like form)", async () => {
    // Some gateways strip/lose the content-type header; the body still
    // looks form-encoded (key=value&key=value), so the fallback kicks in.
    const raw = new URLSearchParams({
      handler: "mention",
      message: "plain string message",
    }).toString();
    const req = makeBodyReq(raw);
    const result = await readJsonBody(req);
    expect(result.ok).toBe(true);
    const value = (result as { value: unknown }).value as Record<string, unknown>;
    expect(value.handler).toBe("mention");
    expect(value.message).toBe("plain string message");
  });

  it("does not misinterpret a raw JSON object as form-urlencoded", async () => {
    const raw = JSON.stringify({ handler: "message" });
    const req = makeBodyReq(raw);
    const result = await readJsonBody(req);
    expect(result.ok).toBe(true);
    expect((result as { value: unknown }).value).toEqual({ handler: "message" });
  });
});

describe("normalizeFormUrlencodedBody (issue #10)", () => {
  it("is exported and normalizes a form-urlencoded string", async () => {
    const { normalizeFormUrlencodedBody } = await import("./inbound.js");
    const raw = new URLSearchParams({
      handler: "message",
      message: JSON.stringify({ text: "hi" }),
    }).toString();
    const out = normalizeFormUrlencodedBody(raw, {
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(out).toEqual({
      handler: "message",
      message: { text: "hi" },
    });
  });

  it("returns undefined for a raw JSON body", async () => {
    const { normalizeFormUrlencodedBody } = await import("./inbound.js");
    expect(
      normalizeFormUrlencodedBody('{"handler":"message"}', {
        "content-type": "application/json",
      }),
    ).toBeUndefined();
  });

  it("returns undefined for a body with no key=value pairs", async () => {
    const { normalizeFormUrlencodedBody } = await import("./inbound.js");
    expect(
      normalizeFormUrlencodedBody("plain text not json", {
        "content-type": "text/plain",
      }),
    ).toBeUndefined();
  });
});

describe("dispatchCliqInbound context fields", () => {
  function mockRuntime(capture: { ctxPayload?: Record<string, unknown> }): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => {
            capture.ctxPayload = fields;
            return fields;
          },
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async () => undefined,
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  it("sets From to cliq:group:<uniqueName> and fills GroupChannel for group messages", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(groupPayload());
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.ctxPayload?.From).toBe("cliq:group:dev-team");
    expect(capture.ctxPayload?.GroupChannel).toBe("dev-team");
    expect(capture.ctxPayload?.GroupSubject).toBe("dev-team");
    expect(capture.ctxPayload?.ChatType).toBe("channel");
    expect(capture.ctxPayload?.To).toBe("cliq:channel:dev-team");
  });

  it("sets From to cliq:<senderId> for DMs and leaves GroupChannel unset", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload());
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.ctxPayload?.From).toBe("cliq:u1");
    expect(capture.ctxPayload?.GroupChannel).toBeUndefined();
    expect(capture.ctxPayload?.GroupSubject).toBeUndefined();
    expect(capture.ctxPayload?.ChatType).toBe("direct");
  });

  it("remembers the inbound DM chat id for native typing", async () => {
    resetCliqTypingState();
    const parsed = parseCliqWebhookPayload(dmPayload());
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime({}),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(lookupCliqChatId(null, "cliq:user:u1")).toBe("CT_dm_chat-B1");
    expect(lookupCliqChatId(null, "u1")).toBe("CT_dm_chat-B1");
  });

  it("falls back to chatId in From when channel unique name is absent", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        chat: { id: "CT_channel_chat", type: "channel", chat_type: "channel", title: "#ops" },
      }),
    );
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.ctxPayload?.From).toBe("cliq:group:CT_channel_chat");
  });

  it("surfaces FormValues / FormName on the context for a form submission (Phase 3)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "form",
      form: { name: "approval_request" },
      values: {
        approver: "alice@corp.com",
        priority: "high",
      },
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.ctxPayload?.FormName).toBe("approval_request");
    expect(capture.ctxPayload?.FormValues).toEqual({
      approver: "alice@corp.com",
      priority: "high",
    });
    // The synthesized body is what the agent envelope receives.
    expect(String(capture.ctxPayload?.Body)).toContain("Form: approval_request");
    expect(String(capture.ctxPayload?.Body)).toContain("approver: alice@corp.com");
  });

  it("omits FormValues / FormName for an ordinary message", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload());
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.ctxPayload?.FormValues).toBeUndefined();
    expect(capture.ctxPayload?.FormName).toBeUndefined();
  });

  it("surfaces FormValues on the context for an agent-rendered form button-click (Phase 3, sub-part c)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: { text: "__cliq_form__ priority=high", id: "m-form-1" },
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    // Structured params surfaced for a tool call.
    expect(capture.ctxPayload?.FormValues).toEqual({ priority: "high" });
    // No form name on the agent-rendered button-click path.
    expect(capture.ctxPayload?.FormName).toBeUndefined();
    // The agent envelope body is the clean `<field>: <value>` rendering
    // (sentinel stripped), so the agent also sees a readable answer.
    expect(String(capture.ctxPayload?.Body)).toContain("priority: high");
    expect(String(capture.ctxPayload?.Body)).not.toContain("__cliq_form__");
  });

  it("passes ChannelContext sender and chat ids for a DM turn (issue #347)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload());
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.ctxPayload?.ChannelContext).toEqual({
      sender: { id: "u1" },
      chat: { id: "CT_dm_chat-B1" },
    });
  });

  it("passes ChannelContext sender and chat ids for a group mention turn (issue #347)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(groupPayload());
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.ctxPayload?.ChannelContext).toEqual({
      sender: { id: "u2" },
      chat: { id: "CT_channel_chat" },
    });
  });

  it("omits ChannelContext.chat when the payload carries no chat id (issue #347)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        chat: { type: "channel", chat_type: "channel", channel_unique_name: "dev-team" },
      }),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.chatId).toBe("");
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.ctxPayload?.ChannelContext).toEqual({ sender: { id: "u2" } });
  });

  it("keeps ChannelContext to ids only — no name, email, or org leak (issue #347)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      dmPayload({
        user: {
          id: "u1",
          name: "Alice",
          email: "alice@corp.com",
          email_id: "alice@corp.com",
          organization_id: "org-1",
        },
      }),
    );
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
    });
    const ctx = capture.ctxPayload?.ChannelContext as Record<string, unknown>;
    expect(Object.keys(ctx).sort()).toEqual(["chat", "sender"]);
    expect(Object.keys(ctx.sender as object)).toEqual(["id"]);
    expect(Object.keys(ctx.chat as object)).toEqual(["id"]);
  });
});

describe("dispatchCliqInbound — ChannelContext through the real SDK finalizer (issue #347)", () => {
  function mockRuntimeFinalizerPassThrough(capture: {
    ctxPayload?: Record<string, unknown>;
    dispatchedCtx?: Record<string, unknown>;
  }): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => {
            const finalized = finalizeSdkInboundContext(fields as never);
            capture.ctxPayload = finalized as unknown as Record<string, unknown>;
            return finalized;
          },
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async ({ adapter }) => {
            const turn = adapter.resolveTurn(undefined, undefined, undefined) as {
              ctxPayload: Record<string, unknown>;
            };
            capture.dispatchedCtx = turn.ctxPayload;
            return undefined;
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  it("survives finalizeSdkInboundContext with sender and chat ids intact", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; dispatchedCtx?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload());
    expect(parsed).not.toBeNull();
    const runtime = mockRuntimeFinalizerPassThrough(capture);
    await dispatchCliqInbound({
      runtime,
      cfg: {} as never,
      account: account(),
      parsed: parsed!,
    });
    expect(capture.dispatchedCtx?.ChannelContext).toEqual({
      sender: { id: "u1" },
      chat: { id: "CT_dm_chat-B1" },
    });
  });
});

describe("dispatchCliqInbound — stop / abort intent (issue #51)", () => {
  function mockRuntime(capture: {
    ctxPayload?: Record<string, unknown>;
    dispatchInput?: unknown;
  }): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => {
            capture.ctxPayload = fields;
            return fields;
          },
          dispatchReplyWithBufferedBlockDispatcher: async (params) => {
            capture.dispatchInput = params;
            return undefined;
          },
        },
        inbound: {
          run: async () => undefined,
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function makeClient() {
    return {
      sendMessage: vi.fn(async () => ({ messageId: "out-1" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async () => ({ messageId: "out-1" })),
      editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => ({
        messageId: o.messageId,
        chatId: o.chatId,
      })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages: vi.fn(async () => []),
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => {
        throw new Error("not mocked");
      }),
    };
  }

  it("marks a DM `stop` turn as an authorized text command so the SDK aborts the run", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; dispatchInput?: unknown } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "stop" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("text");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("marks a DM `/stop` turn as an authorized text command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "/stop" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("text");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("marks a group `@bot stop` mention turn as an authorized text command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({ message: "@bot stop" }),
    )!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("text");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("does NOT mark a normal conversational DM as a command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "hello bot" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBeUndefined();
    expect(capture.ctxPayload?.CommandAuthorized).toBeUndefined();
  });

  it("does not post a thinking placeholder for an abort intent", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeClient();
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "stop" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt", thinking: { mode: "placeholder", text: "💭 …" } }),
      parsed,
      client,
    });
    // A stop intent must not post a "thinking" placeholder — the SDK's abort
    // path posts the "Stopped." reply directly via the deliver callback.
    expect(client.sendMessage).not.toHaveBeenCalled();
  });
});

describe("dispatchCliqInbound — native slash command authorization (issue #91)", () => {
  function mockRuntime(capture: {
    ctxPayload?: Record<string, unknown>;
  }): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => {
            capture.ctxPayload = fields;
            return fields;
          },
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async () => undefined,
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function makeClient() {
    return {
      sendMessage: vi.fn(async () => ({ messageId: "out-1" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async () => ({ messageId: "out-1" })),
      editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => ({
        messageId: o.messageId,
        chatId: o.chatId,
      })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages: vi.fn(async () => []),
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => {
        throw new Error("not mocked");
      }),
    };
  }

  it("marks a DM `/model` turn as an authorized native command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "/model" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("native");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("marks a DM `/models` turn as an authorized native command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "/models" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("native");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("marks a DM `/models openai` turn with arguments as an authorized native command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "/models openai" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("native");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("marks a DM `/commands` turn as an authorized native command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "/commands" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("native");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("marks a group `/model` mention as an authorized native command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({ message: "@bot /model" }),
    )!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("native");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("does NOT authorize an unmentioned always-on group /model as a native command (#285)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        handler: "participation",
        mentions: undefined,
        message: "/model sonnet",
      }),
    )!;
    expect(parsed.isMention).toBe(false);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBeUndefined();
    expect(capture.ctxPayload?.CommandAuthorized).toBeUndefined();
    expect(capture.ctxPayload?.GroupSystemPrompt).toBe(CLIQ_UNMENTIONED_GROUP_PROMPT);
  });

  it("authorizes an unmentioned always-on group /new from an explicit allowFrom id by default (#406)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    try {
      const parsed = parseCliqWebhookPayload(
        groupPayload({ handler: "participation", mentions: undefined, message: "/new" }),
      )!;
      expect(parsed.isMention).toBe(false);
      await dispatchCliqInbound({
        runtime: mockRuntime(capture),
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b", allowFrom: ["u2"] } } } as never,
        account: resolveCliqConfig({
          channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b", allowFrom: ["u2"] } },
        } as never),
        parsed,
        client: makeClient(),
      });
      expect(capture.ctxPayload?.CommandSource).toBe("native");
      expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
      expect(capture.ctxPayload?.GroupSystemPrompt).toBe(CLIQ_UNMENTIONED_GROUP_PROMPT);
      expect(infos.some((m) => m.includes("reason=commands.unmentioned=off"))).toBe(false);
    } finally {
      setCliqDefaultLogger(null);
    }
  });

  it("logs one redacted info line when an allowlisted human's unmentioned slash command is blocked by commands.unmentioned=off (#406)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    try {
      const parsed = parseCliqWebhookPayload(
        groupPayload({ handler: "participation", mentions: undefined, message: "/new secret-arg" }),
      )!;
      await dispatchCliqInbound({
        runtime: mockRuntime(capture),
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({ commands: { unmentioned: "off" }, allowFrom: ["u2"] }),
        parsed,
        client: makeClient(),
      });
      expect(capture.ctxPayload?.CommandSource).toBeUndefined();
      expect(capture.ctxPayload?.CommandAuthorized).toBeUndefined();
      const hintLines = infos.filter((m) => m.includes("reason=commands.unmentioned=off"));
      expect(hintLines).toHaveLength(1);
      expect(hintLines[0]).toContain("commands.unmentioned");
      expect(hintLines[0]).not.toContain("u2");
      expect(hintLines[0]).not.toContain("secret-arg");
      expect(hintLines[0]).not.toContain("dev-team");
    } finally {
      setCliqDefaultLogger(null);
    }
  });

  it("keeps wildcard allowFrom unmentioned commands off by default and logs the hint for humans, never for bots or unlisted senders (#406)", async () => {
    const infos: string[] = [];
    setCliqDefaultLogger({ info: (m) => { infos.push(m); } });
    try {
      const cfg = { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b", allowFrom: ["*"] } } } as never;
      const acct = resolveCliqConfig(cfg);
      expect(acct.commands?.unmentioned).toBe("off");

      // Wildcard human sender: unauthorized, logged once.
      const humanCapture: { ctxPayload?: Record<string, unknown> } = {};
      await dispatchCliqInbound({
        runtime: mockRuntime(humanCapture),
        cfg,
        account: acct,
        parsed: parseCliqWebhookPayload(
          groupPayload({ handler: "participation", mentions: undefined, message: "/new" }),
        )!,
        client: makeClient(),
      });
      expect(humanCapture.ctxPayload?.CommandSource).toBeUndefined();
      expect(humanCapture.ctxPayload?.CommandAuthorized).toBeUndefined();
      expect(infos.filter((m) => m.includes("reason=commands.unmentioned=off"))).toHaveLength(1);

      // Bot sender under wildcard allowFrom: unauthorized, no hint log.
      infos.length = 0;
      const botCapture: { ctxPayload?: Record<string, unknown> } = {};
      await dispatchCliqInbound({
        runtime: mockRuntime(botCapture),
        cfg,
        account: resolveCliqConfig({
          channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b", allowFrom: ["*"], selfSenderIds: ["b-paula"] } },
        } as never),
        parsed: parseCliqWebhookPayload(
          groupPayload({
            handler: "participation",
            mentions: undefined,
            message: "/new",
            user: { id: "b-paula", name: "Paula" },
          }),
        )!,
        client: makeClient(),
      });
      expect(botCapture.ctxPayload?.CommandSource).toBeUndefined();
      expect(botCapture.ctxPayload?.CommandAuthorized).toBeUndefined();
      expect(infos.filter((m) => m.includes("reason=commands.unmentioned=off"))).toHaveLength(0);

      // Unlisted sender under explicit allowFrom default: unauthorized, no hint log.
      infos.length = 0;
      const unlistedCapture: { ctxPayload?: Record<string, unknown> } = {};
      await dispatchCliqInbound({
        runtime: mockRuntime(unlistedCapture),
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b", allowFrom: ["someone-else"] } } } as never,
        account: resolveCliqConfig({
          channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b", allowFrom: ["someone-else"] } },
        } as never),
        parsed: parseCliqWebhookPayload(
          groupPayload({ handler: "participation", mentions: undefined, message: "/new" }),
        )!,
        client: makeClient(),
      });
      expect(unlistedCapture.ctxPayload?.CommandSource).toBeUndefined();
      expect(unlistedCapture.ctxPayload?.CommandAuthorized).toBeUndefined();
      expect(infos.filter((m) => m.includes("reason=commands.unmentioned=off"))).toHaveLength(0);
    } finally {
      setCliqDefaultLogger(null);
    }
  });

  it("authorizes an unmentioned always-on group /new from an allowFrom sender when commands.unmentioned is allowlist (#316)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({ handler: "participation", mentions: undefined, message: "/new" }),
    )!;
    expect(parsed.isMention).toBe(false);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ commands: { unmentioned: "allowlist" }, allowFrom: ["u2"] }),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("native");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
    expect(capture.ctxPayload?.GroupSystemPrompt).toBe(CLIQ_UNMENTIONED_GROUP_PROMPT);
  });

  it("authorizes an unmentioned group command via a per-channel commandUnmentioned override (#316)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({ handler: "participation", mentions: undefined, message: "/new" }),
    )!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        groups: { "dev-team": { commandUnmentioned: "allowlist" } },
        allowFrom: ["u2"],
      }),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBe("native");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("authorizes an unmentioned group command for a sender in the CLI pairing store (#316)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const readAllowFromStore = vi.fn(async () => ["u2"]);
    const base = mockRuntime(capture);
    const runtime: CliqRuntime = {
      channel: {
        ...base.channel,
        pairing: { ...base.channel.pairing, readAllowFromStore },
      },
    };
    const parsed = parseCliqWebhookPayload(
      groupPayload({ handler: "participation", mentions: undefined, message: "/new" }),
    )!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ commands: { unmentioned: "allowlist" } }),
      parsed,
      client: makeClient(),
    });
    expect(readAllowFromStore).toHaveBeenCalledTimes(1);
    expect(capture.ctxPayload?.CommandSource).toBe("native");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("fails closed and reports when the CLI pairing store read throws (#316)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const onError = vi.fn();
    const base = mockRuntime(capture);
    const runtime: CliqRuntime = {
      channel: {
        ...base.channel,
        pairing: {
          ...base.channel.pairing,
          readAllowFromStore: async () => {
            throw new Error("store unavailable");
          },
        },
      },
    };
    const parsed = parseCliqWebhookPayload(
      groupPayload({ handler: "participation", mentions: undefined, message: "/new" }),
    )!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ commands: { unmentioned: "allowlist" } }),
      parsed,
      client: makeClient(),
      onError,
    });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), {
      kind: "commands-unmentioned-allowfrom",
    });
    expect(capture.ctxPayload?.CommandSource).toBeUndefined();
    expect(capture.ctxPayload?.CommandAuthorized).toBeUndefined();
  });

  it("does not read the pairing store for default-off or non-command turns (#316)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const readAllowFromStore = vi.fn(async () => ["u2"]);
    const base = mockRuntime(capture);
    const runtime: CliqRuntime = {
      channel: {
        ...base.channel,
        pairing: { ...base.channel.pairing, readAllowFromStore },
      },
    };
    const slash = parseCliqWebhookPayload(
      groupPayload({ handler: "participation", mentions: undefined, message: "/new" }),
    )!;
    const chatter = parseCliqWebhookPayload(
      groupPayload({ handler: "participation", mentions: undefined, message: "hello team" }),
    )!;
    const cfg = { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never;
    await dispatchCliqInbound({ runtime, cfg, account: account(), parsed: slash, client: makeClient() });
    await dispatchCliqInbound({
      runtime,
      cfg,
      account: account({ commands: { unmentioned: "allowlist" } }),
      parsed: chatter,
      client: makeClient(),
    });
    expect(readAllowFromStore).not.toHaveBeenCalled();
  });

  it("does NOT authorize an unmentioned group /model from an unlisted sender in allowlist mode (#316)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({ handler: "participation", mentions: undefined, message: "/model sonnet" }),
    )!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ commands: { unmentioned: "allowlist" }, allowFrom: ["someone-else"] }),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBeUndefined();
    expect(capture.ctxPayload?.CommandAuthorized).toBeUndefined();
  });

  it("never authorizes an unmentioned command from a bot sender, even on the allowlist (#316)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        handler: "participation",
        mentions: undefined,
        message: "/model sonnet",
        user: { id: "b-paula", name: "Paula" },
      }),
    )!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        commands: { unmentioned: "allowlist" },
        allowFrom: ["*"],
        selfSenderIds: ["b-paula"],
      }),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBeUndefined();
    expect(capture.ctxPayload?.CommandAuthorized).toBeUndefined();
  });

  it("does NOT mark a normal conversational DM as a native command", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "hello bot" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    expect(capture.ctxPayload?.CommandSource).toBeUndefined();
    expect(capture.ctxPayload?.CommandAuthorized).toBeUndefined();
  });

  it("prefers abort intent (CommandSource: text) over native for /stop", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "/stop" }))!;
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client: makeClient(),
    });
    // Abort intent sets CommandSource: "text", not "native" — the native
    // slash-command fields must NOT override the abort fields.
    expect(capture.ctxPayload?.CommandSource).toBe("text");
    expect(capture.ctxPayload?.CommandAuthorized).toBe(true);
  });
});

describe("dispatchCliqInbound — inbound quote / reply context (issue #49)", () => {
  function mockRuntime(capture: {
    ctxPayload?: Record<string, unknown>;
    body?: string;
  }): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => {
            const b = String(p.body ?? "");
            capture.body = b;
            return b;
          },
          finalizeInboundContext: (fields: Record<string, unknown>) => {
            capture.ctxPayload = fields;
            return fields;
          },
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async () => undefined,
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function makeClient(
    messages: {
      messageId: string;
      chatId: string;
      text?: string;
      senderId?: string;
      timestamp?: string;
      repliedTo?: unknown;
    }[] = [],
  ) {
    return {
      sendMessage: vi.fn(async (_o: { to: string; text: string; isDm?: boolean }) => ({
        messageId: "out-1",
      })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async () => ({ messageId: "out-1" })),
      editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => ({
        messageId: o.messageId,
        chatId: o.chatId,
      })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages: vi.fn(async () => messages),
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => {
        throw new Error("not mocked");
      }),
    };
  }

  function runtimeWithSdkFinalizer(capture: {
    ctxPayload?: Record<string, unknown>;
    body?: string;
    dispatchedCtx?: Record<string, unknown>;
  }): CliqRuntime {
    const runtime = mockRuntime(capture);
    runtime.channel.reply.finalizeInboundContext = (fields) => {
      const finalized = finalizeSdkInboundContext(fields as never);
      capture.ctxPayload = finalized as unknown as Record<string, unknown>;
      return finalized;
    };
    runtime.channel.inbound.run = async ({ adapter }) => {
      const turn = adapter.resolveTurn(undefined, undefined, undefined) as {
        ctxPayload: Record<string, unknown>;
      };
      capture.dispatchedCtx = turn.ctxPayload;
      return undefined;
    };
    return runtime;
  }

  it("passes a history-recovered quote through the real SDK finalizer to the agent, not the command body", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string; dispatchedCtx?: Record<string, unknown> } = {};
    const liveText = "What do you think?";
    const parsed = parseCliqWebhookPayload({
      handler: "message", eventId: "evt-test", message: liveText,
      user: { id: "u1", name: "Alice" }, chat: { id: "CT_dm_chat-B1" },
    })!;
    const history = [{
      messageId: "m-live", chatId: "CT_dm_chat-B1", text: liveText,
      senderId: "u1", timestamp: parsed.timestamp,
      repliedTo: { id: "m-parent", content: "Parent only in history", sender: { id: "bot", name: "Bot" } },
    }];
    const client = makeClient(history);
    await dispatchCliqInbound({
      runtime: runtimeWithSdkFinalizer(capture), cfg: {} as never,
      account: account({ refreshToken: "rt", replyContextRecovery: { enabled: true } }),
      parsed, client,
    });
    expect(client.listChatMessages).toHaveBeenCalledWith("CT_dm_chat-B1", { limit: 50 });
    expect(capture.dispatchedCtx).toBe(capture.ctxPayload);
    expect(capture.dispatchedCtx?.BodyForAgent).toContain("> Parent only in history");
    expect(capture.dispatchedCtx?.agentText).toContain("> Parent only in history");
    expect(capture.dispatchedCtx?.CommandBody).toBe(liveText);
    expect(capture.dispatchedCtx?.RawBody).toBe(liveText);
  });

  it("preserves a history parent when the handler supplies only the matching parent id", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; dispatchedCtx?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "message", message: { id: "live-1", text: "Explain", reply_to: "parent-1" },
      user: { id: "u1" }, chat: { id: "CT_dm_chat-B1" },
    })!;
    const client = makeClient([{
      messageId: "live-1", chatId: "CT_dm_chat-B1", text: "Explain", senderId: "u1",
      repliedTo: { id: "parent-1", content: "History parent", sender: { id: "b1", name: "Bot" } },
    }]);
    await dispatchCliqInbound({
      runtime: runtimeWithSdkFinalizer(capture), cfg: {} as never,
      account: account({ refreshToken: "rt", replyContextRecovery: { enabled: true } }), parsed, client,
    });
    expect(capture.dispatchedCtx?.agentText).toContain("> History parent");
    expect(capture.dispatchedCtx?.ReplyToMessageId).toBe("parent-1");
    expect(capture.dispatchedCtx?.ReplyToSenderName).toBe("Bot");
    expect(client.listChatMessages).toHaveBeenCalledTimes(1);
  });

  it("does not attach a recovered parent with an incompatible handler parent id", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; dispatchedCtx?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "message", message: { id: "live-1", text: "Explain", reply_to: "parent-1" },
      user: { id: "u1" }, chat: { id: "CT_dm_chat-B1" },
    })!;
    const client = makeClient([{
      messageId: "live-1", chatId: "CT_dm_chat-B1", text: "Explain", senderId: "u1",
      repliedTo: { id: "other-parent", content: "Wrong parent", sender: { id: "b1", name: "Bot" } },
    }]);
    await dispatchCliqInbound({
      runtime: runtimeWithSdkFinalizer(capture), cfg: {} as never,
      account: account({ refreshToken: "rt", replyContextRecovery: { enabled: true } }), parsed, client,
    });
    expect(capture.dispatchedCtx?.agentText).not.toContain("Wrong parent");
    expect(capture.dispatchedCtx?.ReplyToMessageId).toBe("parent-1");
    expect(capture.dispatchedCtx?.ReplyToText).toBeUndefined();
  });

  it("matches normalized mentions and whitespace in history through the real dispatch", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; dispatchedCtx?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "message", eventId: "test-normalized", message: "@Bot first\n  second",
      user: { id: "u1" }, chat: { id: "CT_dm_chat-B1" },
    })!;
    const client = makeClient([{
      messageId: "live-1", chatId: "CT_dm_chat-B1", text: "@Bot first   second",
      senderId: "u1", timestamp: parsed.timestamp,
      repliedTo: { id: "parent-1", content: "History parent", sender: { name: "Bot" } },
    }]);
    await dispatchCliqInbound({
      runtime: runtimeWithSdkFinalizer(capture), cfg: {} as never,
      account: account({ refreshToken: "rt", replyContextRecovery: { enabled: true } }), parsed, client,
    });
    expect(capture.dispatchedCtx?.agentText).toContain("> History parent");
    expect(capture.dispatchedCtx?.CommandBody).toBe("first second");
  });

  it("passes an explicit textless quote and clarification to the agent without making them a command", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string; dispatchedCtx?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "mention", message: { text: "", id: "m2", reply_to: "m1" },
      user: { id: "u1" }, chat: { id: "CT_channel", type: "channel" },
      parent: { id: "m1", text: "quoted original", sender: { id: "u2", name: "Alice" } },
    })!;
    await dispatchCliqInbound({
      runtime: runtimeWithSdkFinalizer(capture), cfg: {} as never, account: account(), parsed, client: makeClient(),
    });
    expect(capture.dispatchedCtx?.BodyForAgent).toContain("> quoted original");
    expect(capture.dispatchedCtx?.BodyForAgent).toContain("without additional text");
    expect(capture.dispatchedCtx?.CommandBody).toBe("");
  });

  it("passes forwarded attribution to the agent while leaving the user's command unchanged", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string; dispatchedCtx?: Record<string, unknown> } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "message", message: "Please review", user: { id: "u1" }, chat: { id: "CT_dm_chat-B1" },
      forwarded_message: { text: "Forwarded content", sender: { id: "u2", name: "Alice" } },
    })!;
    await dispatchCliqInbound({
      runtime: runtimeWithSdkFinalizer(capture), cfg: {} as never, account: account(), parsed, client: makeClient(),
    });
    expect(capture.dispatchedCtx?.BodyForAgent).toContain("⤷ Forwarded message from Alice:");
    expect(capture.dispatchedCtx?.BodyForAgent).toContain("> Forwarded content");
    expect(capture.dispatchedCtx?.CommandBody).toBe("Please review");
  });

  it.each(["", "@Bot", "{@b-123}"])(
    "requests clarification rather than inventing missing context for %j",
    async (message) => {
      const capture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
      const parsed = parseCliqWebhookPayload({
        handler: "mention", eventId: "event-334", message,
        user: { id: "u1" }, chat: { id: "CT_channel", type: "channel" },
      })!;
      const client = makeClient();
      await dispatchCliqInbound({
        runtime: mockRuntime(capture), cfg: {} as never,
        account: account({ ownSenderIds: ["b-123"] }), parsed, client,
      });
      expect(capture.body).toContain("no readable message text");
      expect(capture.body).toContain("do not guess");
      expect(capture.ctxPayload?.ReplyToText).toBeUndefined();
    },
  );

  it("preserves a textless reply's explicit quote", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "mention", message: { text: "", id: "m2", reply_to: "m1" },
      user: { id: "u1" }, chat: { id: "CT_channel", type: "channel" },
      parent: { id: "m1", text: "original", sender: { id: "u2", name: "Alice" } },
    })!;
    await dispatchCliqInbound({ runtime: mockRuntime(capture), cfg: {} as never,
      account: account(), parsed, client: makeClient() });
    expect(capture.body).toContain("> original");
    expect(capture.body).toContain("without additional text");
    expect(capture.ctxPayload?.ReplyToText).toBe("original");
  });

  it("does not guess a quote from history for empty input, even with recovery enabled", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
    const parsed = parseCliqWebhookPayload({
      handler: "mention", eventId: "event-334", message: "",
      user: { id: "u1" }, chat: { id: "CT_channel", type: "channel" },
    })!;
    const client = makeClient([{ messageId: "old-unrelated", chatId: "CT_channel", text: "old" }]);
    await dispatchCliqInbound({ runtime: mockRuntime(capture), cfg: {} as never,
      account: account({ refreshToken: "test", replyContextRecovery: { enabled: true } }), parsed, client });
    expect(capture.body).toContain("do not guess");
    expect(capture.ctxPayload?.ReplyToText).toBeUndefined();
    expect(client.listChatMessages).not.toHaveBeenCalled();
  });

  it("carries the parent message id + text + sender into the inbound context", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
    const parsed = parseCliqWebhookPayload(
      {
        handler: "message",
        message: { text: "agreed", id: "m2", reply_to: "m1" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm_chat-B1" },
        parent: {
          id: "m1",
          text: "Let's ship it",
          sender: { id: "u-bot", name: "Bot" },
        },
      } as CliqWebhookPayload,
    )!;
    const client = makeClient();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed,
      client,
    });
    // No fetch is attempted (no refresh token) but the parsed parent is used.
    expect(client.listChatMessages).not.toHaveBeenCalled();
    expect(capture.ctxPayload?.ReplyToMessageId).toBe("m1");
    expect(capture.ctxPayload?.ReplyToText).toBe("Let's ship it");
    expect(capture.ctxPayload?.ReplyToSenderId).toBe("u-bot");
    expect(capture.ctxPayload?.ReplyToSenderName).toBe("Bot");
    expect(capture.ctxPayload?.ReplyToId).toBe("m1");
    // The agent envelope body prepends the quote block.
    expect(capture.body).toContain("↩ Replying to Bot:");
    expect(capture.body).toContain("> Let's ship it");
    expect(capture.body).toContain("agreed");
  });

  it("fetches the parent text via listChatMessages when only an id is present and a refresh token is configured", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
    const parsed = parseCliqWebhookPayload(
      {
        handler: "message",
        message: { text: "agreed", id: "m2", reply_to: "m1" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm_chat-B1" },
      } as CliqWebhookPayload,
    )!;
    const client = makeClient([
      { messageId: "m1", chatId: "CT_dm_chat-B1", text: "the fetched parent text" },
    ]);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt" }),
      parsed,
      client,
    });
    expect(client.listChatMessages).toHaveBeenCalledWith("CT_dm_chat-B1", { limit: 50 });
    expect(capture.ctxPayload?.ReplyToText).toBe("the fetched parent text");
    expect(capture.body).toContain("> the fetched parent text");
  });

  it("degrades gracefully when the fetch returns no match", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
    const parsed = parseCliqWebhookPayload(
      {
        handler: "message",
        message: { text: "agreed", id: "m2", reply_to: "m-missing" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm_chat-B1" },
      } as CliqWebhookPayload,
    )!;
    const client = makeClient([{ messageId: "m-other", chatId: "CT_dm_chat-B1", text: "x" }]);
    const onError = vi.fn();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt" }),
      parsed,
      client,
      onError,
    });
    // No text resolved → the body has no quote block, just the user message.
    expect(capture.body).toBe("agreed");
    expect(capture.ctxPayload?.ReplyToMessageId).toBe("m-missing");
    expect(capture.ctxPayload?.ReplyToText).toBeUndefined();
  });

  it("swallows a fetch failure and still dispatches", async () => {
    const capture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
    const parsed = parseCliqWebhookPayload(
      {
        handler: "message",
        message: { text: "agreed", id: "m2", reply_to: "m1" },
        user: { id: "u1", name: "Alice" },
        chat: { id: "CT_dm_chat-B1" },
      } as CliqWebhookPayload,
    )!;
    const client = {
      sendMessage: vi.fn(async () => ({ messageId: "out-1" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async () => ({ messageId: "out-1" })),
      editMessage: vi.fn(async () => ({ messageId: "x", chatId: "y" })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages: vi.fn(async () => {
        throw new Error("api down");
      }),
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => {
        throw new Error("not mocked");
      }),
    };
    const onError = vi.fn();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt" }),
      parsed,
      client,
      onError,
    });
    expect(capture.body).toBe("agreed");
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("cause unknown") }),
      { kind: "reply-to-fetch" },
    );
  });

  it("recovery succeeds for the token-owner DM and degrades safely for foreign DM 400s under the refresh_token grant (issue #339)", async () => {
    const recoveryHistory = [
      { messageId: "owner-live", chatId: "CT_owner_dm", text: "owner reply", senderId: "u-owner", repliedTo: { id: "m-parent", content: "parent body" } },
    ];
    const capture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
    const ownerParsed = parseCliqWebhookPayload(
      {
        handler: "message",
        message: { text: "owner reply", id: "owner-live" },
        user: { id: "u-owner", name: "Owner" },
        chat: { id: "CT_owner_dm" },
      } as CliqWebhookPayload,
    )!;
    const ownerClient = makeClient(recoveryHistory);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt", replyContextRecovery: { enabled: true } }),
      parsed: ownerParsed,
      client: ownerClient,
    });
    expect(capture.ctxPayload?.ReplyToText).toBe("parent body");
    expect(capture.body).toContain("parent body");
    for (const chatId of ["CT_foreign_a", "CT_foreign_b"]) {
      const foreignCapture: { ctxPayload?: Record<string, unknown>; body?: string } = {};
      const foreignParsed = parseCliqWebhookPayload(
        {
          handler: "message",
          message: { text: "foreign reply", id: "foreign-live" },
          user: { id: "u-foreign", name: "Foreign" },
          chat: { id: chatId },
        } as CliqWebhookPayload,
      )!;
      const foreignClient = makeClient();
      foreignClient.listChatMessages = vi.fn(async () => {
        throw new CliqChatHistoryHttpError(400, "operation_failed");
      });
      const foreignOnError = vi.fn();
      await dispatchCliqInbound({
        runtime: mockRuntime(foreignCapture),
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({ refreshToken: "rt", replyContextRecovery: { enabled: true } }),
        parsed: foreignParsed,
        client: foreignClient,
        onError: foreignOnError,
      });
      expect(foreignCapture.body).toBe("foreign reply");
      expect(foreignCapture.ctxPayload?.ReplyToText).toBeUndefined();
      expect(foreignOnError).toHaveBeenCalledTimes(1);
      const [reported, info] = foreignOnError.mock.calls[0];
      expect(info).toEqual({ kind: "inbound-context-recovery" });
      expect(String((reported as Error).message)).toContain("HTTP 400");
      expect(String((reported as Error).message)).toContain("code=operation_failed");
      expect(String((reported as Error).message)).toContain("cause unknown");
      expect(String((reported as Error).message)).not.toContain(chatId);
      expect(String((reported as Error).message)).not.toContain("foreign reply");
    }
  });

  it("a group reply-to-bot is admitted as an implicit mention", async () => {
    // Group message with NO @mention but a reply_to pointing at the bot.
    const parsed = parseCliqWebhookPayload(
      {
        handler: "message",
        message: { text: "yes please", id: "m2", reply_to: "m1" },
        user: { id: "u2", name: "Bob" },
        chat: {
          id: "CT_channel_chat",
          type: "channel",
          chat_type: "channel",
          channel_unique_name: "dev-team",
          title: "#dev-team",
        },
        parent: {
          id: "m1",
          text: "what should I do?",
          sender: { id: "bot", name: "Bot" },
        },
      } as CliqWebhookPayload,
    )!;
    expect(parsed.isGroup).toBe(true);
    expect(parsed.isMention).toBe(false);
    expect(parsed.replyTo?.senderId).toBe("bot");
    // The decision should NOT skip (reply-to-bot counts as implicit mention).
    const decision = resolveCliqMentionDecision(parsed, account({ botId: "bot", botName: "Bot" }));
    expect(decision.shouldSkip).toBe(false);
  });
});

describe("dispatchCliqInbound — inbound media (issue #48)", () => {
  beforeEach(() => {
    saveMediaBufferMock.mockClear();
  });

  function mockRuntime(capture: { ctxPayload?: Record<string, unknown> }): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => {
            capture.ctxPayload = fields;
            return fields;
          },
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: { run: async () => undefined },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function makeMediaClient(opts: {
    bytes?: Uint8Array;
    contentType?: string;
    fails?: boolean;
  } = {}) {
    const downloads: string[] = [];
    const client = {
      downloads,
      sendMessage: vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => ({
        messageId: o.isDm ? `mid-${o.to}` : undefined,
        chatId: o.isDm ? `chat-${o.to}` : undefined,
      })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async () => ({ messageId: "out-1" })),
      editMessage: vi.fn(async () => ({ messageId: "x", chatId: "x" })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages: vi.fn<() => Promise<Array<{
        messageId: string;
        chatId: string;
        file?: { id: string; name: string; type: string };
      }>>>(async () => []),
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async (fileId: string) => {
        downloads.push(fileId);
        if (opts.fails) throw new Error("download rejected");
        return {
          bytes: opts.bytes ?? new Uint8Array([1, 2, 3]),
          contentType: opts.contentType ?? "image/png",
        };
      }),
    };
    return client;
  }

  it("downloads an attachment, stages it via saveMediaBuffer, and attaches MediaPath/Url/Type to the context", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient({
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      contentType: "image/png",
    });
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: { id: "m-file" },
      content: {
        file: { id: "fileid-1", name: "photo.png", type: "image/png" },
        comment: "look here",
      },
    } as CliqWebhookPayload);
    expect(parsed).not.toBeNull();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
      client,
    });
    expect(client.downloads).toEqual(["fileid-1"]);
    // saveMediaBuffer was called with the downloaded bytes.
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(1);
    expect(saveMediaBufferMock.mock.calls[0][0]).toBeInstanceOf(Buffer);
    expect(saveMediaBufferMock.mock.calls[0][1]).toBe("image/png");
    expect(saveMediaBufferMock.mock.calls[0][2]).toBe("inbound");
    expect(saveMediaBufferMock.mock.calls[0][4]).toBe("photo.png");
    const paths = capture.ctxPayload?.MediaPaths as string[];
    expect(Array.isArray(paths)).toBe(true);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toBe("/mocked/media-store/inbound/photo.png");
    // The single-item fields mirror the first entry.
    expect(capture.ctxPayload?.MediaPath).toBe(paths[0]);
    expect(capture.ctxPayload?.MediaUrl).toBe(paths[0]);
    expect(capture.ctxPayload?.MediaType).toBe("image/png");
    expect(capture.ctxPayload?.MediaTypes).toEqual(["image/png"]);
    // The caption surfaces as the agent body.
    expect(capture.ctxPayload?.RawBody).toBe("look here");
  });

  it("stages an attachment above 5 MiB under the account cap and passes that cap to saveMediaBuffer (issue #318)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient({
      bytes: new Uint8Array(7 * 1024 * 1024),
      contentType: "audio/mpeg",
    });
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: { id: "m-voice" },
      content: { file: { id: "voice-big", name: "voice.mp3", type: "audio/mpeg" } },
    } as CliqWebhookPayload);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ media: { maxInboundBytes: 30 * 1024 * 1024 } }),
      parsed: parsed!,
      client,
    });
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(1);
    expect(saveMediaBufferMock.mock.calls[0][3]).toBe(30 * 1024 * 1024);
    expect(capture.ctxPayload?.MediaPaths).toEqual(["/mocked/media-store/inbound/voice.mp3"]);
  });

  it("rejects an attachment above the account cap through onError and still dispatches the turn (issue #318)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient({
      bytes: new Uint8Array(3 * 1024 * 1024),
      contentType: "audio/mpeg",
    });
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: { id: "m-voice" },
      content: {
        file: { id: "voice-big", name: "voice.mp3", type: "audio/mpeg" },
        comment: "please listen",
      },
    } as CliqWebhookPayload);
    const reported: string[] = [];
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ media: { maxInboundBytes: 2 * 1024 * 1024 } }),
      parsed: parsed!,
      client,
      onError: (_err, info) => reported.push(info.kind),
    });
    expect(reported).toEqual(["inbound-media-too-large"]);
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
    expect(capture.ctxPayload?.MediaPaths).toBeUndefined();
    expect(capture.ctxPayload?.RawBody).toBe("please listen");
  });

  it("marks audio attachments as transcribed:false (runtime transcribes via media understanding)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient({
      bytes: new Uint8Array([0, 1, 2]),
      contentType: "audio/mpeg",
    });
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: { id: "m-voice" },
      content: { file: { id: "voice-1", name: "voice.mp3", type: "audio/mpeg" } },
    } as CliqWebhookPayload);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
      client,
    });
    expect(capture.ctxPayload?.MediaType).toBe("audio/mpeg");
    // Body is the synthesized <media:audio> placeholder.
    expect(capture.ctxPayload?.RawBody).toBe("<media:audio>");
  });

  it("swallows a failed download and dispatches with no media (turn never breaks)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient({ fails: true });
    let reported = 0;
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: { id: "m-file" },
      content: { file: { id: "fileid-bad", name: "x.png", type: "image/png" } },
    } as CliqWebhookPayload);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
      client,
      onError: () => {
        reported++;
      },
    });
    expect(client.downloads).toEqual(["fileid-bad"]);
    expect(reported).toBe(1);
    // No media fields on the context.
    expect(capture.ctxPayload?.MediaPaths).toBeUndefined();
    expect(capture.ctxPayload?.MediaPath).toBeUndefined();
    // saveMediaBuffer was NOT called (download failed).
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
  });

  it("does nothing media-related when the message has no attachments", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parseCliqWebhookPayload(dmPayload())!,
      client,
    });
    expect(client.downloads).toHaveLength(0);
    expect(capture.ctxPayload?.MediaPath).toBeUndefined();
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
  });

  it("resolves a name-only attachment's fileId via listChatMessages, then downloads (issue #84)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient({
      bytes: new Uint8Array([0x89, 0x50]),
      contentType: "image/png",
    });
    client.listChatMessages = vi.fn(async () => [
      {
        messageId: "m-file",
        chatId: "CT_dm_chat-B1",
        file: { id: "resolved-fileid", name: "2020_03.png", type: "image/png" },
      },
    ]);
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "was siehst du?",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      attachments: ["2020_03.png"],
    } as CliqWebhookPayload);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt" }),
      parsed: parsed!,
      client,
    });
    // Resolved via the chat-messages list, then downloaded by file id.
    expect(client.listChatMessages).toHaveBeenCalledWith("CT_dm_chat-B1", { limit: 50 });
    expect(client.downloads).toEqual(["resolved-fileid"]);
    expect(capture.ctxPayload?.MediaType).toBe("image/png");
    // stripCliqMentions collapses the newline to a space.
    expect(capture.ctxPayload?.RawBody).toBe("<file: 2020_03.png> was siehst du?");
  });

  it("degrades to name-only when no refresh token is configured (no listChatMessages call)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient();
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      attachments: ["2020_03.png"],
    } as CliqWebhookPayload);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
      client,
    });
    expect(client.listChatMessages).not.toHaveBeenCalled();
    expect(client.downloads).toHaveLength(0);
    // No media on the context, but the name surfaces in the body.
    expect(capture.ctxPayload?.MediaPath).toBeUndefined();
    expect(capture.ctxPayload?.RawBody).toBe("<file: 2020_03.png>");
  });

  it("does not call listChatMessages for attachments that already have a fileId", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient({
      bytes: new Uint8Array([1]),
      contentType: "image/png",
    });
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm_chat-B1" },
      message: { id: "m-file" },
      content: { file: { id: "fileid-1", name: "photo.png", type: "image/png" } },
    } as CliqWebhookPayload);
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt" }),
      parsed: parsed!,
      client,
    });
    expect(client.listChatMessages).not.toHaveBeenCalled();
    expect(client.downloads).toEqual(["fileid-1"]);
  });

  it("stages multipart-forwarded text and markdown attachments directly without calling listChatMessages or downloadAttachment", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient();
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "Hier sind die Dokumente",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_1000000000000000000_20000000000-B2" },
      attachments: ["notes.txt", "notes.md"],
    } as CliqWebhookPayload)!;
    parsed.attachments = [
      {
        fileName: "notes.txt",
        bytes: Buffer.from("test document content"),
        mimeType: "text/plain",
      },
      {
        fileName: "notes.md",
        bytes: Buffer.from("# test markdown"),
        mimeType: "text/markdown",
      },
    ];

    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt" }),
      parsed,
      client,
    });

    expect(client.listChatMessages).not.toHaveBeenCalled();
    expect(client.downloads).toHaveLength(0);
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(2);
    expect(saveMediaBufferMock.mock.calls[0][1]).toBe("text/plain");
    expect(saveMediaBufferMock.mock.calls[0][4]).toBe("notes.txt");
    expect(saveMediaBufferMock.mock.calls[1][1]).toBe("text/markdown");
    expect(saveMediaBufferMock.mock.calls[1][4]).toBe("notes.md");
    expect(capture.ctxPayload?.MediaPaths).toEqual([
      "/mocked/media-store/inbound/notes.txt",
      "/mocked/media-store/inbound/notes.md",
    ]);
    expect(capture.ctxPayload?.MediaTypes).toEqual(["text/plain", "text/markdown"]);
  });

  it("stages multipart-forwarded voice notes (.wav, .m4a) with transcribed: false", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient();
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_1000000000000000000_20000000000-B2" },
      attachments: ["voice-message.wav", "audio.m4a"],
    } as CliqWebhookPayload)!;
    parsed.attachments = [
      {
        fileName: "voice-message.wav",
        bytes: Buffer.from([0x52, 0x49, 0x46, 0x46]),
        mimeType: "audio/wav",
      },
      {
        fileName: "audio.m4a",
        bytes: Buffer.from([0x00, 0x00, 0x00, 0x20]),
        mimeType: "audio/mp4",
      },
    ];

    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt" }),
      parsed,
      client,
    });

    expect(client.listChatMessages).not.toHaveBeenCalled();
    expect(client.downloads).toHaveLength(0);
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(2);
    expect(saveMediaBufferMock.mock.calls[0][1]).toBe("audio/wav");
    expect(saveMediaBufferMock.mock.calls[1][1]).toBe("audio/mp4");
    expect(capture.ctxPayload?.MediaPaths).toEqual([
      "/mocked/media-store/inbound/voice-message.wav",
      "/mocked/media-store/inbound/audio.m4a",
    ]);
  });

  it("handles listChatMessages 400 operation_failed on bot DM chats gracefully by degrading to name-only turn", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const client = makeMediaClient();
    client.listChatMessages = vi.fn(async () => {
      throw new CliqChatHistoryHttpError(400, "operation_failed");
    });
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_1000000000000000000_20000000000-B2" },
      attachments: ["notes.txt"],
    } as CliqWebhookPayload)!;

    const onError = vi.fn();
    await dispatchCliqInbound({
      runtime: mockRuntime(capture),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({ refreshToken: "rt" }),
      parsed,
      client,
      onError,
    });

    expect(client.listChatMessages).toHaveBeenCalledWith("CT_1000000000000000000_20000000000-B2", { limit: 50 });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("HTTP 400, code=operation_failed") }),
      { kind: "inbound-media-fileid-fetch" },
    );
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { kind: "inbound-media-no-fileid" });
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
    expect(capture.ctxPayload?.MediaPath).toBeUndefined();
    expect(capture.ctxPayload?.RawBody).toBe("<file: notes.txt>");
  });
});

describe("dispatchCliqInbound — thinking placeholder (issue #47)", () => {
  function mockRuntimeWithDeliver(replyText: string): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          // Drive the delivery ourselves: resolve the turn, then invoke its
          // `delivery.deliver` with the canned reply text — simulating the
          // buffered block dispatcher flushing a single final reply.
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: {
                resolveTurn: (...args: unknown[]) => unknown;
              };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              delivery: {
                deliver: (payload: { text?: string }) => Promise<void>;
                onError: (err: unknown, info: { kind: string }) => void;
              };
            };
            // Mirror the buffered block dispatcher: route a deliver throw to
            // `delivery.onError` so the turn never propagates an uncaught
            // rejection (production wraps the deliver call the same way).
            try {
              await turn.delivery.deliver({ text: replyText });
            } catch (err) {
              turn.delivery.onError(err, { kind: "deliver" });
            }
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function makeMockClient(opts: {
    placeholderChatId?: string;
    sendFails?: boolean;
    editFails?: boolean;
    channelChatId?: string;
    groupSendWithoutId?: boolean;
  } = {}) {
    const sends: { to: string; text: string; isDm?: boolean }[] = [];
    const cardSends: {
      to: string;
      text?: string;
      isDm?: boolean;
      theme?: string;
    }[] = [];
    const edits: { chatId: string; messageId: string; text: string }[] = [];
    const deletes: { chatId: string; messageId: string }[] = [];
    const client = {
      sends,
      cardSends,
      edits,
      deletes,
      sendMessage: vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
        if (opts.sendFails) throw new Error("send rejected");
        sends.push(o);
        // First send is the placeholder; a 204 group post has no message id.
        return o.isDm
          ? { messageId: "ph-1", chatId: opts.placeholderChatId ?? `chat-${o.to}` }
          : opts.groupSendWithoutId ? {} : { messageId: "ph-1" };
      }),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async (o: {
        to: string;
        text?: string;
        isDm?: boolean;
        theme?: string;
      }) => {
        if (opts.sendFails) throw new Error("send rejected");
        cardSends.push(o);
        return o.isDm
          ? { messageId: "card-1", chatId: opts.placeholderChatId ?? `chat-${o.to}` }
          : { messageId: "card-1" };
      }),
      editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => {
        edits.push(o);
        if (opts.editFails) throw new Error("edit rejected");
        return { messageId: o.messageId, chatId: o.chatId };
      }),
      resolveChannelChatId: vi.fn(async () => opts.channelChatId ?? undefined),
      listChatMessages: vi.fn(async () => []),
      deleteMessage: vi.fn(async (o: { chatId: string; messageId: string }) => {
        deletes.push(o);
        return true;
      }),
      downloadAttachment: vi.fn(async () => {
        throw new Error("download attachment not mocked");
      }),
    };
    return client;
  }

  it.each([
    {
      blockStreaming: true,
      mode: "partial" as const,
      disableBlockStreaming: false,
      expectPartial: true,
    },
    {
      blockStreaming: false,
      mode: "off" as const,
      disableBlockStreaming: true,
      expectPartial: false,
    },
    {
      blockStreaming: true,
      mode: "progress" as const,
      disableBlockStreaming: true,
      expectPartial: false,
    },
  ])(
    "passes streaming.mode=$mode through to the dispatcher",
    async ({ blockStreaming, mode, disableBlockStreaming, expectPartial }) => {
      let replyOptions: {
        disableBlockStreaming?: boolean;
        onPartialReply?: (payload: { text?: string }) => unknown;
        onToolStart?: (payload: { name?: string }) => unknown;
      } | undefined;
      const runtime = mockRuntimeWithDeliver("reply");
      runtime.channel.inbound.run = async (params) => {
        const adapter = (params as unknown as {
          adapter: { resolveTurn: (...args: unknown[]) => unknown };
        }).adapter;
        const turn = adapter.resolveTurn({}, {}, {}) as {
          replyOptions?: {
            disableBlockStreaming?: boolean;
            onPartialReply?: (payload: { text?: string }) => unknown;
            onToolStart?: (payload: { name?: string }) => unknown;
          };
        };
        replyOptions = turn.replyOptions;
      };
      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          blockStreaming,
          streaming: { mode, progress: {} },
        }),
        parsed: parseCliqWebhookPayload(dmPayload())!,
        client: makeMockClient(),
      });
      expect(replyOptions?.disableBlockStreaming).toBe(disableBlockStreaming);
      if (expectPartial) {
        expect(typeof replyOptions?.onPartialReply).toBe("function");
      } else {
        expect(replyOptions?.onPartialReply).toBeUndefined();
      }
      if (mode === "progress") {
        expect(typeof replyOptions?.onToolStart).toBe("function");
      } else {
        expect(replyOptions?.onToolStart).toBeUndefined();
      }
    },
  );

  it("posts a placeholder and edits it into the final reply (DM, streaming off, refreshToken set)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("the final reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // One placeholder post + one edit replacing it. No fresh reply send.
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.sends[0].isDm).toBe(true);
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].messageId).toBe("ph-1");
    expect(client.edits[0].chatId).toBe("chat-u1");
    expect(client.edits[0].text).toBe("the final reply");
    expect(client.deletes).toHaveLength(0);
  });

  it("animated placeholder (issue #86): starts the animation but stops it on reply — no frame edit clobbers the reply", async () => {
    // The mock deliver runs SYNCHRONOUSLY inside `inbound.run`, so the
    // animation's first frame (scheduled via setTimeout, interval ≥ 800 ms)
    // never fires before `deliver` calls `stop()`. The placeholder is edited
    // into the reply exactly once — the animation wiring does not double-edit.
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("the final reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "dots" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // One placeholder post + one edit replacing it (the reply). No frame edit
    // fired because the reply stopped the animation before the first tick.
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].text).toBe("the final reply");
  });

  it("animated placeholder still runs when block streaming is off (issue #184)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const frames = ["💭 .", "💭 ..", "💭 ..."];
    let releaseTurn: (() => void) | undefined;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const runtime: CliqRuntime = {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              delivery: {
                deliver: (payload: { text?: string }) => Promise<void>;
              };
            };
            await turnGate;
            await turn.delivery.deliver({ text: "the final reply" });
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
    const dispatch = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: {
          mode: "placeholder",
          text: "💭 …",
          animate: "dots",
          animateIntervalMs: 800,
        },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(client.edits.some((e) => frames.includes(e.text))).toBe(true);
    releaseTurn?.();
    await dispatch;
    expect(client.edits.at(-1)?.text).toBe("the final reply");
  });

  it("animated placeholder (issue #86): degrades to the static placeholder when animate is 'off'", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("the final reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].text).toBe("the final reply");
  });

  it("hands the thinking placeholder off to the streaming preview (one message, no duplicate)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: true,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].messageId).toBe("ph-1");
    expect(client.edits[0].text).toBe("reply");
    expect(client.deletes).toHaveLength(0);
  });

  it("is a no-op when no refreshToken is configured (cannot edit cleanly)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: undefined,
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // No placeholder posted; reply sent as a fresh message.
    expect(client.sends.every((s) => s.text !== "💭 …")).toBe(true);
    expect(client.edits).toHaveLength(0);
  });

  it("is a no-op when thinking.mode is explicitly off", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "off", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends.every((s) => s.text !== "💭 …")).toBe(true);
    expect(client.edits).toHaveLength(0);
  });

  it("swallows a failed placeholder post and never breaks the turn", async () => {
    const client = makeMockClient({ sendFails: true, placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    let reportedError = false;
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
      onError: () => {
        reportedError = true;
      },
    });
    // Placeholder post threw → swallowed + reported. The deliver still ran
    // (no initialDraft) → would send the reply as a fresh message, but
    // sendMessage throws on every call so the send also fails (swallowed
    // by the live-edit onError in production). The turn must not throw.
    expect(reportedError).toBe(true);
    expect(client.edits).toHaveLength(0);
  });

  it("uses the inbound group chat id for the placeholder without a metadata lookup", async () => {
    const client = makeMockClient({ channelChatId: "CT_dev_team" });
    const parsed = parseCliqWebhookPayload(groupPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Group send response carries an id but no chatId; the current inbound id is reused.
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.sends[0].isDm).toBe(false);
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].chatId).toBe("CT_channel_chat");
    expect(client.resolveChannelChatId).not.toHaveBeenCalled();
    expect(client.edits[0].messageId).toBe("ph-1");
    expect(client.edits[0].text).toBe("reply");
  });

  it("posts at most one progress update after an uneditable 204 placeholder", async () => {
    const client = makeMockClient({
      groupSendWithoutId: true,
      channelChatId: undefined,
    });
    const parsed = parseCliqWebhookPayload(groupPayload());
    const runtime = mockRuntimeWithDeliver("final answer");
    const baseRun = runtime.channel.inbound.run!;
    const baseRunBound = baseRun.bind(runtime.channel.inbound);
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            explanation?: string;
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
      };
      // A plan starts the real Core compositor immediately. A preamble on
      // its own only updates state until the work/start gate opens.
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Checking the docs",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Reading more docs",
        steps: [{ step: "Read more docs", status: "in_progress" }],
      });
      return await baseRunBound(params);
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    // 204 org: the placeholder post returns no message id, so it cannot be
    // edited or deleted. On a directed turn exactly ONE bounded progress
    // message is posted (never one per event), then the single final. No
    // metadata lookup, no history guessing, no deletes, no edits.
    expect(client.sends).toHaveLength(3);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.sends[1].text).toContain("Checking the docs");
    expect(client.sends[2].text).toBe("final answer");
    expect(client.edits).toHaveLength(0);
    expect(client.deletes).toHaveLength(0);
    expect(client.listChatMessages).not.toHaveBeenCalled();
    expect(client.resolveChannelChatId).not.toHaveBeenCalled();
  });

  it("edits one channel message through placeholder -> progress edits -> final with default v3 channelPost (issue #379)", async () => {
    const client = makeMockClient({ channelChatId: "CT_fallback" });
    client.sendMessage = vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
      client.sends.push(o);
      return { messageId: "1797929349257 19812888713" };
    });
    const parsed = parseCliqWebhookPayload(groupPayload());
    const runtime = mockRuntimeWithDeliver("final channel answer");
    const baseRunBound = runtime.channel.inbound.run!.bind(runtime.channel.inbound);
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            explanation?: string;
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
      };
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Step one",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Step two",
        steps: [{ step: "Edit code", status: "in_progress" }],
      });
      return await baseRunBound(params);
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].isDm).toBe(false);
    expect(client.edits.length).toBeGreaterThanOrEqual(3);
    for (const edit of client.edits) {
      expect(edit.chatId).toBe("CT_channel_chat");
      expect(edit.messageId).toBe("1797929349257 19812888713");
    }
    expect(client.edits[0].text).toContain("Step one");
    expect(client.edits[1].text).toContain("Step two");
    expect(client.edits.at(-1)?.text).toBe("final channel answer");
    expect(client.resolveChannelChatId).not.toHaveBeenCalled();
  });

  it("resolves channel chat id via resolveChannelChatId when inbound chat id is absent (issue #379)", async () => {
    const client = makeMockClient({ channelChatId: "CT_resolved_chan" });
    client.sendMessage = vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
      client.sends.push(o);
      return { messageId: "1797929349257 19812888713" };
    });
    const parsed = parseCliqWebhookPayload(groupPayload());
    expect(parsed).not.toBeNull();
    // Simulate a group turn with no inbound chat id.
    parsed!.chatId = "";
    const runtime = mockRuntimeWithDeliver("final channel answer");
    const baseRunBound = runtime.channel.inbound.run!.bind(runtime.channel.inbound);
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            explanation?: string;
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
      };
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Working",
        steps: [{ step: "Lookup chat id", status: "in_progress" }],
      });
      return await baseRunBound(params);
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.resolveChannelChatId).toHaveBeenCalledWith("dev-team");
    expect(client.edits.at(-1)).toMatchObject({
      chatId: "CT_resolved_chan",
      messageId: "1797929349257 19812888713",
      text: "final channel answer",
    });
  });

  it("enables no-placeholder group progress drafts by default (v3 channelPost) and keeps explicit v2 final-only (issue #379)", async () => {
    const runWithMode = async (apiVersion: undefined | { channelPost: "v2" }) => {
      const client = makeMockClient({ channelChatId: "CT_chan" });
      const parsed = parseCliqWebhookPayload(groupPayload());
      let visibleDuring: boolean | undefined;
      const runtime = mockRuntimeWithDeliver("unused");
      runtime.channel.inbound.run = async (params) => {
        const adapter = (params as unknown as {
          adapter: { resolveTurn: (...args: unknown[]) => unknown };
        }).adapter;
        const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
          replyOptions?: {
            onPlanUpdate?: (payload: {
              phase: "update";
              explanation?: string;
              steps?: Array<{ step: string; status: "in_progress" }>;
            }) => Promise<unknown>;
            isProgressDraftVisible?: () => boolean;
          };
          delivery: {
            deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
          };
        };
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          explanation: "Checking",
          steps: [{ step: "Read docs", status: "in_progress" }],
        });
        visibleDuring = turn.replyOptions?.isProgressDraftVisible?.();
        await turn.delivery.deliver({ text: "final answer" }, { final: true });
      };
      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          apiVersion,
          thinking: { mode: "off", text: "" },
          refreshToken: "rt",
          blockStreaming: true,
          streaming: { mode: "progress", progress: {} },
          streamingMinEditIntervalMs: 0,
        }),
        parsed: parsed!,
        client,
      });
      return { client, visible: visibleDuring };
    };

    const v3 = await runWithMode(undefined);
    expect(v3.visible).toBe(true);
    expect(v3.client.sends).toHaveLength(1);
    expect(v3.client.sends[0].text).toContain("Checking");
    expect(v3.client.edits.at(-1)).toMatchObject({
      chatId: "CT_channel_chat",
      messageId: "ph-1",
      text: "final answer",
    });

    const v2 = await runWithMode({ channelPost: "v2" });
    expect(v2.visible).toBe(false);
    expect(v2.client.sends.map((entry) => entry.text)).toEqual(["final answer"]);
    expect(v2.client.edits).toHaveLength(0);
  });

  it("keeps group progress inactive without refreshToken even on default v3 channelPost (issue #379)", async () => {
    const client = makeMockClient({ channelChatId: "CT_chan" });
    const parsed = parseCliqWebhookPayload(groupPayload());
    let progressVisible: (() => boolean) | undefined;
    const runtime = mockRuntimeWithDeliver("unused");
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            explanation?: string;
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
          isProgressDraftVisible?: () => boolean;
        };
        delivery: {
          deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
        };
      };
      progressVisible = turn.replyOptions?.isProgressDraftVisible;
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Checking",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      await turn.delivery.deliver({ text: "final answer" }, { final: true });
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: undefined,
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(progressVisible?.()).toBe(false);
    expect(client.sends.map((entry) => entry.text)).toEqual(["final answer"]);
    expect(client.edits).toHaveLength(0);
  });

  it("keeps unmentioned always-on group turns silent on default v3 channelPost (#283/#311/#379)", async () => {
    const client = makeMockClient({ channelChatId: "CT_chan" });
    const parsed = parseCliqWebhookPayload({
      handler: "participation_handler",
      message: "just chatting in channel",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_channel_chat", type: "channel", unique_name: "dev-team" },
      eventId: "evt-unmentioned-v3-379",
    });
    const runtime = mockRuntimeWithDeliver("unused");
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            explanation?: string;
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
      };
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Should stay silent",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
      };
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        groups: { "dev-team": { requireMention: false } },
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(0);
    expect(client.edits).toHaveLength(0);
    expect(client.deletes).toHaveLength(0);
  });

  it("posts at most one progress update on explicit v2 channelPost when Zoho returns no message id", async () => {
    const client = makeMockClient({
      groupSendWithoutId: true,
      channelChatId: undefined,
    });
    const parsed = parseCliqWebhookPayload(groupPayload());
    const runtime = mockRuntimeWithDeliver("final answer");
    const baseRunBound = runtime.channel.inbound.run!.bind(runtime.channel.inbound);
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            explanation?: string;
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
      };
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Checking the docs",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Reading more docs",
        steps: [{ step: "Read more docs", status: "in_progress" }],
      });
      return await baseRunBound(params);
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        apiVersion: { channelPost: "v2" },
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(3);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.sends[1].text).toContain("Checking the docs");
    expect(client.sends[2].text).toBe("final answer");
    expect(client.edits).toHaveLength(0);
    expect(client.deletes).toHaveLength(0);
  });

  it("posts a Message Card status indicator in card mode (DM, v3-style sendCard)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("the final reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Card posted with the "thinking" phase title (default `💭 thinking…`),
    // then edited to the "generating" phase title (`text`), then edited into
    // the final reply. No fresh reply send, no delete.
    expect(client.sends).toHaveLength(0);
    expect(client.cardSends).toHaveLength(1);
    expect(client.cardSends[0].text).toBe("💭 thinking…");
    expect(client.cardSends[0].isDm).toBe(true);
    expect(client.cardSends[0].theme).toBe("modern-inline");
    expect(client.edits).toHaveLength(2);
    expect(client.edits[0].messageId).toBe("card-1");
    expect(client.edits[0].chatId).toBe("chat-u1");
    expect(client.edits[0].text).toBe("Generating…");
    expect(client.edits[1].messageId).toBe("card-1");
    expect(client.edits[1].chatId).toBe("chat-u1");
    expect(client.edits[1].text).toBe("the final reply");
    expect(client.deletes).toHaveLength(0);
  });

  it("animates while streaming is silent, then never overwrites the first block (issues #184, #211)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const frames = ["💭 .", "💭 ..", "💭 ..."];
    let deliverTurn: {
      deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
    } | undefined;
    let releaseTurn: (() => void) | undefined;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const runtime: CliqRuntime = {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              delivery: {
                deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
              };
            };
            deliverTurn = turn.delivery;
            await turnGate;
            await turn.delivery.deliver({ text: "first" });
            await turn.delivery.deliver({ text: "second" });
            await turn.delivery.deliver({ text: "final answer" }, { final: true });
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
    const dispatch = dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: {
          mode: "placeholder",
          text: "💭 …",
          animate: "dots",
          animateIntervalMs: 800,
        },
        refreshToken: "rt",
        blockStreaming: true,
      }),
      parsed: parsed!,
      client,
    });
    await vi.waitFor(() => expect(deliverTurn).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(client.edits.some((e) => frames.includes(e.text))).toBe(true);
    releaseTurn?.();
    await dispatch;
    const firstPreviewIndex = client.edits.findIndex((e) => !frames.includes(e.text));
    expect(firstPreviewIndex).toBeGreaterThanOrEqual(1);
    expect(client.edits.slice(firstPreviewIndex).some((e) => frames.includes(e.text))).toBe(false);
    const previewEdits = client.edits.filter((e) => !frames.includes(e.text));
    expect(previewEdits.map((e) => e.text)).toEqual([
      "first",
      "first\n\nsecond",
      "first\n\nsecond\n\nfinal answer",
    ]);
    expect(previewEdits.every((e) => e.messageId === "ph-1")).toBe(true);
    const lengths = previewEdits.map((e) => e.text.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b));
    expect(client.sends).toHaveLength(1);
  });

  it("streams successive blocks into one preview message and one final answer", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const runtime: CliqRuntime = {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              delivery: {
                deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
              };
            };
            await turn.delivery.deliver({ text: "first" });
            await turn.delivery.deliver({ text: "second" }, { final: true });
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: true,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.edits.map((e) => e.text)).toEqual(["first", "first\n\nsecond"]);
    expect(client.edits.every((e) => e.messageId === "ph-1")).toBe(true);
    expect(client.deletes).toHaveLength(0);
  });

  it("grows the placeholder from onPartialReply snapshots while generating (issue #185)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    let replyOptions: {
      disableBlockStreaming?: boolean;
      onPartialReply?: (payload: { text?: string }) => unknown;
    } | undefined;
    const runtime: CliqRuntime = {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              replyOptions?: {
                disableBlockStreaming?: boolean;
                onPartialReply?: (payload: { text?: string }) => unknown;
              };
              delivery: {
                deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
              };
            };
            replyOptions = turn.replyOptions;
            await turn.replyOptions?.onPartialReply?.({ text: "Hel" });
            await turn.replyOptions?.onPartialReply?.({ text: "Hello w" });
            await turn.replyOptions?.onPartialReply?.({ text: "Hello world, this is growing" });
            await vi.waitFor(() => expect(client.edits.length).toBeGreaterThanOrEqual(1));
            await turn.delivery.deliver(
              { text: "Hello world, this is growing into the final answer." },
              { final: true },
            );
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "partial", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(replyOptions?.disableBlockStreaming).toBe(false);
    expect(typeof replyOptions?.onPartialReply).toBe("function");
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.edits.length).toBeGreaterThanOrEqual(2);
    expect(client.edits.every((e) => e.messageId === "ph-1")).toBe(true);
    const lengths = client.edits.map((e) => e.text.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b));
    expect(new Set(lengths).size).toBe(lengths.length);
    expect(client.edits.at(-1)?.text).toBe(
      "Hello world, this is growing into the final answer.",
    );
    expect(client.deletes).toHaveLength(0);
  });

  it("wires Core progress callbacks in progress mode without onPartialReply (issue #208)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    let replyOptions:
      | {
          onPartialReply?: unknown;
          onToolStart?: (payload: { name?: string }) => unknown;
          suppressDefaultToolProgressMessages?: boolean;
          preserveProgressCallbackStartOrder?: boolean;
        }
      | undefined;
    const runtime: CliqRuntime = {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              replyOptions?: typeof replyOptions;
              delivery: {
                deliver: (
                  payload: { text?: string },
                  info?: { final?: boolean },
                ) => Promise<void>;
              };
            };
            replyOptions = turn.replyOptions;
            await turn.replyOptions?.onToolStart?.({ name: "read" });
            await turn.delivery.deliver({ text: "final answer" }, { final: true });
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "⏳ …", animate: "off" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(replyOptions?.onPartialReply).toBeUndefined();
    expect(typeof replyOptions?.onToolStart).toBe("function");
    expect(replyOptions?.suppressDefaultToolProgressMessages).toBe(true);
    expect(replyOptions?.preserveProgressCallbackStartOrder).toBe(true);
    expect(client.sends).toHaveLength(1);
    expect(client.edits.at(-1)?.text).toBe("final answer");
  });

  it("edits one placeholder into Core progress then the final answer (issue #209)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const runtime: CliqRuntime = {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              replyOptions?: {
                onToolStart?: (payload: { name?: string }) => Promise<unknown>;
                onItemEvent?: (payload: {
                  kind?: string;
                  progressText?: string;
                }) => Promise<unknown>;
              };
              delivery: {
                deliver: (
                  payload: { text?: string },
                  info?: { final?: boolean },
                ) => Promise<void>;
              };
            };
            await turn.replyOptions?.onToolStart?.({ name: "read" });
            await turn.replyOptions?.onItemEvent?.({
              kind: "preamble",
              progressText: "Checking the docs",
            });
            await turn.delivery.deliver({ text: "OK" }, { final: true });
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "⏳ …", animate: "off" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("⏳ …");
    expect(client.edits.length).toBeGreaterThanOrEqual(1);
    expect(client.edits.every((entry) => entry.messageId === "ph-1")).toBe(true);
    expect(client.edits.at(-1)?.text).toBe("OK");
    expect(client.deletes).toHaveLength(0);
  });

  it("creates a progress draft without a thinking placeholder and finalizes it", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const runtime = mockRuntimeWithDeliver("unused");
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            explanation?: string;
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
        delivery: {
          deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
        };
      };
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Checking the docs",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      await turn.delivery.deliver({ text: "final answer" }, { final: true });
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        apiVersion: { dmPost: "v3", channelPost: "v2" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toContain("Checking the docs");
    expect(client.edits.at(-1)).toMatchObject({
      messageId: "ph-1",
      text: "final answer",
    });
  });

  it("keeps no-placeholder v2 DM progress final-only", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    let progressVisible: (() => boolean) | undefined;
    const runtime = mockRuntimeWithDeliver("unused");
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
          isProgressDraftVisible?: () => boolean;
        };
        delivery: {
          deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
        };
      };
      progressVisible = turn.replyOptions?.isProgressDraftVisible;
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      await turn.delivery.deliver({ text: "final answer" }, { final: true });
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "off", text: "" },
        refreshToken: "rt",
        apiVersion: { dmPost: "v2" },
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
      }),
      parsed: parsed!,
      client,
    });
    expect(progressVisible?.()).toBe(false);
    expect(client.sends.map((entry) => entry.text)).toEqual(["final answer"]);
    expect(client.edits).toHaveLength(0);
  });

  it("keeps card-mode progress final-only instead of editing a Message Card", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    let progressOptions:
      | {
          suppressDefaultToolProgressMessages?: boolean;
          onToolStart?: unknown;
        }
      | undefined;
    const runtime = mockRuntimeWithDeliver("unused");
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
          suppressDefaultToolProgressMessages?: boolean;
          onToolStart?: unknown;
        };
        delivery: {
          deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void>;
        };
      };
      progressOptions = turn.replyOptions;
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      await turn.delivery.deliver({ text: "final answer" }, { final: true });
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        apiVersion: { dmPost: "v3" },
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
      }),
      parsed: parsed!,
      client,
    });
    expect(client.cardSends).toHaveLength(1);
    expect(progressOptions?.suppressDefaultToolProgressMessages).toBe(false);
    expect(client.sends.map((entry) => entry.text)).toContain("final answer");
    expect(client.edits.map((entry) => entry.text)).not.toContain("Working");
  });

  it("replaces visible progress with the no-reply notice", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const runtime = mockRuntimeWithDeliver("unused");
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            explanation?: string;
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
      };
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        apiVersion: { dmPost: "v3", channelPost: "v2" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.edits.at(-1)?.text).toBe("⚠️ Couldn't process that message.");
    expect(client.deletes).toHaveLength(0);
  });

  it.each(["steer", "followup", true] as const)(
    "retires visible progress on deferred admission %s without a failure notice (#337)",
    async (marker) => {
      const client = makeMockClient({ placeholderChatId: "chat-u1" });
      const parsed = parseCliqWebhookPayload(dmPayload({ eventId: `progress-deferred-${marker}` }));
      const runtime = mockRuntimeWithDeliver("unused");
      runtime.channel.inbound.run = async (params) => {
        const adapter = (params as unknown as {
          adapter: { resolveTurn: (...args: unknown[]) => unknown };
        }).adapter;
        const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
          replyOptions?: {
            onPlanUpdate?: (payload: {
              phase: "update";
              steps?: Array<{ step: string; status: "in_progress" }>;
            }) => Promise<unknown>;
          };
        };
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          steps: [{ step: "Read docs", status: "in_progress" }],
        });
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            queuedFinal: false,
            deferredToActiveRun: marker,
            counts: { tool: 0, block: 0, final: 0 },
          },
        };
      };
      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          apiVersion: { dmPost: "v3", channelPost: "v2" },
          refreshToken: "rt",
          blockStreaming: true,
          streaming: { mode: "progress", progress: {} },
          streamingMinEditIntervalMs: 0,
        }),
        parsed: parsed!,
        client,
      });
      expect(client.edits.at(-1)?.text).toBe(" ");
      expect(
        client.edits.some((entry) => entry.text === "⚠️ Couldn't process that message."),
      ).toBe(false);
    },
  );

  it("retires visible progress on a benign skip without a failure notice", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const runtime = mockRuntimeWithDeliver("unused");
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
      };
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        steps: [{ step: "Read docs", status: "in_progress" }],
      });
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        processedOutcome: { outcome: "skipped", reason: "duplicate" },
        dispatchResult: { queuedFinal: false, counts: {} },
      };
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        apiVersion: { dmPost: "v3", channelPost: "v2" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.edits.at(-1)?.text).toBe(" ");
    expect(
      client.edits.some((entry) => entry.text === "⚠️ Couldn't process that message."),
    ).toBe(false);
  });

  it("retires visible progress when the final reply is card-only", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const runtime = mockRuntimeWithDeliver("unused");
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onPlanUpdate?: (payload: {
            phase: "update";
            steps?: Array<{ step: string; status: "in_progress" }>;
          }) => Promise<unknown>;
        };
        delivery: {
          deliver: (
            payload: { channelData?: unknown },
            info?: { final?: boolean },
          ) => Promise<void>;
        };
      };
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        steps: [{ step: "Choose model", status: "in_progress" }],
      });
      await turn.delivery.deliver({
        channelData: {
          cliqCard: {
            buttons: [{ label: "Choose", action: { type: "invoke.function", data: {} } }],
          },
        },
      }, { final: true });
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        apiVersion: { dmPost: "v3", channelPost: "v2" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.cardSends).toHaveLength(1);
    expect(client.edits.at(-1)?.text).toBe(" ");
  });

  it("card mode hands off to the streaming preview (one card, no duplicate reply)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: true,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.cardSends).toHaveLength(1);
    expect(client.edits.at(-1)?.text).toBe("reply");
    expect(client.sends).toHaveLength(0);
    expect(client.deletes).toHaveLength(0);
  });

  it("card mode is a no-op without a refreshToken (edits need a user-context token)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: undefined,
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.cardSends).toHaveLength(0);
    expect(client.edits).toHaveLength(0);
  });

  it("card mode does not post for an abort intent", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "stop" }));
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.cardSends).toHaveLength(0);
  });

  it("card mode reuses the current inbound group chat id", async () => {
    const client = makeMockClient({ channelChatId: "CT_dev_team" });
    const parsed = parseCliqWebhookPayload(groupPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithDeliver("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.cardSends).toHaveLength(1);
    expect(client.cardSends[0].text).toBe("💭 thinking…");
    expect(client.cardSends[0].isDm).toBe(false);
    expect(client.edits).toHaveLength(2);
    expect(client.edits[0].chatId).toBe("CT_channel_chat");
    expect(client.edits[0].messageId).toBe("card-1");
    expect(client.edits[0].text).toBe("Generating…");
    expect(client.edits[1].chatId).toBe("CT_channel_chat");
    expect(client.edits[1].messageId).toBe("card-1");
    expect(client.edits[1].text).toBe("reply");
  });
});

describe("dispatchCliqInbound — card status phase transitions (issue #78)", () => {
  // Reuse the thinking-placeholder mock client + runtime helpers (they are
  // declared inside the `thinking placeholder (issue #47)` describe block
  // above; the phase-transition behavior under test is a strict superset of
  // the #76 card surface). Each test opts into `thinking.mode === "card"`.

  function makeClient(opts: {
    placeholderChatId?: string;
    channelChatId?: string;
    editFails?: boolean;
    resolveFails?: boolean;
  } = {}) {
    const sends: { to: string; text: string; isDm?: boolean }[] = [];
    const cardSends: {
      to: string;
      text?: string;
      isDm?: boolean;
      theme?: string;
    }[] = [];
    const edits: { chatId: string; messageId: string; text: string }[] = [];
    const deletes: { chatId: string; messageId: string }[] = [];
    const client = {
      sends,
      cardSends,
      edits,
      deletes,
      sendMessage: vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
        sends.push(o);
        return o.isDm
          ? { messageId: "card-1", chatId: opts.placeholderChatId ?? `chat-${o.to}` }
          : { messageId: "card-1" };
      }),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async (o: {
        to: string;
        text?: string;
        isDm?: boolean;
        theme?: string;
      }) => {
        cardSends.push(o);
        return o.isDm
          ? { messageId: "card-1", chatId: opts.placeholderChatId ?? `chat-${o.to}` }
          : { messageId: "card-1" };
      }),
      editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => {
        edits.push(o);
        if (opts.editFails) throw new Error("edit rejected");
        return { messageId: o.messageId, chatId: o.chatId };
      }),
      resolveChannelChatId: vi.fn(async () => {
        if (opts.resolveFails) throw new Error("resolve failed");
        return opts.channelChatId ?? undefined;
      }),
      listChatMessages: vi.fn(async () => []),
      deleteMessage: vi.fn(async (o: { chatId: string; messageId: string }) => {
        deletes.push(o);
        return true;
      }),
      downloadAttachment: vi.fn(async () => {
        throw new Error("download attachment not mocked");
      }),
    };
    return client;
  }

  function replyRuntime(replyText: string): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              delivery: {
                deliver: (payload: { text?: string }) => Promise<void>;
                onError: (err: unknown, info: { kind: string }) => void;
              };
            };
            try {
              await turn.delivery.deliver({ text: replyText });
            } catch (err) {
              turn.delivery.onError(err, { kind: "deliver" });
            }
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function noReplyRuntime(): CliqRuntime {
    return {
      ...replyRuntime(""),
      channel: {
        ...replyRuntime("").channel,
        inbound: { run: async () => undefined },
      },
    };
  }

  it("transitions the card title thinking → generating → reply (DM)", async () => {
    const client = makeClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: replyRuntime("the final reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Defaults: card posted with `💭 thinking…`, edited to `Generating…`,
    // then edited into the reply text.
    expect(client.cardSends).toHaveLength(1);
    expect(client.cardSends[0].text).toBe("💭 thinking…");
    expect(client.edits).toHaveLength(2);
    expect(client.edits[0].text).toBe("Generating…");
    expect(client.edits[1].text).toBe("the final reply");
    expect(client.deletes).toHaveLength(0);
  });

  it("honors custom thinkingText and text (generating) phase titles", async () => {
    const client = makeClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: replyRuntime("answer"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: {
          mode: "card",
          thinkingText: "🤔 Pondering…",
          text: "⚙️ Working…",
        },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.cardSends[0].text).toBe("🤔 Pondering…");
    expect(client.edits[0].text).toBe("⚙️ Working…");
    expect(client.edits[1].text).toBe("answer");
  });

  it("uses the inbound group chat id for the thinking→generating edit", async () => {
    const client = makeClient({ channelChatId: "CT_dev_team" });
    const parsed = parseCliqWebhookPayload(groupPayload());
    await dispatchCliqInbound({
      runtime: replyRuntime("reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.resolveChannelChatId).not.toHaveBeenCalled();
    expect(client.edits[0].chatId).toBe("CT_channel_chat");
    expect(client.edits[0].text).toBe("Generating…");
    expect(client.edits[1].chatId).toBe("CT_channel_chat");
    expect(client.edits[1].text).toBe("reply");
  });

  it("swallows a failed thinking→generating edit (the reply still sends)", async () => {
    const client = makeClient({
      placeholderChatId: "chat-u1",
      editFails: true,
    });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: replyRuntime("the reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // The phase edit threw (swallowed). The live-edit deliver then tried to
    // edit the card into the reply and that edit also failed → it deleted
    // the stray card and sent the reply fresh. The turn never broke.
    expect(client.edits.length).toBeGreaterThanOrEqual(1);
    expect(client.deletes).toHaveLength(1);
    expect(client.sends.length).toBeGreaterThanOrEqual(1);
    expect(client.sends.some((s) => s.text === "the reply")).toBe(true);
  });

  it("does not advance phases when the chat id is unresolvable (group)", async () => {
    const client = makeClient({ channelChatId: undefined });
    const parsed = parseCliqWebhookPayload(groupPayload({
      chat: { type: "channel", channel_unique_name: "dev-team" },
    }));
    await dispatchCliqInbound({
      runtime: noReplyRuntime(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Card posted with the thinking title; no phase edit (no chat id); no
    // reply → cleanup deletes the still-thinking card.
    expect(client.cardSends).toHaveLength(1);
    expect(client.cardSends[0].text).toBe("💭 thinking…");
    expect(client.edits).toHaveLength(0);
    expect(client.deletes).toHaveLength(0);
  });
});

describe("dispatchCliqInbound — confirm gate (Phase 3 confirmation buttons)", () => {
  // Mock client + runtime for the confirm-gate flow. The client records every
  // send / sendCard / edit / delete so the tests can assert the exact surface
  // the gate produces. `inboundRunCalled` lets a test assert that the agent
  // turn was (or was not) dispatched.
  function makeClient(opts: { sendCardFails?: boolean; sendFails?: boolean } = {}) {
    const sends: { to: string; text: string; isDm?: boolean }[] = [];
    const cardSends: {
      to: string;
      text?: string;
      isDm?: boolean;
      theme?: string;
      buttons?: unknown[];
    }[] = [];
    const edits: { chatId: string; messageId: string; text: string }[] = [];
    const deletes: { chatId: string; messageId: string }[] = [];
    const client = {
      sends,
      cardSends,
      edits,
      deletes,
      sendMessage: vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
        if (opts.sendFails) throw new Error("send rejected");
        sends.push(o);
        return { messageId: "msg-1", chatId: `chat-${o.to}` };
      }),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async (o: {
        to: string;
        text?: string;
        isDm?: boolean;
        theme?: string;
        buttons?: unknown[];
      }) => {
        if (opts.sendCardFails) throw new Error("sendCard rejected");
        cardSends.push(o);
        return { messageId: "prompt-1", chatId: `chat-${o.to}` };
      }),
      editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => {
        edits.push(o);
        return { messageId: o.messageId, chatId: o.chatId };
      }),
      resolveChannelChatId: vi.fn(async () => "CT_dev_team"),
      listChatMessages: vi.fn(async () => []),
      deleteMessage: vi.fn(async (o: { chatId: string; messageId: string }) => {
        deletes.push(o);
        return true;
      }),
      downloadAttachment: vi.fn(async () => {
        throw new Error("download attachment not mocked");
      }),
    };
    return client;
  }

  function runtimeTracking(replyText: string): {
    runtime: CliqRuntime;
    inboundRunCalled: () => boolean;
  } {
    let called = false;
    const runtime: CliqRuntime = {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            called = true;
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              delivery: {
                deliver: (payload: { text?: string }) => Promise<void>;
                onError: (err: unknown, info: { kind: string }) => void;
              };
            };
            try {
              await turn.delivery.deliver({ text: replyText });
            } catch (err) {
              turn.delivery.onError(err, { kind: "deliver" });
            }
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
    return { runtime, inboundRunCalled: () => called };
  }

  const confirmAccount = account({
    thinking: {
      mode: "card",
      text: "Generating…",
      confirm: "sensitive",
    },
    refreshToken: "rt",
    blockStreaming: false,
  });

  it("posts a confirm prompt card (not the agent turn) for a sensitive DM", async () => {
    const client = makeClient();
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "please delete the prod database" }))!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: confirmAccount,
      parsed,
      client,
    });
    // A prompt card with Confirm + Cancel buttons was posted; no agent turn.
    expect(client.cardSends).toHaveLength(1);
    expect(client.cardSends[0].theme).toBe("prompt");
    expect(client.cardSends[0].text).toBe("⚠️ Confirm action?");
    expect(client.cardSends[0].isDm).toBe(true);
    const buttons = client.cardSends[0].buttons as Array<{ data?: string }>;
    expect(buttons).toHaveLength(2);
    expect(buttons[0].data).toBe("__cliq_confirm__ please delete the prod database");
    expect(buttons[1].data).toBe("__cliq_cancel__");
    expect(inboundRunCalled()).toBe(false);
    expect(client.sends).toHaveLength(0);
  });

  it("does NOT gate a benign message (dispatches normally)", async () => {
    const client = makeClient();
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "what is the weather" }))!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: confirmAccount,
      parsed,
      client,
    });
    // No prompt card; the agent turn ran and posted the thinking card.
    expect(client.cardSends.some((c) => c.theme === "prompt")).toBe(false);
    expect(inboundRunCalled()).toBe(true);
  });

  it("gates a sensitive channel post too (isDm=false)", async () => {
    const client = makeClient();
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(
      groupPayload({ message: "drop the users table" }),
    )!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: confirmAccount,
      parsed,
      client,
    });
    expect(client.cardSends).toHaveLength(1);
    expect(client.cardSends[0].theme).toBe("prompt");
    expect(client.cardSends[0].isDm).toBe(false);
    expect(inboundRunCalled()).toBe(false);
  });

  it("a Cancel button click posts the cancelled reply and does NOT dispatch", async () => {
    const client = makeClient();
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(
      dmPayload({ message: "__cliq_cancel__" }),
    )!;
    expect(parsed.confirmAction).toBe("cancel");
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: confirmAccount,
      parsed,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("🚫 Cancelled.");
    expect(client.sends[0].isDm).toBe(true);
    expect(client.cardSends).toHaveLength(0);
    expect(inboundRunCalled()).toBe(false);
  });

  it("a Confirm button click re-dispatches the original text WITHOUT re-gating", async () => {
    const client = makeClient();
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(
      dmPayload({ message: "__cliq_confirm__ drop the prod database" }),
    )!;
    expect(parsed.confirmAction).toBe("confirm");
    expect(parsed.text).toBe("drop the prod database");
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: confirmAccount,
      parsed,
      client,
    });
    // The agent turn ran (no re-prompt loop); the thinking card flow posted
    // a modern-inline card (NOT a prompt card).
    expect(inboundRunCalled()).toBe(true);
    expect(client.cardSends.some((c) => c.theme === "prompt")).toBe(false);
    expect(client.cardSends.some((c) => c.theme === "modern-inline")).toBe(true);
  });

  it("does not gate when thinking.mode is not card (confirm is a no-op)", async () => {
    const client = makeClient();
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "delete everything" }))!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", confirm: "always" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed,
      client,
    });
    expect(client.cardSends.some((c) => c.theme === "prompt")).toBe(false);
    expect(inboundRunCalled()).toBe(true);
  });

  it("gates every turn when confirm is always (even benign text)", async () => {
    const client = makeClient();
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "hello there" }))!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…", confirm: "always" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed,
      client,
    });
    expect(client.cardSends).toHaveLength(1);
    expect(client.cardSends[0].theme).toBe("prompt");
    expect(inboundRunCalled()).toBe(false);
  });

  it("does not gate an abort intent even when confirm is always", async () => {
    const client = makeClient();
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "stop" }))!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…", confirm: "always" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed,
      client,
    });
    // Abort intents skip the gate (no prompt card); the dispatch proceeded.
    expect(client.cardSends.some((c) => c.theme === "prompt")).toBe(false);
    expect(inboundRunCalled()).toBe(true);
  });

  it("swallows a failed confirm-card post and falls through to dispatch", async () => {
    const client = makeClient({ sendCardFails: true });
    const { runtime, inboundRunCalled } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "delete everything" }))!;
    let reported = false;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: confirmAccount,
      parsed,
      client,
      onError: () => {
        reported = true;
      },
    });
    // The prompt post failed → reported + the agent turn ran (best-effort).
    expect(reported).toBe(true);
    expect(inboundRunCalled()).toBe(true);
  });

  it("honors custom confirmText / labels / cancelledText", async () => {
    const client = makeClient();
    const { runtime } = runtimeTracking("the reply");
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "delete the table" }))!;
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: {
          mode: "card",
          text: "Generating…",
          confirm: "sensitive",
          confirmText: "Really?",
          confirmLabel: "Yes",
          cancelLabel: "No",
          cancelledText: "Nope.",
        },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed,
      client,
    });
    expect(client.cardSends[0].text).toBe("Really?");
    const buttons = client.cardSends[0].buttons as Array<{ label: string }>;
    expect(buttons[0].label).toBe("Yes");
    expect(buttons[1].label).toBe("No");
  });
});

describe("dispatchCliqInbound — thinking placeholder cleanup on no reply", () => {
  // A runtime whose `inbound.run` resolves the turn but never calls
  // `delivery.deliver` — simulating an agent turn that produced no reply
  // (turn threw upstream, or the dispatcher flushed zero blocks).
  function mockRuntimeNoReply(): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            // Resolve the turn (exercises the same path the SDK walks) but
            // never invoke its `delivery.deliver` → placeholder untouched.
            adapter.resolveTurn({}, {}, {});
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function mockRuntimeSkipped(reason: string): CliqRuntime {
    const runtime = mockRuntimeNoReply();
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      adapter.resolveTurn({}, {}, {});
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        processedOutcome: { outcome: "skipped", reason },
        dispatchResult: { queuedFinal: false, counts: {} },
      };
    };
    return runtime;
  }

  /**
   * A runtime whose turn answers through the `message` TOOL instead of the
   * reply-delivery path: no `deliver` call, but a real outbound send lands in
   * the same conversation (issue #240).
   */
  function mockRuntimeToolOnlyReply(send: () => Promise<unknown>): CliqRuntime {
    const runtime = mockRuntimeNoReply();
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      adapter.resolveTurn({}, {}, {});
      // The agent's visible output goes out through the message tool.
      await send();
    };
    return runtime;
  }

  function mockRuntimeSkippedCoreShape(): CliqRuntime {
    const runtime = mockRuntimeNoReply();
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      adapter.resolveTurn({}, {}, {});
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        ctxPayload: { MessageSid: "syn:218032c6811d5e22" },
        routeSessionKey: "agent:main:cliq:direct:dm:20109326911",
        dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
      };
    };
    return runtime;
  }

  // A runtime that drives a single canned reply through `delivery.deliver`
  // (mirrors the buffered block dispatcher flushing one final block).
  function mockRuntimeWithReply(replyText: string): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
              delivery: {
                deliver: (payload: { text?: string }) => Promise<void>;
                onError: (err: unknown, info: { kind: string }) => void;
              };
            };
            try {
              await turn.delivery.deliver({ text: replyText });
            } catch (err) {
              turn.delivery.onError(err, { kind: "deliver" });
            }
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function makeMockClient(opts: {
    placeholderChatId?: string;
    editFails?: boolean;
    channelChatId?: string;
  } = {}) {
    const sends: { to: string; text: string; isDm?: boolean }[] = [];
    const cardSends: {
      to: string;
      text?: string;
      isDm?: boolean;
      theme?: string;
    }[] = [];
    const edits: { chatId: string; messageId: string; text: string }[] = [];
    const deletes: { chatId: string; messageId: string }[] = [];
    const client = {
      sends,
      cardSends,
      edits,
      deletes,
      sendMessage: vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
        sends.push(o);
        return o.isDm
          ? { messageId: "ph-1", chatId: opts.placeholderChatId ?? `chat-${o.to}` }
          : { messageId: "ph-1" };
      }),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async (o: {
        to: string;
        text?: string;
        isDm?: boolean;
        theme?: string;
      }) => {
        cardSends.push(o);
        return o.isDm
          ? { messageId: "card-1", chatId: opts.placeholderChatId ?? `chat-${o.to}` }
          : { messageId: "card-1" };
      }),
      editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => {
        edits.push(o);
        if (opts.editFails) throw new Error("edit rejected");
        return { messageId: o.messageId, chatId: o.chatId };
      }),
      resolveChannelChatId: vi.fn(async () => opts.channelChatId ?? undefined),
      listChatMessages: vi.fn(async () => []),
      deleteMessage: vi.fn(async (o: { chatId: string; messageId: string }) => {
        deletes.push(o);
        return true;
      }),
      downloadAttachment: vi.fn(async () => {
        throw new Error("download attachment not mocked");
      }),
    };
    return client;
  }

  it.each(["steer", "followup", true] as const)(
    "deletes the placeholder for deferred admission %s on a directed DM (#337)",
    async (marker) => {
      const client = makeMockClient({ placeholderChatId: "chat-u1" });
      const parsed = parseCliqWebhookPayload(dmPayload({ eventId: `deferred-${marker}` }));
      const runtime = mockRuntimeNoReply();
      runtime.channel.inbound.run = async (params) => {
        const adapter = (params as unknown as {
          adapter: { resolveTurn: (...args: unknown[]) => unknown };
        }).adapter;
        adapter.resolveTurn({}, {}, {});
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            queuedFinal: false,
            deferredToActiveRun: marker,
            counts: { tool: 0, block: 0, final: 0 },
          },
        };
      };

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          thinking: { mode: "placeholder", text: "⏳ …", animate: "off" },
          refreshToken: "rt",
          blockStreaming: false,
        }),
        parsed: parsed!,
        client,
      });

      expect(parsed!.messageId).toBe(`evt:deferred-${marker}`);
      expect(client.sends).toHaveLength(1);
      expect(client.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
      expect(client.edits).toHaveLength(0);
    },
  );

  it("registers onQueuedFollowupReplyBatch so a deferred turn keeps its consumer (#351)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload({ eventId: "deferred-callback" }));
    const runtime = mockRuntimeNoReply();
    let captured:
      | { onQueuedFollowupReplyBatch?: (batch: unknown) => Promise<void> }
      | undefined;
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: {
          onQueuedFollowupReplyBatch?: (batch: unknown) => Promise<void>;
        };
      };
      captured = turn.replyOptions;
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: {
          queuedFinal: false,
          deferredToActiveRun: "followup",
          counts: { tool: 0, block: 0, final: 0 },
        },
      };
    };

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "⏳ …", animate: "off" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });

    const callback = captured?.onQueuedFollowupReplyBatch as
      | ((batch: unknown) => Promise<void>) & {
          ownsCompletion?: (channel: string | undefined) => boolean;
        };
    expect(typeof callback).toBe("function");
    expect(callback.ownsCompletion).toBeUndefined();
    const sendsBefore = client.sends.length;
    await callback({
      kind: "queued-followup",
      originatingChannel: "cliq",
      payloads: [{ text: "floor reply" }],
    });
    await callback({
      kind: "queued-followup",
      originatingChannel: "cliq",
      completion: { kind: "progress" },
      payloads: [{ text: "still working" }, { text: "   " }],
    });
    await callback({
      kind: "queued-followup",
      originatingChannel: "cliq",
      completion: { kind: "completed" },
      payloads: [{ text: "deferred reply" }],
    });
    await callback({
      kind: "queued-followup",
      originatingChannel: "webchat",
      payloads: [{ text: "other channel" }],
    });
    await callback({
      kind: "queued-followup",
      originatingChannel: "cliq",
      completion: { kind: "failed", error: "model failed" },
      payloads: [{ text: "rendered failure notice" }],
    });
    expect(client.sends.slice(sendsBefore).map((entry) => entry.text)).toEqual([
      "floor reply",
      "still working",
      "deferred reply",
      "rendered failure notice",
    ]);
    const sendsAfterRenderable = client.sends.length;
    await callback({
      kind: "queued-followup",
      originatingChannel: "cliq",
      completion: { kind: "completed" },
      payloads: [],
    });
    await callback({
      kind: "queued-followup",
      originatingChannel: "cliq",
      completion: { kind: "failed", error: "already routed" },
      payloads: [{ text: "   " }],
    });
    expect(client.sends).toHaveLength(sendsAfterRenderable);
    await expect(callback({
      kind: "queued-followup",
      originatingChannel: "cliq",
      completion: { kind: "progress" },
      payloads: [{ text: "progress failed" }],
    })).resolves.toBeUndefined();
  });

  describe("deliverCliqQueuedFollowupBatch (#351)", () => {
    const collect = () => {
      const calls: { text?: string; final: boolean; kind: string }[] = [];
      const deliver = async (
        payload: { text?: string },
        info: { kind: string; final: boolean },
      ) => {
        calls.push({ text: payload.text, final: info.final, kind: info.kind });
      };
      return { calls, deliver };
    };

    it("treats a batch without completion (2026.8.2 shape) as a single final reply", async () => {
      const { calls, deliver } = collect();
      await deliverCliqQueuedFollowupBatch(
        { originatingChannel: "cliq", payloads: [{ text: "hi" }] },
        deliver,
      );
      expect(calls).toEqual([{ text: "hi", final: true, kind: "final" }]);
    });

    it("maps progress to a non-final block and completed to final", async () => {
      const { calls, deliver } = collect();
      await deliverCliqQueuedFollowupBatch(
        { completion: { kind: "progress" }, payloads: [{ text: "a" }] },
        deliver,
      );
      await deliverCliqQueuedFollowupBatch(
        { completion: { kind: "completed" }, payloads: [{ text: "b" }] },
        deliver,
      );
      expect(calls).toEqual([
        { text: "a", final: false, kind: "block" },
        { text: "b", final: true, kind: "final" },
      ]);
    });

    it("ignores other channels and empty payloads", async () => {
      const { calls, deliver } = collect();
      await deliverCliqQueuedFollowupBatch(
        { originatingChannel: "webchat", payloads: [{ text: "x" }] },
        deliver,
      );
      await deliverCliqQueuedFollowupBatch(
        { completion: { kind: "completed" }, payloads: [{ text: "  " }, {}] },
        deliver,
      );
      expect(calls).toEqual([]);
    });

    it("delivers rendered failed and aborted payloads without inventing an empty notice", async () => {
      const { calls, deliver } = collect();
      await deliverCliqQueuedFollowupBatch(
        { completion: { kind: "failed" }, payloads: [{ text: "model failed" }] },
        deliver,
      );
      await deliverCliqQueuedFollowupBatch(
        { completion: { kind: "aborted" }, payloads: [{ text: "run aborted" }] },
        deliver,
      );
      await deliverCliqQueuedFollowupBatch(
        { completion: { kind: "failed" }, payloads: [] },
        deliver,
      );
      await deliverCliqQueuedFollowupBatch(
        { completion: { kind: "aborted" }, payloads: [{ text: "   " }] },
        deliver,
      );
      await deliverCliqQueuedFollowupBatch(
        { completion: { kind: "completed" }, payloads: [] },
        deliver,
      );
      expect(calls).toEqual([
        { text: "model failed", final: true, kind: "final" },
        { text: "run aborted", final: true, kind: "final" },
      ]);
    });
  });

  describe("cliqThinkingAbortSignal (#351)", () => {
    it("returns undefined without any signal", () => {
      expect(cliqThinkingAbortSignal(undefined, undefined)).toBeUndefined();
    });

    it("uses the single signal that is present", () => {
      const accountSignal = new AbortController();
      const claim = new AbortController();
      expect(cliqThinkingAbortSignal(accountSignal.signal, undefined)).toBe(accountSignal.signal);
      expect(cliqThinkingAbortSignal(undefined, claim.signal)).toBe(claim.signal);
    });

    it("aborts when either the account or the claim signal aborts", () => {
      const accountFirst = new AbortController();
      const claimFirst = new AbortController();
      const viaAccount = cliqThinkingAbortSignal(accountFirst.signal, new AbortController().signal)!;
      const viaClaim = cliqThinkingAbortSignal(new AbortController().signal, claimFirst.signal)!;
      expect(viaAccount.aborted).toBe(false);
      expect(viaClaim.aborted).toBe(false);
      accountFirst.abort();
      claimFirst.abort();
      expect(viaAccount.aborted).toBe(true);
      expect(viaClaim.aborted).toBe(true);
    });
  });

  it("does not start the thinking animation when the account is already aborted (#351)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload({ eventId: "aborted-account" }));
    const runtime = mockRuntimeNoReply();
    const accountSignal = new AbortController();
    accountSignal.abort();
    let sawSignal: AbortSignal | undefined;
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions?: { turnAdoptionLifecycle?: { abortSignal?: AbortSignal } };
      };
      sawSignal = turn.replyOptions?.turnAdoptionLifecycle?.abortSignal;
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: {
          queuedFinal: false,
          counts: { tool: 0, block: 0, final: 0 },
        },
      };
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "⏳ …", animate: "dots" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
      accountAbortSignal: accountSignal.signal,
    });
    expect(sawSignal).toBeUndefined();
    expect(client.edits.filter((entry) => entry.text !== "⚠️ Couldn't process that message.")).toHaveLength(0);
  });

  it("aborts a pending live-edit throttle timer when accountAbortSignal aborts (#351)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload({ eventId: "abort-live-edit" }));
    const runtime = mockRuntimeNoReply();
    const accountSignal = new AbortController();
    let deliverDurationMs = 0;
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        delivery: {
          deliver: (payload: { text?: string }, info?: { kind?: string; final?: boolean }) => Promise<void>;
        };
      };
      await turn.delivery.deliver({ text: "first block" }, { kind: "block", final: false });
      const startedAt = Date.now();
      const second = turn.delivery.deliver({ text: "second block" }, { kind: "block", final: false });
      await new Promise((resolve) => setTimeout(resolve, 20));
      accountSignal.abort();
      await second;
      deliverDurationMs = Date.now() - startedAt;
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: {
          queuedFinal: false,
          counts: { tool: 0, block: 1, final: 0 },
        },
      };
    };
    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "off", text: "⏳ …" },
        refreshToken: "rt",
        blockStreaming: true,
        streamingMinEditIntervalMs: 5_000,
      }),
      parsed: parsed!,
      client,
      accountAbortSignal: accountSignal.signal,
    });
    expect(deliverDurationMs).toBeLessThan(1_000);
    expect(client.sends).toHaveLength(1);
    expect(client.edits).toHaveLength(0);
  });

  it.each([false, null, "unexpected"])(
    "shows the failure notice for a non-deferred marker %s on a directed DM (#337)",
    async (marker) => {
      const client = makeMockClient({ placeholderChatId: "chat-u1" });
      const parsed = parseCliqWebhookPayload(dmPayload({ eventId: `not-deferred-${marker}` }));
      const runtime = mockRuntimeNoReply();
      runtime.channel.inbound.run = async (params) => {
        const adapter = (params as unknown as {
          adapter: { resolveTurn: (...args: unknown[]) => unknown };
        }).adapter;
        adapter.resolveTurn({}, {}, {});
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            queuedFinal: false,
            deferredToActiveRun: marker,
            counts: { tool: 0, block: 0, final: 0 },
          },
        };
      };

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          thinking: { mode: "placeholder", text: "⏳ …", animate: "off" },
          refreshToken: "rt",
          blockStreaming: false,
        }),
        parsed: parsed!,
        client,
      });

      expect(client.sends).toHaveLength(1);
      expect(client.deletes).toHaveLength(0);
      expect(client.edits.map((entry) => entry.text)).toEqual(["⚠️ Couldn't process that message."]);
    },
  );

  it("deletes an active placeholder when Core returns a zero-count skip without processedOutcome (issue #204)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeSkippedCoreShape(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "⏳ …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.edits).toHaveLength(0);
    expect(client.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(
      client.edits.some((e) => e.text === "⚠️ Couldn't process that message."),
    ).toBe(false);
  });

  it("still shows the failure notice for a genuine no-reply evt: turn (issue #204)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      message: "/new",
      eventId: "evt-no-reply",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    } as CliqWebhookPayload);
    await dispatchCliqInbound({
      runtime: mockRuntimeSkippedCoreShape(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "⏳ …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(parsed!.messageId).toBe("evt:evt-no-reply");
    expect(client.sends).toHaveLength(1);
    expect(client.deletes).toHaveLength(0);
    expect(client.edits[0].text).toBe("⚠️ Couldn't process that message.");
  });

  it("deletes an active placeholder when the runtime skips a duplicate", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeSkipped("duplicate"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(1);
    expect(client.edits).toHaveLength(0);
    expect(client.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
  });

  it("does nothing when the runtime skips a duplicate without a placeholder", async () => {
    const client = makeMockClient();
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeSkipped("duplicate"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account(),
      parsed: parsed!,
      client,
    });
    expect(client.sends).toHaveLength(0);
    expect(client.edits).toHaveLength(0);
    expect(client.deletes).toHaveLength(0);
  });

  it("ignores tiny onPartialReply snapshots so the thinking placeholder is preserved (issue #203)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const thinkingAccount = account({
      thinking: { mode: "placeholder", text: "⏳ …" },
      refreshToken: "rt",
      blockStreaming: true,
      streaming: { mode: "partial", progress: {} },
    });
    const cfg = {
      channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } },
    } as never;

    const runtime = mockRuntimeNoReply();
    runtime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        replyOptions: { onPartialReply?: (payload: { text?: string }) => Promise<void> | void };
        delivery: { deliver: (payload: { text?: string }, info?: { final?: boolean }) => Promise<void> };
      };
      // Send a 1-character snapshot (as observed live on Mara), then a 2-char snapshot.
      await turn.replyOptions.onPartialReply?.({ text: "1" });
      await turn.replyOptions.onPartialReply?.({ text: "12" });
      expect(client.edits).toHaveLength(0);
      // Then deliver the full final answer.
      await turn.delivery.deliver({ text: "The final answer with full content." }, { final: true });
    };

    await dispatchCliqInbound({
      runtime,
      cfg,
      account: thinkingAccount,
      parsed: parsed!,
      client,
    });

    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("⏳ …");
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].text).toBe("The final answer with full content.");
  });

  it("posts no placeholder for a redelivery while an equivalent turn is in flight (issue #123)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    expect(parsed!.messageId).toMatch(/^syn:/);
    const thinkingAccount = account({
      thinking: { mode: "placeholder", text: "💭 …" },
      refreshToken: "rt",
      blockStreaming: false,
    });
    const cfg = {
      channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } },
    } as never;

    let releaseOriginal: (() => void) | undefined;
    const originalRuntime = mockRuntimeNoReply();
    originalRuntime.channel.inbound.run = async (params) => {
      const adapter = (params as unknown as {
        adapter: { resolveTurn: (...args: unknown[]) => unknown };
      }).adapter;
      const turn = adapter.resolveTurn({}, {}, {}) as unknown as {
        delivery: { deliver: (payload: { text?: string }) => Promise<void> };
      };
      await new Promise<void>((resolve) => {
        releaseOriginal = resolve;
      });
      await turn.delivery.deliver({ text: "the real reply" });
    };

    const originalTurn = dispatchCliqInbound({
      runtime: originalRuntime,
      cfg,
      account: thinkingAccount,
      parsed: parsed!,
      client,
    });
    await vi.waitFor(() => expect(client.sends).toHaveLength(1));

    await dispatchCliqInbound({
      runtime: mockRuntimeSkipped("duplicate"),
      cfg,
      account: thinkingAccount,
      parsed: parseCliqWebhookPayload(dmPayload())!,
      client,
    });

    expect(client.sends).toHaveLength(1);
    expect(client.deletes).toHaveLength(0);
    expect(
      client.edits.some((e) => e.text === "⚠️ Couldn't process that message."),
    ).toBe(false);

    releaseOriginal?.();
    await originalTurn;

    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].text).toBe("the real reply");
  });

  it("removes a redelivery placeholder when the runtime reports a session conflict (operator evidence)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    const thinkingAccount = account({
      thinking: { mode: "placeholder", text: "💭 …" },
      refreshToken: "rt",
      blockStreaming: false,
    });
    const cfg = {
      channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } },
    } as never;

    let releaseOriginal: (() => void) | undefined;
    const originalRuntime = mockRuntimeNoReply();
    originalRuntime.channel.inbound.run = async () => {
      await new Promise<void>((resolve) => {
        releaseOriginal = resolve;
      });
    };
    const originalTurn = dispatchCliqInbound({
      runtime: originalRuntime,
      cfg,
      account: thinkingAccount,
      parsed: parsed!,
      client,
    });
    await vi.waitFor(() => expect(client.sends).toHaveLength(1));

    const conflictRuntime = mockRuntimeNoReply();
    conflictRuntime.channel.inbound.run = async () => {
      throw new Error("reply session initialization conflicted");
    };
    await expect(
      dispatchCliqInbound({
        runtime: conflictRuntime,
        cfg,
        account: thinkingAccount,
        parsed: parseCliqWebhookPayload(dmPayload())!,
        client,
      }),
    ).resolves.toBeUndefined();

    expect(client.sends).toHaveLength(1);
    expect(client.deletes).toHaveLength(0);
    expect(
      client.edits.some((e) => e.text === "⚠️ Couldn't process that message."),
    ).toBe(false);

    releaseOriginal?.();
    await originalTurn;
    expect(client.edits[0].text).toBe("⚠️ Couldn't process that message.");
  });

  it("edits the untouched placeholder to a default notice when no reply is produced (no failureText) (issue #88)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeNoReply(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Placeholder posted, never edited → edited to default notice on turn end.
    // (Zoho rejects DELETE for bot messages with HTTP 400, so we always edit.)
    expect(client.sends).toHaveLength(1);
    expect(client.sends[0].text).toBe("💭 …");
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].messageId).toBe("ph-1");
    expect(client.edits[0].text).toBe("⚠️ Couldn't process that message.");
    expect(client.deletes).toHaveLength(0);
  });

  it("edits the untouched placeholder to failureText when no reply is produced", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeNoReply(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", failureText: "⚠️ No reply generated." },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Placeholder posted, never edited into a reply → edited to failureText.
    expect(client.sends).toHaveLength(1);
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].messageId).toBe("ph-1");
    expect(client.edits[0].text).toBe("⚠️ No reply generated.");
    expect(client.deletes).toHaveLength(0);
  });

  it("deletes the placeholder instead of showing a failure notice when the turn answered through the message tool (issue #240)", async () => {
    const { notifyCliqToolSend } = await import("./activity.js");
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeToolOnlyReply(async () => {
        // The message tool delivers the visible answer itself and reports it.
        await client.sendMessage({ to: "u1", text: "die Antwort", isDm: true });
        notifyCliqToolSend({ accountId: null, to: "u1", isDm: true });
      }),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "\ud83d\udcad \u2026", failureText: "\u26a0\ufe0f No reply generated." },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Regression for #240: the user was answered, so no error bubble.
    expect(
      client.edits.some((e) => e.text === "\u26a0\ufe0f No reply generated."),
    ).toBe(false);
    // The now-redundant placeholder is removed instead.
    expect(client.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
  });

  it("still shows the failure notice when a tool send went to a different conversation (issue #240)", async () => {
    const { notifyCliqToolSend } = await import("./activity.js");
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeToolOnlyReply(async () => {
        // A send to an unrelated chat must not count as answering this turn.
        notifyCliqToolSend({ accountId: null, to: "someone-else", isDm: true });
      }),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "\ud83d\udcad \u2026", failureText: "\u26a0\ufe0f No reply generated." },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].text).toBe("\u26a0\ufe0f No reply generated.");
  });

  it("does not treat the plugin's own placeholder send as an answer (issue #240)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      // No deliver, no tool send — only the placeholder the plugin posted
      // itself. That must still produce the failure notice.
      runtime: mockRuntimeNoReply(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "\ud83d\udcad \u2026", failureText: "\u26a0\ufe0f No reply generated." },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].text).toBe("\u26a0\ufe0f No reply generated.");
    expect(client.deletes).toHaveLength(0);
  });

  it("deletes placeholder and re-sends when cleanup edit fails (issue #91)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1", editFails: true });
    const onError = vi.fn();
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeNoReply(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", failureText: "⚠️ No reply generated." },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
      onError,
    });
    // Edit attempted (failureText), rejected → live-edit deliver falls back
    // to delete + fresh send. The error is caught internally by the deliver
    // function (not reported via onError) — the user sees the failure notice
    // as a fresh message instead of a lingering placeholder.
    expect(client.edits).toHaveLength(1);
    expect(client.deletes).toHaveLength(1);
    expect(client.deletes[0].messageId).toBe("ph-1");
    // Fresh send with the failure text (the placeholder was deleted).
    expect(client.sends).toHaveLength(2);
    expect(client.sends[1].text).toBe("⚠️ No reply generated.");
    // The error is caught inside the live-edit deliver, not propagated to onError.
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not clean up when a reply was produced (placeholder consumed)", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeWithReply("the reply"),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", failureText: "⚠️ No reply generated." },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Reply produced → placeholder edited into the reply; no cleanup delete.
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].text).toBe("the reply");
    expect(client.deletes).toHaveLength(0);
  });

  it("cleans up the placeholder even when inbound.run throws", async () => {
    const runtime = mockRuntimeNoReply();
    // Make inbound.run throw after resolving the turn.
    (runtime.channel.inbound as unknown as { run: unknown }).run = vi.fn(async () => {
      throw new Error("agent turn crashed");
    });
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await expect(
      dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          thinking: { mode: "placeholder", text: "💭 …" },
          refreshToken: "rt",
          blockStreaming: false,
        }),
        parsed: parsed!,
        client,
      }),
    ).rejects.toThrow("agent turn crashed");
    // The throw propagated, but the finally still edited the stray placeholder.
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].messageId).toBe("ph-1");
    expect(client.edits[0].text).toBe("⚠️ Couldn't process that message.");
    expect(client.deletes).toHaveLength(0);
  });

  it("uses the inbound group chat id when cleaning up a channel placeholder", async () => {
    const client = makeMockClient({ channelChatId: "CT_dev_team" });
    const parsed = parseCliqWebhookPayload(groupPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeNoReply(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    expect(client.resolveChannelChatId).not.toHaveBeenCalled();
    expect(client.edits).toHaveLength(1);
    expect(client.edits[0].chatId).toBe("CT_channel_chat");
    expect(client.edits[0].messageId).toBe("ph-1");
    expect(client.deletes).toHaveLength(0);
  });

  it("card mode: deletes the untouched status card when no reply is produced", async () => {
    const client = makeMockClient({ placeholderChatId: "chat-u1" });
    const parsed = parseCliqWebhookPayload(dmPayload());
    await dispatchCliqInbound({
      runtime: mockRuntimeNoReply(),
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…" },
        refreshToken: "rt",
        blockStreaming: false,
      }),
      parsed: parsed!,
      client,
    });
    // Card posted (with the "thinking" phase title), transitioned to the
    // "generating" phase title, never edited into a reply → edited to notice.
    expect(client.cardSends).toHaveLength(1);
    expect(client.edits).toHaveLength(2);
    expect(client.edits[0].text).toBe("Generating…");
    expect(client.edits[1].text).toBe("⚠️ Couldn't process that message.");
    expect(client.edits[1].messageId).toBe("card-1");
    expect(client.deletes).toHaveLength(0);
  });
});

describe("parseCliqWebhookPayload — pairing approval sentinel (Phase 3, sub-part b)", () => {  it("parses an approve sentinel + code into pairingAction", () => {
    const parsed = parseCliqWebhookPayload(
      dmPayload({ message: "__cliq_pairing_approve__ ABC123" }),
    )!;
    expect(parsed.pairingAction).toEqual({ kind: "approve", code: "ABC123" });
    // text stripped of the sentinel + code
    expect(parsed.text).toBe("");
  });
  it("parses a deny sentinel + code into pairingAction", () => {
    const parsed = parseCliqWebhookPayload(
      dmPayload({ message: "__cliq_pairing_deny__ XYZ" }),
    )!;
    expect(parsed.pairingAction).toEqual({ kind: "deny", code: "XYZ" });
  });
  it("uppercases the recovered code", () => {
    const parsed = parseCliqWebhookPayload(
      dmPayload({ message: "__cliq_pairing_approve__ abc" }),
    )!;
    expect(parsed.pairingAction?.code).toBe("ABC");
  });
  it("leaves pairingAction undefined for an ordinary message", () => {
    const parsed = parseCliqWebhookPayload(dmPayload({ message: "hello" }))!;
    expect(parsed.pairingAction).toBeUndefined();
  });
  it("a pairing sentinel does not collide with the confirm sentinel", () => {
    const parsed = parseCliqWebhookPayload(
      dmPayload({ message: "__cliq_pairing_approve__ CODE1" }),
    )!;
    expect(parsed.confirmAction).toBeUndefined();
    expect(parsed.pairingAction?.kind).toBe("approve");
  });
});

describe("isCliqSessionConflictError (issue #84)", () => {
  it("matches the SDK reply-session-init-conflict error message", () => {
    expect(
      isCliqSessionConflictError(
        new Error("reply session initialization conflicted for agent:martin:cliq:direct:dm:20000000001"),
      ),
    ).toBe(true);
  });

  it("matches a wrapped error string", () => {
    expect(isCliqSessionConflictError("Reply session initialization conflicted")).toBe(true);
  });

  it("does not match an unrelated error", () => {
    expect(isCliqSessionConflictError(new Error("api down"))).toBe(false);
    expect(isCliqSessionConflictError("dispatch failed")).toBe(false);
  });
});

describe("dispatchCliqInbound — complete streaming turns (issue #210)", () => {
  type ClientCall =
    | { op: "send"; messageId: string; to: string; text: string; isDm?: boolean }
    | { op: "edit"; messageId: string; chatId: string; text: string; accepted: boolean }
    | { op: "delete"; messageId: string; chatId: string; accepted: boolean }
    | { op: "card"; messageId: string; to: string; text?: string; isDm?: boolean };

  type ScriptedTurn = {
    replyOptions?: GetReplyOptions;
    delivery: {
      deliver: (
        payload: { text?: string; mediaUrl?: string; channelData?: unknown },
        info?: { kind?: string; final?: boolean },
      ) => Promise<void>;
      onError: (err: unknown, info: { kind: string }) => void;
    };
  };

  function makeCompleteTurnClient(opts: {
    placeholderChatId?: string;
    channelChatId?: string;
    failEdit?: (call: { messageId: string; chatId: string; text: string; attempt: number }) => boolean;
    failDelete?: boolean;
    failSend?: boolean;
  } = {}) {
    let nextId = 1;
    const calls: ClientCall[] = [];
    const visible = new Map<string, { text: string; deleted: boolean }>();
    let editAttempts = 0;

    const recordVisibleSend = (messageId: string, text: string) => {
      visible.set(messageId, { text, deleted: false });
    };

    const client = {
      calls,
      visible,
      sendMessage: vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
        if (opts.failSend) throw new Error("send rejected");
        const messageId = `m${nextId++}`;
        calls.push({ op: "send", messageId, to: o.to, text: o.text, isDm: o.isDm });
        recordVisibleSend(messageId, o.text);
        return o.isDm
          ? { messageId, chatId: opts.placeholderChatId ?? `chat-${o.to}` }
          : { messageId };
      }),
      sendMediaMessage: vi.fn(async () => ({ messageId: "media-1" })),
      sendCard: vi.fn(async (o: { to: string; text?: string; isDm?: boolean; theme?: string }) => {
        if (opts.failSend) throw new Error("send rejected");
        const messageId = `card-${nextId++}`;
        calls.push({ op: "card", messageId, to: o.to, text: o.text, isDm: o.isDm });
        recordVisibleSend(messageId, o.text ?? "[card]");
        return o.isDm
          ? { messageId, chatId: opts.placeholderChatId ?? `chat-${o.to}` }
          : { messageId };
      }),
      editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => {
        editAttempts++;
        const shouldFail = opts.failEdit?.({
          messageId: o.messageId,
          chatId: o.chatId,
          text: o.text,
          attempt: editAttempts,
        }) ?? false;
        if (shouldFail) {
          calls.push({ op: "edit", messageId: o.messageId, chatId: o.chatId, text: o.text, accepted: false });
          throw new Error("edit rejected");
        }
        calls.push({ op: "edit", messageId: o.messageId, chatId: o.chatId, text: o.text, accepted: true });
        visible.set(o.messageId, { text: o.text, deleted: false });
        return { messageId: o.messageId, chatId: o.chatId };
      }),
      deleteMessage: vi.fn(async (o: { chatId: string; messageId: string }) => {
        if (opts.failDelete) {
          calls.push({ op: "delete", messageId: o.messageId, chatId: o.chatId, accepted: false });
          throw new Error("delete rejected");
        }
        calls.push({ op: "delete", messageId: o.messageId, chatId: o.chatId, accepted: true });
        const existing = visible.get(o.messageId);
        if (existing) {
          existing.deleted = true;
        } else {
          visible.set(o.messageId, { text: "", deleted: true });
        }
        return true;
      }),
      resolveChannelChatId: vi.fn(async () => opts.channelChatId ?? undefined),
      listChatMessages: vi.fn(async () => []),
      downloadAttachment: vi.fn(async () => {
        throw new Error("download attachment not mocked");
      }),
    };
    return client;
  }

  function makeScriptedRuntime(
    runner: (turn: ScriptedTurn) => Promise<unknown>,
  ): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as ScriptedTurn;
            return await runner(turn);
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  function visibleNonDeletedEntries(client: ReturnType<typeof makeCompleteTurnClient>) {
    return [...client.visible.entries()]
      .filter(([, value]) => !value.deleted)
      .map(([id, value]) => ({ id, text: value.text }));
  }

  it("runs tool progress without onPartialReply and finalizes one message", async () => {
    vi.useFakeTimers();
    try {
      const client = makeCompleteTurnClient({ placeholderChatId: "chat-u1" });
      let exposedOptions: GetReplyOptions | undefined;
      const runtime = makeScriptedRuntime(async (turn) => {
        exposedOptions = turn.replyOptions;
        expect(turn.replyOptions?.onPartialReply).toBeUndefined();
        expect(turn.replyOptions?.suppressDefaultToolProgressMessages).toBe(true);
        expect(turn.replyOptions?.preserveProgressCallbackStartOrder).toBe(true);

        await turn.replyOptions?.onToolStart?.({
          name: "read",
          args: { path: "docs.md" },
        });
        await turn.replyOptions?.onItemEvent?.({
          kind: "preamble",
          progressText: "Checking the docs",
        });
        await turn.replyOptions?.onToolStart?.({
          name: "exec",
          args: { command: "npm test" },
        });

        await vi.advanceTimersByTimeAsync(1_500);

        const acceptedProgressEdits = client.calls.filter(
          (c): c is Extract<ClientCall, { op: "edit" }> =>
            c.op === "edit" && c.accepted && c.text.includes("Checking the docs"),
        );
        expect(acceptedProgressEdits.length).toBeGreaterThanOrEqual(1);

        if (!turn.replyOptions?.suppressDefaultToolProgressMessages) {
          await turn.delivery.deliver({ text: "standalone tool progress" }, { kind: "tool" });
        }

        await turn.delivery.deliver(
          { text: "Everything passed cleanly." },
          { final: true },
        );
      });

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
          refreshToken: "rt",
          blockStreaming: true,
          streaming: { mode: "progress", progress: {} },
          streamingMinEditIntervalMs: 0,
        }),
        parsed: parseCliqWebhookPayload(dmPayload())!,
        client,
      });

      expect(exposedOptions?.onPartialReply).toBeUndefined();
      expect(client.calls.filter((c) => c.op === "send")).toHaveLength(1);
      const sends = client.calls.filter((c): c is Extract<ClientCall, { op: "send" }> => c.op === "send");
      expect(sends[0]).toMatchObject({ messageId: "m1", text: "💭 …" });

      const edits = client.calls.filter((c): c is Extract<ClientCall, { op: "edit" }> => c.op === "edit");
      expect(edits.length).toBeGreaterThanOrEqual(2);
      expect(edits.every((e) => e.messageId === "m1" && e.accepted)).toBe(true);
      expect(edits.at(-1)?.text).toBe("Everything passed cleanly.");
      expect(client.calls.filter((c) => c.op === "delete")).toHaveLength(0);

      const remaining = visibleNonDeletedEntries(client);
      expect(remaining).toEqual([{ id: "m1", text: "Everything passed cleanly." }]);
      expect(remaining.some((entry) => /Checking the docs|Working|standalone tool progress/.test(entry.text))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not flash progress for a fast plain turn", async () => {
    vi.useFakeTimers();
    try {
      const client = makeCompleteTurnClient({ placeholderChatId: "chat-u1" });
      const runtime = makeScriptedRuntime(async (turn) => {
        await turn.replyOptions?.onToolStart?.({ name: "read" });
        await turn.delivery.deliver({ text: "Instant final answer" }, { final: true });
        await vi.advanceTimersByTimeAsync(2_000);
      });

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          thinking: { mode: "off", text: "" },
          refreshToken: "rt",
          blockStreaming: true,
          streaming: { mode: "progress", progress: {} },
          streamingMinEditIntervalMs: 0,
        }),
        parsed: parseCliqWebhookPayload(dmPayload())!,
        client,
      });

      expect(client.calls).toEqual([
        { op: "send", messageId: "m1", to: "u1", text: "Instant final answer", isDm: true },
      ]);
      expect(visibleNonDeletedEntries(client)).toEqual([
        { id: "m1", text: "Instant final answer" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces and truncates plan/tool lines", async () => {
    const client = makeCompleteTurnClient({ placeholderChatId: "chat-u1" });
    const runtime = makeScriptedRuntime(async (turn) => {
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Initial plan",
        steps: [
          { step: "Read documentation carefully", status: "in_progress" },
          { step: "Run tests", status: "pending" },
        ],
      });

      await turn.replyOptions?.onItemEvent?.({
        itemId: "item-1",
        kind: "tool",
        name: "read",
        progressText: "Reading very long source documentation filepath for inspection",
      });

      const itemEdits = client.calls.filter(
        (c): c is Extract<ClientCall, { op: "edit" }> => c.op === "edit" && c.accepted,
      );
      const firstItemEdit = itemEdits[itemEdits.length - 1];
      expect(firstItemEdit?.text).toContain("…");

      await turn.replyOptions?.onItemEvent?.({
        itemId: "item-1",
        kind: "preamble",
        progressText: "Reading updated shorter path",
      });

      const replacementEdits = client.calls.filter(
        (c): c is Extract<ClientCall, { op: "edit" }> => c.op === "edit" && c.accepted,
      );
      const replacementEdit = replacementEdits[replacementEdits.length - 1];
      expect(replacementEdit?.text).not.toContain(
        "Reading very long source documentation filepath for inspection",
      );
      expect(replacementEdit?.text).toContain("Reading updated shorter path");

      await turn.replyOptions?.onItemEvent?.({
        itemId: "item-2",
        kind: "tool",
        name: "search",
        progressText: "Searching issues",
      });

      await turn.replyOptions?.onItemEvent?.({
        itemId: "item-3",
        kind: "tool",
        name: "status",
        progressText: "Checking status",
      });

      await turn.replyOptions?.onItemEvent?.({
        itemId: "item-4",
        kind: "tool",
        name: "exec",
        progressText: "Running test suite",
      });

      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Finalizing plan",
        steps: [
          { step: "Read documentation carefully", status: "completed" },
          { step: "Run tests", status: "completed" },
        ],
      });

      const draftEdits = client.calls.filter(
        (c): c is Extract<ClientCall, { op: "edit" }> => c.op === "edit" && c.accepted,
      );
      expect(draftEdits.length).toBeGreaterThanOrEqual(2);
      const latestProgress = draftEdits.at(-1)?.text ?? "";
      expect(latestProgress).not.toContain(
        "Reading very long source documentation filepath for inspection",
      );
      const progressLines = latestProgress.split("\n").filter(Boolean);
      expect(progressLines.at(-1)).toMatch(/^_\d{2}:\d{2}:\d{2}_$/);
      expect(progressLines.slice(0, -1)).toHaveLength(4);
      expect(latestProgress).toContain("✅ Read documentation carefully");
      expect(latestProgress).not.toContain("Initial plan");

      await turn.delivery.deliver({ text: "Plan and tools completed." }, { final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: {
          mode: "progress",
          progress: {
            label: false,
            narration: false,
            maxLines: 3,
            maxLineChars: 30,
          },
        },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parseCliqWebhookPayload(dmPayload())!,
      client,
    });

    const edits = client.calls.filter((c): c is Extract<ClientCall, { op: "edit" }> => c.op === "edit");
    expect(edits.every((e) => e.messageId === "m1" && e.accepted)).toBe(true);
    expect(edits.at(-1)?.text).toBe("Plan and tools completed.");
    expect(visibleNonDeletedEntries(client)).toEqual([
      { id: "m1", text: "Plan and tools completed." },
    ]);
  });

  it("shows approval wait and resumes work on the same message", async () => {
    vi.useFakeTimers();
    try {
      const client = makeCompleteTurnClient({ placeholderChatId: "chat-u1" });
      const runtime = makeScriptedRuntime(async (turn) => {
        await turn.replyOptions?.onApprovalEvent?.({
          phase: "requested",
          status: "pending",
          title: "Command approval requested",
          approvalId: "approval-1",
          command: "deploy --dry-run",
        });

        await vi.advanceTimersByTimeAsync(1_500);

        const approvalEdits = client.calls.filter(
          (c): c is Extract<ClientCall, { op: "edit" }> =>
            c.op === "edit" && c.accepted && c.text.includes("approval requested"),
        );
        expect(approvalEdits.length).toBeGreaterThanOrEqual(1);

        await turn.replyOptions?.onApprovalEvent?.({
          phase: "resolved",
          status: "approved",
          title: "Command approval resolved",
          approvalId: "approval-1",
        });

        await turn.replyOptions?.onCommandOutput?.({
          phase: "end",
          name: "exec",
          toolCallId: "call-1",
          title: "deploy",
          status: "completed",
          exitCode: 0,
        });

        await vi.advanceTimersByTimeAsync(1_500);

        const resumedEdits = client.calls.filter(
          (c): c is Extract<ClientCall, { op: "edit" }> =>
            c.op === "edit" && c.accepted && c.text.includes("deploy"),
        );
        expect(resumedEdits.length).toBeGreaterThanOrEqual(1);

        await turn.delivery.deliver({ text: "Deployment check succeeded." }, { final: true });
      });

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
          refreshToken: "rt",
          blockStreaming: true,
          streaming: { mode: "progress", progress: {} },
          streamingMinEditIntervalMs: 0,
        }),
        parsed: parseCliqWebhookPayload(dmPayload())!,
        client,
      });

      const edits = client.calls.filter((c): c is Extract<ClientCall, { op: "edit" }> => c.op === "edit");
      expect(edits.every((e) => e.messageId === "m1" && e.accepted)).toBe(true);
      expect(edits.at(-1)?.text).toBe("Deployment check succeeded.");
      expect(visibleNonDeletedEntries(client)).toEqual([
        { id: "m1", text: "Deployment check succeeded." },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      outcome: "no_reply",
      run: async (turn: ScriptedTurn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          steps: [{ step: "Researching", status: "in_progress" }],
        });
      },
      expectFailureNotice: true,
      expectMinimalMarker: false,
    },
    {
      outcome: "error",
      run: async (turn: ScriptedTurn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          steps: [{ step: "Researching", status: "in_progress" }],
        });
        throw new Error("fatal turn failure");
      },
      expectFailureNotice: true,
      expectMinimalMarker: false,
    },
    {
      outcome: "cancellation_settled",
      run: async (turn: ScriptedTurn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          steps: [{ step: "Researching", status: "in_progress" }],
        });
        await turn.replyOptions?.onQueuedFollowupSettled?.();
      },
      expectFailureNotice: true,
      expectMinimalMarker: false,
    },
    {
      outcome: "benign_skip",
      run: async (turn: ScriptedTurn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          steps: [{ step: "Researching", status: "in_progress" }],
        });
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          processedOutcome: { outcome: "skipped", reason: "duplicate" },
          dispatchResult: { queuedFinal: false, counts: {} },
        };
      },
      expectFailureNotice: false,
      expectMinimalMarker: true,
    },
  ])(
    "cleans up progress turns for outcome=$outcome",
    async ({ outcome, run, expectFailureNotice, expectMinimalMarker }) => {
      const client = makeCompleteTurnClient({ placeholderChatId: "chat-u1" });
      const runtime = makeScriptedRuntime(run);

      const action = dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
          refreshToken: "rt",
          blockStreaming: true,
          streaming: { mode: "progress", progress: {} },
          streamingMinEditIntervalMs: 0,
        }),
        parsed: parseCliqWebhookPayload(dmPayload())!,
        client,
      });

      if (outcome === "error") {
        await expect(action).rejects.toThrow("fatal turn failure");
      } else {
        await action;
      }

      const visible = visibleNonDeletedEntries(client);
      expect(visible).toHaveLength(1);
      expect(visible[0].id).toBe("m1");
      expect(visible[0].text).not.toContain("Researching");

      if (expectFailureNotice) {
        expect(visible[0].text).toBe("⚠️ Couldn't process that message.");
      }
      if (expectMinimalMarker) {
        expect(visible[0].text).toBe(" ");
      }
    },
  );

  it("falls back cleanly to fresh send + delete when final edit fails", async () => {
    const client = makeCompleteTurnClient({
      placeholderChatId: "chat-u1",
      failEdit: ({ text }) => text === "Final answer after fallback",
    });

    const runtime = makeScriptedRuntime(async (turn) => {
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        steps: [{ step: "Working", status: "in_progress" }],
      });
      await turn.delivery.deliver({ text: "Final answer after fallback" }, { final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parseCliqWebhookPayload(dmPayload())!,
      client,
    });

    expect(client.calls).toEqual([
      { op: "send", messageId: "m1", to: "u1", text: "💭 …", isDm: true },
      expect.objectContaining({ op: "edit", messageId: "m1", accepted: true }),
      { op: "edit", messageId: "m1", chatId: "chat-u1", text: "Final answer after fallback", accepted: false },
      { op: "delete", messageId: "m1", chatId: "chat-u1", accepted: true },
      { op: "send", messageId: "m2", to: "u1", text: "Final answer after fallback", isDm: true },
    ]);

    expect(visibleNonDeletedEntries(client)).toEqual([
      { id: "m2", text: "Final answer after fallback" },
    ]);
  });

  it("reuses the draft for chunk one when the final overflows", async () => {
    const client = makeCompleteTurnClient({ placeholderChatId: "chat-u1" });
    const firstChunk = "A".repeat(5_000);
    const secondChunk = "B".repeat(120);
    const finalContent = `${firstChunk}${secondChunk}`;

    const runtime = makeScriptedRuntime(async (turn) => {
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        steps: [{ step: "Collecting logs", status: "in_progress" }],
      });
      await turn.delivery.deliver({ text: finalContent }, { final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
      }),
      parsed: parseCliqWebhookPayload(dmPayload())!,
      client,
    });

    const nonDeleted = visibleNonDeletedEntries(client);
    expect(nonDeleted).toHaveLength(2);
    expect(nonDeleted[0].id).toBe("m1");
    expect(nonDeleted[0].text).toBe(firstChunk);
    expect(nonDeleted[1].id).toBe("m2");
    expect(nonDeleted[1].text).toBe(secondChunk);
    expect(nonDeleted.map((entry) => entry.text).join("")).toBe(finalContent);
  });

  it.each([
    {
      mode: "progress" as const,
      driveTurn: async (turn: ScriptedTurn) => {
        expect(turn.replyOptions?.onPartialReply).toBeUndefined();
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          steps: [{ step: "Inspecting", status: "in_progress" }],
        });
        await turn.delivery.deliver({ text: "Progress finished." }, { final: true });
      },
      expectVisible: "Progress finished.",
      expectIntermediateEdit: true,
    },
    {
      mode: "partial" as const,
      driveTurn: async (turn: ScriptedTurn) => {
        expect(typeof turn.replyOptions?.onPartialReply).toBe("function");
        await turn.replyOptions?.onPartialReply?.({ text: "Partial draft preview" });
        await turn.delivery.deliver(
          { text: "Partial draft preview\n\nPartial finished." },
          { final: true },
        );
      },
      expectVisible: "Partial draft preview\n\nPartial finished.",
      expectIntermediateEdit: true,
    },
    {
      mode: "block" as const,
      driveTurn: async (turn: ScriptedTurn) => {
        expect(turn.replyOptions?.onPartialReply).toBeUndefined();
        expect(turn.replyOptions?.onToolStart).toBeUndefined();
        await turn.delivery.deliver({ text: "Block chunk 1" });
        await turn.delivery.deliver({ text: "Block finished." }, { final: true });
      },
      expectVisible: "Block chunk 1\n\nBlock finished.",
      expectIntermediateEdit: true,
    },
    {
      mode: "off" as const,
      driveTurn: async (turn: ScriptedTurn) => {
        expect(turn.replyOptions?.onPartialReply).toBeUndefined();
        expect(turn.replyOptions?.onToolStart).toBeUndefined();
        await turn.delivery.deliver({ text: "Off finished." }, { final: true });
      },
      expectVisible: "Off finished.",
      expectIntermediateEdit: false,
    },
  ])(
    "preserves full-lifecycle semantics for mode=$mode",
    async ({ mode, driveTurn, expectVisible, expectIntermediateEdit }) => {
      const client = makeCompleteTurnClient({ placeholderChatId: "chat-u1" });
      const runtime = makeScriptedRuntime(driveTurn);

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: account({
          thinking: { mode: mode === "off" ? "off" : "placeholder", text: "💭 …", animate: "off" },
          refreshToken: "rt",
          blockStreaming: mode !== "off",
          streaming: { mode, progress: {} },
          streamingMinEditIntervalMs: 0,
        }),
        parsed: parseCliqWebhookPayload(dmPayload())!,
        client,
      });

      const edits = client.calls.filter((c): c is Extract<ClientCall, { op: "edit" }> => c.op === "edit");
      if (expectIntermediateEdit) {
        expect(edits.length).toBeGreaterThanOrEqual(1);
      } else {
        expect(edits).toHaveLength(0);
      }

      const visible = visibleNonDeletedEntries(client);
      expect(visible).toHaveLength(1);
      expect(visible[0].text).toBe(expectVisible);
    },
  );

  it.each([
    {
      preview: "on" as const,
      expectedMode: "partial" as const,
      expectPartialCallback: true,
      deliverText: "Preview in flight\n\nResolved for on",
    },
    {
      preview: "off" as const,
      expectedMode: "off" as const,
      expectPartialCallback: false,
      deliverText: "Resolved for off",
    },
  ])(
    "resolves legacy preview=$preview through a complete turn",
    async ({ preview, expectedMode, expectPartialCallback, deliverText }) => {
      const cfg = {
        channels: {
          cliq: {
            clientId: "c",
            clientSecret: "s",
            botId: "b",
            refreshToken: "rt",
            streaming: { preview },
          },
        },
      } as never;
      const resolved = resolveCliqConfig(cfg);
      expect(resolved.streaming.mode).toBe(expectedMode);

      const client = makeCompleteTurnClient({ placeholderChatId: "chat-u1" });
      const runtime = makeScriptedRuntime(async (turn) => {
        if (expectPartialCallback) {
          expect(typeof turn.replyOptions?.onPartialReply).toBe("function");
          await turn.replyOptions?.onPartialReply?.({ text: "Preview in flight" });
        } else {
          expect(turn.replyOptions?.onPartialReply).toBeUndefined();
        }
        await turn.delivery.deliver({ text: deliverText }, { final: true });
      });

      await dispatchCliqInbound({
        runtime,
        cfg,
        account: resolved,
        parsed: parseCliqWebhookPayload(dmPayload())!,
        client,
      });

      expect(visibleNonDeletedEntries(client)).toEqual([
        { id: "m1", text: deliverText },
      ]);
    },
  );
});

describe("rich, edited and unknown non-text messages (#233)", () => {
  const base = {
    handler: "message",
    user: { id: "u-1", name: "Alice" },
    chat: { id: "chat-1", type: "single" },
  };

  it("reads the body from content.text when the message carries no plain text", () => {
    const parsed = parseCliqWebhookPayload({
      ...base,
      message: { id: "m-1", type: "text", content: { text: "aus content.text" } },
    } as never);
    expect(parsed?.text).toBe("aus content.text");
  });

  it("falls back to a bare description body", () => {
    const parsed = parseCliqWebhookPayload({
      ...base,
      description: "beschreibungstext",
    } as never);
    expect(parsed?.text).toBe("beschreibungstext");
  });

  it("dispatches an unknown non-text type as a deterministic placeholder instead of dropping it", () => {
    const parsed = parseCliqWebhookPayload({
      ...base,
      message: { id: "m-2", type: "location" },
    } as never);
    // The old parser returned null here, so the message vanished with no turn.
    expect(parsed).not.toBeNull();
    expect(parsed?.text).toBe("<cliq location message>");
    expect(parsed?.messageType).toBe("location");
  });

  it("keeps a known text/file type free of a placeholder and still returns null without any content", () => {
    expect(parseCliqWebhookPayload({ ...base, message: { id: "m-3", type: "text" } } as never)).toBeNull();
  });

  it("surfaces rich-text, revision and edit markers as safe labels only", () => {
    const parsed = parseCliqWebhookPayload({
      ...base,
      message: {
        id: "m-4",
        text: "bearbeitet",
        rte: [{ some: "markup" }],
        revision: 3,
        is_edited: true,
      },
    } as never);
    expect(parsed?.richText).toBe(true);
    expect(parsed?.revision).toBe("3");
    expect(parsed?.isEdited).toBe(true);
  });

  it("rejects an implausible type label rather than echoing untrusted text", () => {
    const parsed = parseCliqWebhookPayload({
      ...base,
      message: { id: "m-5", type: "a type with spaces", text: "hallo" },
    } as never);
    expect(parsed?.messageType).toBeUndefined();
    expect(parsed?.text).toBe("hallo");
  });

  it("parses an attachment nested under message.content", () => {
    const parsed = parseCliqWebhookPayload({
      ...base,
      message: {
        id: "m-6",
        type: "file",
        content: { file: { id: "f-1", name: "report.pdf", type: "pdf" }, comment: "hier" },
      },
    } as never);
    expect(parsed?.attachments).toHaveLength(1);
    expect(parsed?.attachments[0]?.fileId).toBe("f-1");
    expect(parsed?.text).toBe("hier");
  });
});


describe("unmentioned always-on group turns (issue #283)", () => {
  function unmentionedPayload(
    overrides: Partial<CliqWebhookPayload> = {},
  ): CliqWebhookPayload {
    return {
      handler: "participation",
      operation: "message_sent",
      data: { message: "Hallo alle zusammen im Kanal!" },
      user: { id: "u123", name: "Gregor Sprint" },
      chat: {
        id: "CT_channel_123",
        type: "channel",
        chat_type: "channel",
        channel_unique_name: "gregorfinnitest",
        title: "#GregorFinniTest",
      },
      eventId: "ev-part-1",
      ...overrides,
    } as CliqWebhookPayload;
  }

  function placeholderAccount(): ResolvedCliqAccount {
    return account({
      thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
      refreshToken: "rt",
      blockStreaming: true,
      streaming: { mode: "partial", progress: {} },
    });
  }

  /** Runtime mock that hands the resolved turn (incl. ctxPayload) to the runner. */
  function makeTurnRuntime(
    runner: (turn: {
      ctxPayload: Record<string, unknown>;
      replyOptions?: GetReplyOptions;
      delivery: {
        deliver: (
          payload: { text?: string },
          info?: { kind?: string; final?: boolean },
        ) => Promise<void>;
      };
    }) => Promise<unknown>,
  ): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as {
              ctxPayload: Record<string, unknown>;
              replyOptions?: GetReplyOptions;
              delivery: {
                deliver: (
                  payload: { text?: string },
                  info?: { kind?: string; final?: boolean },
                ) => Promise<void>;
              };
            };
            return await runner(turn);
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  /** Client mock recording every outbound call in order. */
  function makeTurnClient() {
    const calls: Array<{ op: string; messageId: string; text?: string }> = [];
    const visible = new Map<string, { text: string; deleted: boolean }>();
    let nextId = 1;
    const record = (messageId: string, text: string) =>
      visible.set(messageId, { text, deleted: false });
    return {
      calls,
      visible,
      sendMessage: async (o: { to: string; text: string; isDm?: boolean }) => {
        const messageId = `m${nextId++}`;
        calls.push({ op: "send", messageId, text: o.text });
        record(messageId, o.text);
        return o.isDm ? { messageId, chatId: `chat-${o.to}` } : { messageId };
      },
      sendMediaMessage: async () => ({ messageId: "media-1" }),
      sendCard: async (o: { to: string; text?: string; isDm?: boolean }) => {
        const messageId = `c${nextId++}`;
        calls.push({ op: "card", messageId, text: o.text });
        record(messageId, o.text ?? "[card]");
        return o.isDm ? { messageId, chatId: `chat-${o.to}` } : { messageId };
      },
      editMessage: async (o: { chatId: string; messageId: string; text: string }) => {
        calls.push({ op: "edit", messageId: o.messageId, text: o.text });
        record(o.messageId, o.text);
        return { messageId: o.messageId, chatId: o.chatId };
      },
      deleteMessage: async (o: { chatId: string; messageId: string }) => {
        calls.push({ op: "delete", messageId: o.messageId });
        const existing = visible.get(o.messageId);
        if (existing) existing.deleted = true;
        else visible.set(o.messageId, { text: "", deleted: true });
        return true;
      },
      resolveChannelChatId: async () => "CT_resolved",
      listChatMessages: async () => [],
      downloadAttachment: async () => {
        throw new Error("download attachment not mocked");
      },
    };
  }

  function visibleEntries(client: ReturnType<typeof makeTurnClient>) {
    return [...client.visible.entries()]
      .filter(([, value]) => !value.deleted)
      .map(([id, value]) => ({ id, text: value.text }));
  }

  describe("isCliqUnmentionedGroupTurn", () => {
    it("classifies an unmentioned participation group turn as unmentioned", () => {
      const parsed = parseCliqWebhookPayload(unmentionedPayload())!;
      expect(parsed.isGroup).toBe(true);
      expect(parsed.isMention).toBe(false);
      expect(isCliqUnmentionedGroupTurn(parsed, account())).toBe(true);
    });

    it("keeps a DM directed even without a mention", () => {
      const parsed = parseCliqWebhookPayload(dmPayload())!;
      expect(isCliqUnmentionedGroupTurn(parsed, account())).toBe(false);
    });

    it("keeps an explicit group @mention directed", () => {
      const parsed = parseCliqWebhookPayload(groupPayload())!;
      expect(isCliqUnmentionedGroupTurn(parsed, account())).toBe(false);
    });

    it("keeps an implicit reply-to-bot turn directed", () => {
      const parsed = parseCliqWebhookPayload(
        unmentionedPayload({
          data: {
            message: {
              text: "noch eine Frage dazu",
              reply_to: { id: "m-bot", sender: { id: "bot", name: "Bot" } },
            },
          },
        }),
      )!;
      expect(parsed.replyTo?.senderId).toBe("bot");
      expect(isCliqUnmentionedGroupTurn(parsed, account())).toBe(false);
    });

    it.each([
      ["abort intent", "stop"],
      ["confirm-card callback", "__cliq_confirm__ run the approved action"],
    ])("keeps a %s directed", (_label, text) => {
      const parsed = parseCliqWebhookPayload(
        unmentionedPayload({ data: { message: text } }),
      )!;
      expect(isCliqUnmentionedGroupTurn(parsed, account())).toBe(false);
    });

    it("treats unaddressed slash chatter as unmentioned, not as a native command", () => {
      const parsed = parseCliqWebhookPayload(
        unmentionedPayload({ data: { message: "/model sonnet" } }),
      )!;
      expect(isCliqUnmentionedGroupTurn(parsed, account())).toBe(true);
    });
  });

  describe("resolveCliqThinkingUnmentioned / cliqUnmentionedPlaceholderAdmitted (#311)", () => {
    it("defaults to silent and reads the account-level allowlist option", () => {
      const parsed = parseCliqWebhookPayload(unmentionedPayload())!;
      expect(resolveCliqThinkingUnmentioned(parsed, account())).toBe("silent");
      expect(
        resolveCliqThinkingUnmentioned(parsed, account({
          thinking: { mode: "placeholder", text: "💭 …", unmentioned: "allowlist" },
        })),
      ).toBe("allowlist");
    });

    it("a per-channel override wins over the account level (with * fallback)", () => {
      const parsed = parseCliqWebhookPayload(unmentionedPayload())!;
      expect(
        resolveCliqThinkingUnmentioned(parsed, account({
          groups: { gregorfinnitest: { thinkingUnmentioned: "allowlist" } },
        })),
      ).toBe("allowlist");
      expect(
        resolveCliqThinkingUnmentioned(parsed, account({
          groups: { otherchannel: { thinkingUnmentioned: "allowlist" } },
        })),
      ).toBe("silent");
      expect(
        resolveCliqThinkingUnmentioned(parsed, account({
          groups: { "*": { thinkingUnmentioned: "allowlist" } },
        })),
      ).toBe("allowlist");
      expect(
        resolveCliqThinkingUnmentioned(parsed, account({
          groups: { gregorfinnitest: { thinkingUnmentioned: "silent" } },
          thinking: { mode: "placeholder", text: "💭 …", unmentioned: "allowlist" },
        })),
      ).toBe("silent");
    });

    it("admits only trusted human senders and never bot identities", () => {
      const parsed = parseCliqWebhookPayload(unmentionedPayload())!;
      const acct = account({
        thinking: { mode: "placeholder", text: "💭 …", unmentioned: "allowlist" },
        allowFrom: ["u123"],
      });
      expect(cliqUnmentionedPlaceholderAdmitted(parsed, acct)).toBe(true);
      expect(
        cliqUnmentionedPlaceholderAdmitted(parsed, account({
          thinking: { mode: "placeholder", text: "💭 …", unmentioned: "allowlist" },
          allowFrom: [],
        })),
      ).toBe(false);
      expect(
        cliqUnmentionedPlaceholderAdmitted(
          parseCliqWebhookPayload(unmentionedPayload({ user: { id: "b-paula", name: "Paula" } }))!,
          account({
            thinking: { mode: "placeholder", text: "💭 …", unmentioned: "allowlist" },
            allowFrom: ["*"],
            selfSenderIds: ["b-paula"],
          }),
        ),
      ).toBe(false);
    });
  });

  describe("cliqUnmentionedProgressAdmitted (#382)", () => {
    it("admits trusted human senders by default without requiring thinking.unmentioned: allowlist", () => {
      const parsed = parseCliqWebhookPayload(unmentionedPayload())!;
      expect(
        cliqUnmentionedProgressAdmitted(parsed, account({ allowFrom: ["u123"] })),
      ).toBe(true);
      expect(
        cliqUnmentionedProgressAdmitted(parsed, account({ allowFrom: ["*"] })),
      ).toBe(true);
      expect(
        cliqUnmentionedProgressAdmitted(parsed, account(), { sdkAllowFrom: ["u123"] }),
      ).toBe(true);
      expect(
        cliqUnmentionedProgressAdmitted(parsed, account({ allowFrom: [] })),
      ).toBe(false);
    });

    it("never admits bot identities or directed turns", () => {
      expect(
        cliqUnmentionedProgressAdmitted(
          parseCliqWebhookPayload(unmentionedPayload({ user: { id: "b-paula", name: "Paula" } }))!,
          account({ allowFrom: ["*"], selfSenderIds: ["b-paula"] }),
        ),
      ).toBe(false);
      expect(
        cliqUnmentionedProgressAdmitted(
          parseCliqWebhookPayload(unmentionedPayload({ user: { id: "b-self", name: "Bot" } }))!,
          account({ allowFrom: ["*"], ownSenderIds: ["b-self"] }),
        ),
      ).toBe(false);
      expect(
        cliqUnmentionedProgressAdmitted(
          parseCliqWebhookPayload(unmentionedPayload({ user: { id: "bot", name: "Bot" } }))!,
          account({ allowFrom: ["*"] }),
        ),
      ).toBe(false);
      expect(
        cliqUnmentionedProgressAdmitted(
          parseCliqWebhookPayload(dmPayload())!,
          account({ allowFrom: ["*"] }),
        ),
      ).toBe(false);
      expect(
        cliqUnmentionedProgressAdmitted(
          parseCliqWebhookPayload(groupPayload())!,
          account({ allowFrom: ["*"] }),
        ),
      ).toBe(false);
    });
  });

  describe("resolveCliqCommandUnmentioned / cliqUnmentionedCommandAuthorized (#316)", () => {
    function slashPayload(overrides: Partial<CliqWebhookPayload> = {}): CliqWebhookPayload {
      return unmentionedPayload({ data: { message: "/new" }, ...overrides });
    }

    it("defaults to off and reads the account-level option", () => {
      const parsed = parseCliqWebhookPayload(slashPayload())!;
      expect(resolveCliqCommandUnmentioned(parsed, account())).toBe("off");
      expect(
        resolveCliqCommandUnmentioned(parsed, account({
          commands: { unmentioned: "allowlist" },
        })),
      ).toBe("allowlist");
    });

    it("a per-channel commandUnmentioned override wins (with * fallback)", () => {
      const parsed = parseCliqWebhookPayload(slashPayload())!;
      expect(
        resolveCliqCommandUnmentioned(parsed, account({
          groups: { gregorfinnitest: { commandUnmentioned: "allowlist" } },
        })),
      ).toBe("allowlist");
      expect(
        resolveCliqCommandUnmentioned(parsed, account({
          groups: { otherchannel: { commandUnmentioned: "allowlist" } },
        })),
      ).toBe("off");
      expect(
        resolveCliqCommandUnmentioned(parsed, account({
          groups: { "*": { commandUnmentioned: "allowlist" } },
        })),
      ).toBe("allowlist");
      expect(
        resolveCliqCommandUnmentioned(parsed, account({
          groups: { gregorfinnitest: { commandUnmentioned: "off" } },
          commands: { unmentioned: "allowlist" },
        })),
      ).toBe("off");
    });

    it("authorizes an unmentioned command from an allowFrom sender (incl. *)", () => {
      const parsed = parseCliqWebhookPayload(slashPayload())!;
      expect(
        cliqUnmentionedCommandAuthorized(parsed, account({
          commands: { unmentioned: "allowlist" },
          allowFrom: ["u123"],
        })),
      ).toBe(true);
      expect(
        cliqUnmentionedCommandAuthorized(parsed, account({
          commands: { unmentioned: "allowlist" },
          allowFrom: ["*"],
        })),
      ).toBe(true);
      expect(
        cliqUnmentionedCommandAuthorized(parsed, account({
          groups: { gregorfinnitest: { commandUnmentioned: "allowlist" } },
          allowFrom: ["u123"],
        })),
      ).toBe(true);
    });

    it("honors the CLI pairing store (sdkAllowFrom) for admitted senders", () => {
      const parsed = parseCliqWebhookPayload(slashPayload())!;
      expect(
        cliqUnmentionedCommandAuthorized(
          parsed,
          account({ commands: { unmentioned: "allowlist" } }),
          { sdkAllowFrom: ["u123"] },
        ),
      ).toBe(true);
      expect(
        cliqUnmentionedCommandAuthorized(
          parsed,
          account({ commands: { unmentioned: "allowlist" } }),
          { sdkAllowFrom: ["someone-else"] },
        ),
      ).toBe(false);
    });

    it("defaults to allowlist for explicit allowFrom ids and stays off for wildcard/empty/explicit-off/unlisted (#285, #406)", () => {
      const parsed = parseCliqWebhookPayload(slashPayload())!;
      // Explicit non-wildcard allowFrom with unset commands defaults to allowlist.
      expect(
        cliqUnmentionedCommandAuthorized(parsed, account({ allowFrom: ["u123"] })),
      ).toBe(true);
      // Explicit opt-out keeps #285 guard even for an allowlisted sender.
      expect(
        cliqUnmentionedCommandAuthorized(parsed, account({
          commands: { unmentioned: "off" },
          allowFrom: ["u123"],
        })),
      ).toBe(false);
      // Wildcard allowFrom with unset commands stays off (#285 guard).
      expect(
        cliqUnmentionedCommandAuthorized(parsed, account({ allowFrom: ["*"] })),
      ).toBe(false);
      // Empty allowFrom stays off.
      expect(
        cliqUnmentionedCommandAuthorized(parsed, account({ allowFrom: [] })),
      ).toBe(false);
      // Opted in, but the sender is not on any allowlist.
      expect(
        cliqUnmentionedCommandAuthorized(parsed, account({
          commands: { unmentioned: "allowlist" },
          allowFrom: [],
        })),
      ).toBe(false);
    });

    it("never authorizes a self/other-bot sender in any mode (#283/#285)", () => {
      const opts = [
        { commands: { unmentioned: "allowlist" as const }, allowFrom: ["*"], selfSenderIds: ["b-paula"] },
      ];
      for (const accountOverrides of opts) {
        expect(
          cliqUnmentionedCommandAuthorized(
            parseCliqWebhookPayload(
              slashPayload({ user: { id: "b-paula", name: "Paula" } }),
            )!,
            account(accountOverrides),
          ),
        ).toBe(false);
      }
      // The bot's own id (botId) is self even without any explicit list.
      expect(
        cliqUnmentionedCommandAuthorized(
          parseCliqWebhookPayload(slashPayload({ user: { id: "bot", name: "Bot" } }))!,
          account({ commands: { unmentioned: "allowlist" }, allowFrom: ["*"] }),
        ),
      ).toBe(false);
      // ownSenderIds are this bot's alternate identities, never authorized.
      expect(
        cliqUnmentionedCommandAuthorized(
          parseCliqWebhookPayload(slashPayload({ user: { id: "b-self", name: "Bot" } }))!,
          account({
            commands: { unmentioned: "allowlist" },
            allowFrom: ["*"],
            ownSenderIds: ["b-self"],
          }),
        ),
      ).toBe(false);
    });
  });

  describe("isCliqSilentDispatchResult", () => {
    it("matches a dispatched zero-count turn", () => {
      expect(
        isCliqSilentDispatchResult({
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
        }),
      ).toBe(true);
    });

    it("rejects a zero-count turn that still reports failedCounts", () => {
      expect(
        isCliqSilentDispatchResult({
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            queuedFinal: false,
            counts: { tool: 0, block: 0, final: 0 },
            failedCounts: { final: 1 },
          },
        }),
      ).toBe(false);
    });

    it.each(["steer", "followup", true] as const)(
      "rejects deferred admission %s as a silent dispatch",
      (marker) => {
        expect(
          isCliqSilentDispatchResult({
            admission: { kind: "dispatch" },
            dispatched: true,
            dispatchResult: {
              queuedFinal: false,
              deferredToActiveRun: marker,
              counts: { tool: 0, block: 0, final: 0 },
            },
          }),
        ).toBe(false);
      },
    );

    it("rejects undefined, non-dispatched, and answered turns", () => {
      expect(isCliqSilentDispatchResult(undefined)).toBe(false);
      expect(
        isCliqSilentDispatchResult({ admission: { kind: "drop" }, dispatched: false }),
      ).toBe(false);
      expect(
        isCliqSilentDispatchResult({
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: { queuedFinal: true, counts: {} },
        }),
      ).toBe(false);
      expect(
        isCliqSilentDispatchResult({
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            queuedFinal: false,
            counts: { tool: 0, block: 0, final: 1 },
          },
        }),
      ).toBe(false);
    });
  });

  it("posts nothing for a silent unmentioned participation turn and attaches the NO_REPLY guidance", async () => {
    const client = makeTurnClient();
    let ctxPayload: Record<string, unknown> | undefined;
    const runtime = makeTurnRuntime(async (turn) => {
      ctxPayload = turn.ctxPayload;
      // Core silent turn: the dispatcher suppressed an exact NO_REPLY final —
      // no deliver call, zero counts.
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
      };
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: placeholderAccount(),
      parsed: parseCliqWebhookPayload(unmentionedPayload())!,
      client,
    });

    // Acceptance: zero Cliq posts/edits for the silent undirected turn.
    expect(client.calls).toHaveLength(0);
    expect(visibleEntries(client)).toEqual([]);
    // The turn still dispatched with full context.
    expect(ctxPayload?.From).toBe("cliq:group:gregorfinnitest");
    // Core-contract guidance rides the official system-prompt context field.
    expect(ctxPayload?.GroupSystemPrompt).toBe(CLIQ_UNMENTIONED_GROUP_PROMPT);
  });

  it("posts no artifact when an unmentioned turn resolves with zero reply blocks", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async () => undefined);

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: placeholderAccount(),
      parsed: parseCliqWebhookPayload(unmentionedPayload())!,
      client,
    });

    // No placeholder was gated in, so a block-less turn has nothing to
    // rewrite — the channel stays completely quiet.
    expect(client.calls).toHaveLength(0);
  });

  it("posts the placeholder for an unmentioned allowlisted human and deletes it on NO_REPLY (#311)", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async () => {
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
      };
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off", unmentioned: "allowlist" },
        allowFrom: ["u123"],
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "partial", progress: {} },
      }),
      parsed: parseCliqWebhookPayload(unmentionedPayload())!,
      client,
    });

    const sends = client.calls.filter((c) => c.op === "send");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe("💭 …");
    // Silent completion deleted the placeholder; no failure notice.
    const edits = client.calls.filter((c) => c.op === "edit");
    expect(edits.some((e) => e.text?.includes("Couldn't process"))).toBe(false);
    expect(visibleEntries(client)).toEqual([]);
  });

  it("keeps silence for an unlisted human sender even with unmentioned: allowlist (#311)", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async () => undefined);

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off", unmentioned: "allowlist" },
        allowFrom: ["someone-else"],
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "partial", progress: {} },
      }),
      parsed: parseCliqWebhookPayload(unmentionedPayload())!,
      client,
    });

    expect(client.calls).toHaveLength(0);
  });

  it("never posts a placeholder for a bot sender on an unmentioned allowlist turn (#311)", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async () => undefined);

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off", unmentioned: "allowlist" },
        allowFrom: ["*"],
        selfSenderIds: ["b-paula"],
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "partial", progress: {} },
      }),
      parsed: parseCliqWebhookPayload(unmentionedPayload({ user: { id: "b-paula", name: "Paula" } }))!,
      client,
    });

    expect(client.calls).toHaveLength(0);
  });

  it("default silent policy is unchanged for allowlisted humans (regression #283)", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async () => undefined);

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
        allowFrom: ["*"],
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "partial", progress: {} },
      }),
      parsed: parseCliqWebhookPayload(unmentionedPayload())!,
      client,
    });

    expect(client.calls).toHaveLength(0);
  });

  it("posts no card placeholder or progress draft for silent unmentioned chatter", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async (turn) => {
      await turn.replyOptions?.onToolStart?.({ name: "read" });
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
      };
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: account({
        thinking: { mode: "card", text: "Generating…", animate: "off" },
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
      }),
      parsed: parseCliqWebhookPayload(unmentionedPayload())!,
      client,
    });

    expect(client.calls).toHaveLength(0);
  });

  it("sends a substantive unmentioned-group answer as one fresh message", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async (turn) => {
      await turn.delivery.deliver({ text: "Relevant team answer" }, { final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: placeholderAccount(),
      parsed: parseCliqWebhookPayload(unmentionedPayload())!,
      client,
    });

    expect(client.calls).toEqual([
      { op: "send", messageId: "m1", text: "Relevant team answer" },
    ]);
    expect(visibleEntries(client)).toEqual([
      { id: "m1", text: "Relevant team answer" },
    ]);
  });

  it("keeps the placeholder on a mentioned group turn", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async (turn) => {
      await turn.delivery.deliver({ text: "the reply" }, { final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: placeholderAccount(),
      parsed: parseCliqWebhookPayload(groupPayload())!,
      client,
    });

    const sends = client.calls.filter((c) => c.op === "send");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe("💭 …");
    expect(visibleEntries(client)).toEqual([{ id: "m1", text: "the reply" }]);
  });

  it("keeps the placeholder on a DM turn", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async (turn) => {
      await turn.delivery.deliver({ text: "the reply" }, { final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: placeholderAccount(),
      parsed: parseCliqWebhookPayload(dmPayload())!,
      client,
    });

    const sends = client.calls.filter((c) => c.op === "send");
    expect(sends[0]?.text).toBe("💭 …");
    expect(visibleEntries(client)).toEqual([{ id: "m1", text: "the reply" }]);
  });

  it("keeps the placeholder on an implicit reply-to-bot turn", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async (turn) => {
      await turn.delivery.deliver({ text: "the reply" }, { final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: placeholderAccount(),
      parsed: parseCliqWebhookPayload(
        unmentionedPayload({
          data: {
            message: {
              text: "noch eine Frage dazu",
              reply_to: { id: "m-bot", sender: { id: "bot", name: "Bot" } },
            },
          },
        }),
      )!,
      client,
    });

    const sends = client.calls.filter((c) => c.op === "send");
    expect(sends[0]?.text).toBe("💭 …");
  });

  it("keeps the failure notice when a DIRECTED turn ends with a zero-block silent dispatch", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async () => {
      // Mentioned/DM turn with the same Core-silent shape: this must stay a
      // failure (#88 / #91 / #123), never be silenced by the #283 gate. The
      // durable evt: id keeps this out of the #204 syn:-shaped duplicate
      // silence so the case is exactly the directedness decision.
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
      };
    });

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
      account: placeholderAccount(),
      parsed: parseCliqWebhookPayload(
        dmPayload({ eventId: "ev-directed-silent" }),
      )!,
      client,
    });

    expect(visibleEntries(client)).toEqual([
      { id: "m1", text: "⚠️ Couldn't process that message." },
    ]);
  });

  it("rethrows a genuine runtime error on an unmentioned turn", async () => {
    const client = makeTurnClient();
    const runtime = makeTurnRuntime(async () => {
      throw new Error("model exploded");
    });

    await expect(
      dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: placeholderAccount(),
        parsed: parseCliqWebhookPayload(unmentionedPayload())!,
        client,
      }),
    ).rejects.toThrow("model exploded");
    // Silence never swallows a real failure: the error propagates to the
    // route handler (which reports it) and nothing was posted.
    expect(client.calls).toHaveLength(0);
  });

  describe("lazy live progress drafts on unmentioned always-on turns (issue #382)", () => {
    const progressAlwaysOnAccount = (overrides: Partial<ResolvedCliqAccount> = {}) =>
      account({
        thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
        allowFrom: ["u123"],
        refreshToken: "rt",
        blockStreaming: true,
        streaming: { mode: "progress", progress: {} },
        streamingMinEditIntervalMs: 0,
        groups: { gregorfinnitest: { requireMention: false } },
        ...overrides,
      });

    it("posts nothing for an immediate silent NO_REPLY turn from a trusted human", async () => {
      const client = makeTurnClient();
      const runtime = makeTurnRuntime(async () => ({
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: {
          deliberateSilentTerminalReply: true,
          queuedFinal: false,
          counts: { tool: 0, block: 0, final: 0 },
        },
      }));

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount(),
        parsed: parseCliqWebhookPayload(unmentionedPayload())!,
        client,
      });

      expect(client.calls).toHaveLength(0);
      expect(visibleEntries(client)).toEqual([]);
    });

    it("creates the progress draft on first work update without a placeholder and edits it in place into the final reply", async () => {
      const client = makeTurnClient();
      const runtime = makeTurnRuntime(async (turn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          explanation: "Checking repository state",
          steps: [{ step: "Read status", status: "in_progress" }],
        });
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          explanation: "Checking repository state",
          steps: [
            { step: "Read status", status: "completed" },
            { step: "Draft answer", status: "in_progress" },
          ],
        });
        await turn.delivery.deliver({ text: "Here is the team answer." }, { kind: "final", final: true });
      });

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount(),
        parsed: parseCliqWebhookPayload(unmentionedPayload())!,
        client,
      });

      const sends = client.calls.filter((c) => c.op === "send");
      const edits = client.calls.filter((c) => c.op === "edit");
      const deletes = client.calls.filter((c) => c.op === "delete");
      expect(sends).toHaveLength(1);
      expect(sends[0]?.text).not.toBe("💭 …");
      expect(sends[0]?.text).toContain("Checking repository state");
      expect(edits.length).toBeGreaterThanOrEqual(2);
      expect(new Set(edits.map((e) => e.messageId))).toEqual(new Set([sends[0]!.messageId]));
      expect(edits.at(-1)?.text).toBe("Here is the team answer.");
      expect(deletes).toHaveLength(0);
      expect(visibleEntries(client)).toEqual([
        { id: sends[0]!.messageId, text: "Here is the team answer." },
      ]);
    });

    it("keeps screening silent across tool calls even past 1.5s, then starts draft only on commitment", async () => {
      vi.useFakeTimers();
      try {
        // Screening tool calls + exploratory items + reasoning followed by NO_REPLY: zero posts.
        const silentClient = makeTurnClient();
        const silentRuntime = makeTurnRuntime(async (turn) => {
          await turn.replyOptions?.onToolStart?.({ name: "read", args: { path: "notes.md" } });
          await turn.replyOptions?.onItemEvent?.({ kind: "tool", name: "history_read", title: "context" });
          await vi.advanceTimersByTimeAsync(5_000);
          return {
            admission: { kind: "dispatch" },
            dispatched: true,
            dispatchResult: {
              deliberateSilentTerminalReply: true,
              queuedFinal: false,
              counts: { tool: 2, block: 0, final: 0 },
            },
          };
        });
        await dispatchCliqInbound({
          runtime: silentRuntime,
          cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
          account: progressAlwaysOnAccount(),
          parsed: parseCliqWebhookPayload(unmentionedPayload({ eventId: "ev-screen-tool-silent" }))!,
          client: silentClient,
        });
        await vi.advanceTimersByTimeAsync(2_000);
        expect(silentClient.calls).toHaveLength(0);

        // Screening tool call posts nothing; commitment (narration) starts draft,
        // subsequent tool use updates it, and final reply edits the same message id.
        const answerClient = makeTurnClient();
        const answerRuntime = makeTurnRuntime(async (turn) => {
          await turn.replyOptions?.onToolStart?.({ name: "history_read", args: { limit: 10 } });
          await vi.advanceTimersByTimeAsync(5_000);
          expect(answerClient.calls).toHaveLength(0);

          await turn.replyOptions?.onNarrationUpdate?.({ text: "Checking the logs for you" });
          expect(answerClient.calls.filter((c) => c.op === "send")).toHaveLength(1);

          await turn.replyOptions?.onToolStart?.({ name: "exec", args: { cmd: "status" } });
          await turn.delivery.deliver({ text: "Found it in notes.md" }, { kind: "final", final: true });
        });
        await dispatchCliqInbound({
          runtime: answerRuntime,
          cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
          account: progressAlwaysOnAccount(),
          parsed: parseCliqWebhookPayload(unmentionedPayload({ eventId: "ev-commit-then-tool" }))!,
          client: answerClient,
        });
        const sends = answerClient.calls.filter((c) => c.op === "send");
        const edits = answerClient.calls.filter((c) => c.op === "edit");
        expect(sends).toHaveLength(1);
        expect(sends[0]?.text).not.toBe("💭 …");
        expect(sends[0]?.text).toContain("Checking the logs for you");
        expect(edits.length).toBeGreaterThanOrEqual(2);
        expect(new Set(edits.map((e) => e.messageId))).toEqual(new Set([sends[0]!.messageId]));
        expect(edits.at(-1)?.text).toBe("Found it in notes.md");
      } finally {
        vi.useRealTimers();
      }
    });

    it("deletes a posted progress draft on NO_REPLY (and falls back to space when delete fails) with no failure notice", async () => {
      const deletableClient = makeTurnClient();
      const silentAfterPlan = makeTurnRuntime(async (turn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          explanation: "Checking if relevant",
          steps: [{ step: "Read message", status: "in_progress" }],
        });
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            deliberateSilentTerminalReply: true,
            queuedFinal: false,
            counts: { tool: 1, block: 0, final: 0 },
          },
        };
      });

      await dispatchCliqInbound({
        runtime: silentAfterPlan,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount(),
        parsed: parseCliqWebhookPayload(unmentionedPayload({ eventId: "ev-plan-noreply-del" }))!,
        client: deletableClient,
      });

      expect(deletableClient.calls.filter((c) => c.op === "send")).toHaveLength(1);
      expect(deletableClient.calls.filter((c) => c.op === "delete")).toHaveLength(1);
      expect(
        deletableClient.calls.some((c) => c.text?.includes("Couldn't process")),
      ).toBe(false);
      expect(visibleEntries(deletableClient)).toEqual([]);

      const noDeleteClient = makeTurnClient();
      noDeleteClient.deleteMessage = async () => false;
      await dispatchCliqInbound({
        runtime: silentAfterPlan,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount(),
        parsed: parseCliqWebhookPayload(unmentionedPayload({ eventId: "ev-plan-noreply-edit" }))!,
        client: noDeleteClient,
      });

      expect(noDeleteClient.calls.filter((c) => c.op === "send")).toHaveLength(1);
      expect(noDeleteClient.calls.filter((c) => c.op === "edit").at(-1)?.text).toBe(" ");
      expect(
        noDeleteClient.calls.some((c) => c.text?.includes("Couldn't process")),
      ).toBe(false);
    });

    it("admits a CLI pairing-store human sender and skips the store read for bot senders", async () => {
      const pairedClient = makeTurnClient();
      const readAllowFromStore = vi.fn(async () => ["u123"]);
      const baseRuntime = makeTurnRuntime(async (turn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          explanation: "Looking into it",
          steps: [{ step: "Search", status: "in_progress" }],
        });
        await turn.delivery.deliver({ text: "Done." }, { kind: "final", final: true });
      });
      baseRuntime.channel.pairing = {
        ...baseRuntime.channel.pairing,
        readAllowFromStore,
      };

      await dispatchCliqInbound({
        runtime: baseRuntime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount({ allowFrom: [] }),
        parsed: parseCliqWebhookPayload(unmentionedPayload({ eventId: "ev-paired-progress" }))!,
        client: pairedClient,
      });

      expect(readAllowFromStore).toHaveBeenCalledTimes(1);
      expect(pairedClient.calls.filter((c) => c.op === "send")).toHaveLength(1);
      expect(pairedClient.calls.filter((c) => c.op === "edit").at(-1)?.text).toBe("Done.");

      const botClient = makeTurnClient();
      const botReadStore = vi.fn(async () => ["b-paula"]);
      const botRuntime = makeTurnRuntime(async (turn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          explanation: "Must stay silent",
          steps: [{ step: "Nope", status: "in_progress" }],
        });
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
        };
      });
      botRuntime.channel.pairing = {
        ...botRuntime.channel.pairing,
        readAllowFromStore: botReadStore,
      };

      await dispatchCliqInbound({
        runtime: botRuntime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount({ allowFrom: ["*"], selfSenderIds: ["b-paula"] }),
        parsed: parseCliqWebhookPayload(
          unmentionedPayload({ eventId: "ev-bot-progress", user: { id: "b-paula", name: "Paula" } }),
        )!,
        client: botClient,
      });

      expect(botReadStore).not.toHaveBeenCalled();
      expect(botClient.calls).toHaveLength(0);
    });

    it("keeps untrusted human senders and explicit v2 channelPost without a progress draft", async () => {
      const untrustedClient = makeTurnClient();
      const planThenAnswer = makeTurnRuntime(async (turn) => {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          explanation: "Should not post",
          steps: [{ step: "Read", status: "in_progress" }],
        });
        await turn.delivery.deliver({ text: "Final only" }, { kind: "final", final: true });
      });

      await dispatchCliqInbound({
        runtime: planThenAnswer,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount({ allowFrom: [] }),
        parsed: parseCliqWebhookPayload(unmentionedPayload({ eventId: "ev-untrusted-progress" }))!,
        client: untrustedClient,
      });
      expect(untrustedClient.calls).toEqual([
        { op: "send", messageId: "m1", text: "Final only" },
      ]);

      const v2Client = makeTurnClient();
      await dispatchCliqInbound({
        runtime: planThenAnswer,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount({ apiVersion: { channelPost: "v2" } }),
        parsed: parseCliqWebhookPayload(unmentionedPayload({ eventId: "ev-v2-progress" }))!,
        client: v2Client,
      });
      expect(v2Client.calls).toEqual([
        { op: "send", messageId: "m1", text: "Final only" },
      ]);
    });

    it("sends a direct unmentioned answer without progress events as one single message", async () => {
      const client = makeTurnClient();
      const runtime = makeTurnRuntime(async (turn) => {
        await turn.delivery.deliver({ text: "Direct answer" }, { kind: "final", final: true });
      });

      await dispatchCliqInbound({
        runtime,
        cfg: { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never,
        account: progressAlwaysOnAccount(),
        parsed: parseCliqWebhookPayload(unmentionedPayload({ eventId: "ev-direct-unmentioned" }))!,
        client,
      });

      expect(client.calls).toEqual([
        { op: "send", messageId: "m1", text: "Direct answer" },
      ]);
    });
  });
});

describe("isCliqExplicitBotMention (issue #285)", () => {
  it("does not treat a participation mention of another bot as ours", () => {
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        handler: "participation",
        mentions: [{ id: "b-paula", name: "Paula", type: "bot" }],
        message: { text: "@Paula please check CRM" },
      }),
    )!;
    expect(parsed.isMention).toBe(false);
    expect(parsed.mentionIds).toEqual(["b-paula"]);
    expect(parsed.mentionNames).toEqual(["Paula"]);
    expect(isCliqExplicitBotMention(parsed, account())).toBe(false);
    expect(isCliqUnmentionedGroupTurn(parsed, account())).toBe(true);
    const decision = resolveCliqMentionDecision(parsed, account(), {
      requireMention: true,
    });
    expect(decision.shouldSkip).toBe(true);
  });

  it("treats a participation mention of this bot as directed, including the internal b- id", () => {
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        handler: "participation",
        mentions: [{ id: "b-zora", name: "Zora", type: "bot" }],
        message: { text: "@Zora bitte Status" },
      }),
    )!;
    const ours = account({
      botId: "zora",
      botName: "Zora",
      ownSenderIds: ["b-zora"],
      selfSenderIds: ["b-paula"],
    });
    expect(parsed.isMention).toBe(false);
    expect(isCliqExplicitBotMention(parsed, ours)).toBe(true);
    expect(isCliqUnmentionedGroupTurn(parsed, ours)).toBe(false);
  });

  it("matches mention ids case-insensitively and does not confuse selfSenderIds with own ids", () => {
    const parsed = parseCliqWebhookPayload(
      groupPayload({
        handler: "participation",
        mentions: [{ id: "B-PAULA", name: "PAULA", type: "bot" }],
        message: { text: "@Paula ping" },
      }),
    )!;
    const ours = account({
      botId: "zora",
      botName: "Zora",
      ownSenderIds: ["b-zora"],
      selfSenderIds: ["b-paula", "Paula"],
    });
    expect(isCliqExplicitBotMention(parsed, ours)).toBe(false);
    expect(isCliqUnmentionedGroupTurn(parsed, ours)).toBe(true);
  });

  it("keeps this bot's mention-handler payload directed", () => {
    const parsed = parseCliqWebhookPayload(groupPayload())!;
    expect(parsed.isMention).toBe(true);
    expect(isCliqExplicitBotMention(parsed, account())).toBe(true);
  });
});

describe("progress-mode single-message guarantee & in-flight Deluge retry (issue #363)", () => {
  type RecordedOp =
    | { op: "send"; messageId: string; text: string; textLen: number }
    | { op: "edit"; messageId: string; chatId: string; text: string; textLen: number }
    | { op: "delete"; messageId: string; chatId: string };

  function makeProgressClient() {
    let nextId = 0;
    const ops: RecordedOp[] = [];
    return {
      ops,
      sendMessage: vi.fn(async (opts: { to: string; text: string; isDm?: boolean }) => {
        const messageId = `msg-${++nextId}`;
        ops.push({ op: "send", messageId, text: opts.text, textLen: opts.text.length });
        return { messageId, chatId: "CT_dm_chat-B1" };
      }),
      sendCard: vi.fn(async () => ({ messageId: `card-${++nextId}`, chatId: "CT_dm_chat-B1" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: `media-${++nextId}`, chatId: "CT_dm_chat-B1" })),
      editMessage: vi.fn(async (opts: { chatId: string; messageId: string; text: string }) => {
        ops.push({
          op: "edit",
          messageId: opts.messageId,
          chatId: opts.chatId,
          text: opts.text,
          textLen: opts.text.length,
        });
        return { messageId: opts.messageId, chatId: opts.chatId };
      }),
      resolveChannelChatId: vi.fn(async (): Promise<string | undefined> => undefined),
      listChatMessages: vi.fn(async () => []),
      deleteMessage: vi.fn(async (opts: { chatId: string; messageId: string }) => {
        ops.push({ op: "delete", messageId: opts.messageId, chatId: opts.chatId });
        return true;
      }),
      downloadAttachment: vi.fn(async () => {
        throw new Error("download attachment not mocked");
      }),
    };
  }

  type ProgressTurnHandle = {
    replyOptions?: {
      onPartialReply?: (payload: { text?: string }) => Promise<unknown>;
      onToolStart?: (payload: { name?: string }) => Promise<unknown>;
      onItemEvent?: (payload: { kind?: string; phase?: string; itemId?: string; progressText?: string }) => Promise<unknown>;
      onPlanUpdate?: (payload: { phase: "update"; explanation?: string; steps?: Array<{ step: string; status: "in_progress" | "completed" }> }) => Promise<unknown>;
    };
    delivery: {
      deliver: (
        payload: { text?: string; mediaUrl?: string; mediaUrls?: string[]; channelData?: unknown },
        info?: { kind?: string; final?: boolean },
      ) => Promise<void>;
    };
  };

  function makeProgressRuntime(
    handler: (turn: ProgressTurnHandle, raw: ParsedCliqInbound) => Promise<unknown>,
  ): CliqRuntime {
    return {
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            agentId: "agent-1",
            sessionKey: "sess-1",
            accountId: "default",
          }),
        },
        session: {
          resolveStorePath: () => "/tmp/store",
          readSessionUpdatedAt: () => undefined,
          recordInboundSession: () => undefined,
        },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: (p: Record<string, unknown>) => String(p.body ?? ""),
          finalizeInboundContext: (fields: Record<string, unknown>) => fields,
          dispatchReplyWithBufferedBlockDispatcher: async () => undefined,
        },
        inbound: {
          run: async (params) => {
            const adapter = (params as unknown as {
              raw: ParsedCliqInbound;
              adapter: { resolveTurn: (...args: unknown[]) => unknown };
            }).adapter;
            const turn = adapter.resolveTurn({}, {}, {}) as ProgressTurnHandle;
            return await handler(turn, (params as unknown as { raw: ParsedCliqInbound }).raw);
          },
        },
        pairing: {
          buildPairingReply: () => "",
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
      },
    };
  }

  const progressAccount = () =>
    account({
      thinking: { mode: "placeholder", text: "💭 …", animate: "off" },
      refreshToken: "rt",
      blockStreaming: true,
      streaming: { mode: "progress", progress: {} },
      streamingMinEditIntervalMs: 0,
    });

  const cfg = { channels: { cliq: { clientId: "c", clientSecret: "s", botId: "b" } } } as never;

  it("single DM turn in progress + placeholder mode uses exactly one message id across shrinking/growing progress edits to final", async () => {
    const client = makeProgressClient();
    const marker = "ISS210-FRANZI-20261211";
    const finalAnswer = `Read-only check summary for ${marker}: ${"x".repeat(900)}`;
    const parsed = parseCliqWebhookPayload(
      dmPayload({
        eventId: "20261211151802-111111111111",
        message: `Run three read-only checks and end with ${marker}`,
      }),
    )!;

    const runtime = makeProgressRuntime(async (turn) => {
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Checking package version and repository state",
        steps: [{ step: "Read package.json", status: "in_progress" }],
      });
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Checking package version, repository state, and open issues",
        steps: [
          { step: "Read package.json", status: "completed" },
          { step: "Inspect issue #210", status: "in_progress" },
        ],
      });
      await turn.replyOptions?.onItemEvent?.({
        kind: "preamble",
        phase: "end",
        itemId: "pre-1",
        progressText: "Summarizing results",
      });
      await turn.delivery.deliver({ text: finalAnswer }, { kind: "final", final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed,
      client,
    });

    const sends = client.ops.filter((op) => op.op === "send");
    const edits = client.ops.filter((op) => op.op === "edit");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe("💭 …");
    expect(sends[0]?.textLen).toBe(4);
    expect(edits.length).toBeGreaterThanOrEqual(3);
    expect(new Set(edits.map((e) => e.messageId))).toEqual(new Set(["msg-1"]));
    expect(edits.at(-1)?.text).toBe(finalAnswer);
    expect(edits.at(-1)?.text).toContain(marker);
    expect(client.ops.filter((op) => op.op === "delete")).toHaveLength(0);
  });

  it("reproduces and suppresses an in-flight Deluge handler retry with a fresh eventId so one DM yields exactly one message id", async () => {
    const client = makeProgressClient();
    const marker = "ISS210-FRANZI-20261211";
    const prompt = `Run three read-only checks and end with ${marker}`;
    const finalA = `First turn final answer ${marker}: ${"a".repeat(920)}`;
    const finalB = `Second turn duplicate answer ${marker}: ${"b".repeat(740)}`;

    let releaseFirstTurn: (() => void) | undefined;
    let firstTurnStartedResolve: (() => void) | undefined;
    const firstTurnStarted = new Promise<void>((resolve) => {
      firstTurnStartedResolve = resolve;
    });

    const dispatchedIds: string[] = [];
    // Serialize the session lane just like OpenClaw Core does: if a second
    // dispatch enters inbound.run while turn 1 is active, it queues behind
    // turn 1 and runs after turn 1 completes (matching Franzi 15:18:02 -> 15:18:21 -> 15:19:09 -> 15:19:25).
    let laneTail = Promise.resolve();
    const runtime = makeProgressRuntime(async (turn, raw) => {
      dispatchedIds.push(raw.messageId);
      const isFirst = dispatchedIds.length === 1;
      const runOnLane = laneTail.then(async () => {
        if (isFirst) {
          firstTurnStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve;
          });
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            explanation: "Checking package version",
            steps: [{ step: "Read package.json", status: "in_progress" }],
          });
          await turn.replyOptions?.onItemEvent?.({
            kind: "preamble",
            phase: "end",
            itemId: "pre-a",
            progressText: "Summarizing results",
          });
          await turn.delivery.deliver({ text: finalA }, { kind: "final", final: true });
        } else {
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            explanation: "Rechecking status",
            steps: [{ step: "Read package.json", status: "in_progress" }],
          });
          await turn.delivery.deliver({ text: finalB }, { kind: "final", final: true });
        }
      });
      laneTail = runOnLane.catch(() => {});
      await runOnLane;
    });

    const firstDelivery = parseCliqWebhookPayload(
      dmPayload({ eventId: "20261211151802-111111111111", message: prompt }),
    )!;
    const retriedDelivery = parseCliqWebhookPayload(
      dmPayload({ eventId: "20261211151821-222222222222", message: prompt }),
    )!;

    // 15:18:02: Turn 1 starts, posts placeholder A (textLen=4), enters inbound.run.
    const firstPromise = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: firstDelivery,
      client,
    });
    await firstTurnStarted;

    // 15:18:21: Before Turn 1 finishes, Zoho retries the Deluge handler with a
    // freshly minted eventId for the exact same DM.
    const secondPromise = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: retriedDelivery,
      client,
    });

    releaseFirstTurn?.();
    await Promise.all([firstPromise, secondPromise]);

    const sends = client.ops.filter((op) => op.op === "send");
    const edits = client.ops.filter((op) => op.op === "edit");
    expect(dispatchedIds).toEqual(["evt:20261211151802-111111111111"]);
    expect(sends).toHaveLength(1);
    expect(sends[0]?.messageId).toBe("msg-1");
    expect(sends[0]?.textLen).toBe(4);
    expect(new Set(edits.map((e) => e.messageId))).toEqual(new Set(["msg-1"]));
    expect(edits.at(-1)?.text).toBe(finalA);
  });

  it("suppresses a fresh-eventId retry even before the first turn's placeholder send resolves", async () => {
    const client = makeProgressClient();
    let releasePlaceholderSend: (() => void) | undefined;
    const baseSend = client.sendMessage;
    client.sendMessage = vi.fn(async (opts) => {
      if (client.ops.length === 0) {
        await new Promise<void>((resolve) => {
          releasePlaceholderSend = resolve;
        });
      }
      return await baseSend(opts);
    });

    const dispatchedIds: string[] = [];
    const runtime = makeProgressRuntime(async (turn, raw) => {
      dispatchedIds.push(raw.messageId);
      await turn.delivery.deliver({ text: "Final answer ISS210-FRANZI-20261211" }, { kind: "final", final: true });
    });

    const prompt = "Check repo status ISS210-FRANZI-20261211";
    const first = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "evt-race-1", message: prompt }))!,
      client,
    });
    await vi.waitFor(() => expect(releasePlaceholderSend).toBeDefined());

    const second = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "evt-race-2", message: prompt }))!,
      client,
    });

    releasePlaceholderSend?.();
    await Promise.all([first, second]);

    expect(dispatchedIds).toEqual(["evt:evt-race-1"]);
    expect(client.ops.filter((op) => op.op === "send")).toHaveLength(1);
    expect(client.ops.filter((op) => op.op === "edit").map((e) => e.messageId)).toEqual(["msg-1"]);
  });

  it("still allows sequential identical DMs with distinct eventIds after the first turn completes", async () => {
    const client = makeProgressClient();
    const dispatchedIds: string[] = [];
    const runtime = makeProgressRuntime(async (turn, raw) => {
      dispatchedIds.push(raw.messageId);
      await turn.delivery.deliver({ text: `Reply for ${raw.messageId}` }, { kind: "final", final: true });
    });

    await dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "seq-1", message: "/new" }))!,
      client,
    });
    await dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "seq-2", message: "/new" }))!,
      client,
    });

    expect(dispatchedIds).toEqual(["evt:seq-1", "evt:seq-2"]);
    expect(client.ops.filter((op) => op.op === "send")).toHaveLength(2);
  });

  it("does not suppress a genuine follow-up with different text while turn 1 is in flight", async () => {
    const client = makeProgressClient();
    let releaseFirst: (() => void) | undefined;
    let firstStartedResolve: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    const dispatchedIds: string[] = [];
    const runtime = makeProgressRuntime(async (turn, raw) => {
      dispatchedIds.push(raw.messageId);
      if (raw.messageId === "evt:turn-1") {
        firstStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        await turn.delivery.deliver({ text: "Answer 1" }, { kind: "final", final: true });
        return;
      }
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: {
          queuedFinal: false,
          deferredToActiveRun: "followup",
          counts: { tool: 0, block: 0, final: 0 },
        },
      };
    });

    const p1 = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "turn-1", message: "first question" }))!,
      client,
    });
    await firstStarted;

    const p2 = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "turn-2", message: "different followup" }))!,
      client,
    });
    await p2;
    releaseFirst?.();
    await p1;

    expect(dispatchedIds).toEqual(["evt:turn-1", "evt:turn-2"]);
  });

  it("does not post a second thinking placeholder for a steered DM while turn 1 is active (#385)", async () => {
    const client = makeProgressClient();
    const errors: { err: unknown; info: { kind: string } }[] = [];
    let releaseFirst: (() => void) | undefined;
    let firstStartedResolve: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    const dispatchedIds: string[] = [];
    const runtime = makeProgressRuntime(async (turn, raw) => {
      dispatchedIds.push(raw.messageId);
      if (raw.messageId === "evt:steer-1") {
        firstStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        await turn.delivery.deliver({ text: "Final combined answer" }, { kind: "final", final: true });
        return;
      }
      if (raw.messageId === "evt:steer-2") {
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            queuedFinal: false,
            deferredToActiveRun: "steer",
            counts: { tool: 0, block: 0, final: 0 },
          },
        };
      }
      await turn.delivery.deliver({ text: "Sequential answer" }, { kind: "final", final: true });
    });

    const p1 = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "steer-1", message: "a" }))!,
      client,
      onError: (err, info) => errors.push({ err, info }),
    });
    await firstStarted;

    // A second, different DM arrives while turn 1 is active; Core accepts it as a steer.
    const p2 = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "steer-2", message: "add this detail" }))!,
      client,
      onError: (err, info) => errors.push({ err, info }),
    });
    await p2;

    releaseFirst?.();
    await p1;

    expect(dispatchedIds).toEqual(["evt:steer-1", "evt:steer-2"]);
    // Only placeholder A was posted — no second placeholder B, no delete/cleanup error.
    expect(client.ops.filter((op) => op.op === "send")).toHaveLength(1);
    expect(client.ops.filter((op) => op.op === "edit").at(-1)).toMatchObject({
      messageId: "msg-1",
      text: "Final combined answer",
    });
    expect(client.ops.filter((op) => op.op === "delete")).toHaveLength(0);
    expect(errors).toHaveLength(0);

    // Once turn 1 settles, a sequential DM gets a fresh placeholder again.
    await dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "steer-3", message: "next question" }))!,
      client,
      onError: (err, info) => errors.push({ err, info }),
    });
    expect(client.ops.filter((op) => op.op === "send")).toHaveLength(2);
    expect(client.ops.filter((op) => op.op === "edit").at(-1)).toMatchObject({
      messageId: "msg-2",
      text: "Sequential answer",
    });
    expect(errors).toHaveLength(0);
  });

  it("skips a second eager placeholder for a genuinely queued follow-up and still delivers its later reply (#385)", async () => {
    const client = makeProgressClient();
    const errors: { err: unknown; info: { kind: string } }[] = [];
    let releaseFirst: (() => void) | undefined;
    let firstStartedResolve: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    let followupBatch:
      | ((batch: {
          originatingChannel?: string;
          payloads?: { text?: string }[];
          completion?: { kind?: string };
        }) => Promise<void>)
      | undefined;
    const dispatchedIds: string[] = [];
    const runtime = makeProgressRuntime(async (turn, raw) => {
      dispatchedIds.push(raw.messageId);
      if (raw.messageId === "evt:fu-1") {
        firstStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        await turn.delivery.deliver({ text: "Answer 1" }, { kind: "final", final: true });
        return;
      }
      followupBatch = (turn as unknown as {
        replyOptions?: { onQueuedFollowupReplyBatch?: typeof followupBatch };
      }).replyOptions?.onQueuedFollowupReplyBatch;
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: {
          queuedFinal: false,
          deferredToActiveRun: "followup",
          counts: { tool: 0, block: 0, final: 0 },
        },
      };
    });

    const p1 = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "fu-1", message: "first task" }))!,
      client,
      onError: (err, info) => errors.push({ err, info }),
    });
    await firstStarted;

    const p2 = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "fu-2", message: "second task" }))!,
      client,
      onError: (err, info) => errors.push({ err, info }),
    });
    await p2;

    releaseFirst?.();
    await p1;

    // Only one eager placeholder was posted during the overlap.
    expect(dispatchedIds).toEqual(["evt:fu-1", "evt:fu-2"]);
    expect(client.ops.filter((op) => op.op === "send")).toHaveLength(1);
    expect(client.ops.filter((op) => op.op === "edit").at(-1)).toMatchObject({
      messageId: "msg-1",
      text: "Answer 1",
    });
    expect(errors).toHaveLength(0);

    // Core later delivers the queued follow-up reply through its batch callback.
    expect(followupBatch).toBeDefined();
    await followupBatch?.({
      originatingChannel: "cliq",
      payloads: [{ text: "Answer 2 (queued)" }],
      completion: { kind: "final" },
    });
    const sentTexts = client.ops
      .filter((op) => op.op === "send")
      .map((op) => op.text);
    expect(sentTexts).toContain("Answer 2 (queued)");
    expect(errors).toHaveLength(0);
  });

  it.each(["steer", "followup"] as const)(
    "rotates only the steered lane's progress draft on deferredToActiveRun=%s (#432)",
    async (deferredMode) => {
      const client1 = makeProgressClient();
      const client2 = makeProgressClient();
      const errors: { err: unknown; info: { kind: string } }[] = [];
      let releaseFirst: (() => void) | undefined;
      let releaseOther: (() => void) | undefined;
      let firstReadyResolve: (() => void) | undefined;
      let otherReadyResolve: (() => void) | undefined;
      const firstReady = new Promise<void>((resolve) => {
        firstReadyResolve = resolve;
      });
      const otherReady = new Promise<void>((resolve) => {
        otherReadyResolve = resolve;
      });
      const runtime = makeProgressRuntime(async (turn, raw) => {
        if (raw.messageId === "evt:rot-u1-1") {
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            explanation: "Step 1",
            steps: [{ step: "Initial step", status: "in_progress" }],
          });
          firstReadyResolve?.();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            explanation: "Step 2",
            steps: [{ step: "After steer step", status: "in_progress" }],
          });
          await turn.delivery.deliver({ text: "Final u1" }, { kind: "final", final: true });
          return;
        }
        if (raw.messageId === "evt:rot-u2-1") {
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            explanation: "Other step 1",
            steps: [{ step: "Other initial step", status: "in_progress" }],
          });
          otherReadyResolve?.();
          await new Promise<void>((resolve) => {
            releaseOther = resolve;
          });
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            explanation: "Other step 2",
            steps: [{ step: "Other later step", status: "in_progress" }],
          });
          await turn.delivery.deliver({ text: "Final u2" }, { kind: "final", final: true });
          return;
        }
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            queuedFinal: false,
            deferredToActiveRun: deferredMode,
            counts: { tool: 0, block: 0, final: 0 },
          },
        };
      });

      const p1 = dispatchCliqInbound({
        runtime,
        cfg,
        account: progressAccount(),
        parsed: parseCliqWebhookPayload(dmPayload({ eventId: "rot-u1-1", message: "first task" }))!,
        client: client1,
        onError: (err, info) => errors.push({ err, info }),
      });
      const pOther = dispatchCliqInbound({
        runtime,
        cfg,
        account: progressAccount(),
        parsed: parseCliqWebhookPayload(
          dmPayload({
            eventId: "rot-u2-1",
            message: "other lane task",
            user: { id: "u2", name: "Bob" },
            chat: { id: "CT_dm_chat-B2" },
          }),
        )!,
        client: client2,
        onError: (err, info) => errors.push({ err, info }),
      });
      await Promise.all([firstReady, otherReady]);
      const editsBeforeSteerU1 = client1.ops.filter((op) => op.op === "edit").length;

      const pSteer = dispatchCliqInbound({
        runtime,
        cfg,
        account: progressAccount(),
        parsed: parseCliqWebhookPayload(dmPayload({ eventId: "rot-u1-2", message: "add detail" }))!,
        client: client1,
        onError: (err, info) => errors.push({ err, info }),
      });
      await pSteer;

      releaseFirst?.();
      releaseOther?.();
      await Promise.all([p1, pOther]);

      expect(client1.ops.filter((op) => op.op === "send")).toHaveLength(2);
      expect(client1.ops.filter((op) => op.op === "delete")).toEqual([
        { op: "delete", messageId: "msg-1", chatId: "CT_dm_chat-B1" },
      ]);
      const editsAfterSteerU1 = client1.ops.filter((op) => op.op === "edit").slice(editsBeforeSteerU1);
      expect(editsAfterSteerU1.some((op) => op.messageId === "msg-1")).toBe(false);
      expect(editsAfterSteerU1.at(-1)).toMatchObject({ messageId: "msg-2", text: "Final u1" });

      // Other DM lane (even sharing sessionKey) stays untouched on its single draft.
      expect(client2.ops.filter((op) => op.op === "send")).toHaveLength(1);
      expect(client2.ops.filter((op) => op.op === "delete")).toHaveLength(0);
      expect(client2.ops.filter((op) => op.op === "edit").at(-1)).toMatchObject({
        messageId: "msg-1",
        text: "Final u2",
      });
      expect(errors).toHaveLength(0);
    },
  );

  it("does not leak a steer rotation signal into a later sequential turn after turn 1 finishes (#432)", async () => {
    const client = makeProgressClient();
    let releaseFirst: (() => void) | undefined;
    let firstStartedResolve: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    let releaseSteerFinish: (() => void) | undefined;
    let steerEnteredResolve: (() => void) | undefined;
    const steerEntered = new Promise<void>((resolve) => {
      steerEnteredResolve = resolve;
    });
    const runtime = makeProgressRuntime(async (turn, raw) => {
      if (raw.messageId === "evt:leak-1") {
        firstStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        await turn.delivery.deliver({ text: "Answer 1" }, { kind: "final", final: true });
        return;
      }
      if (raw.messageId === "evt:leak-2") {
        steerEnteredResolve?.();
        await new Promise<void>((resolve) => {
          releaseSteerFinish = resolve;
        });
        return {
          admission: { kind: "dispatch" },
          dispatched: true,
          dispatchResult: {
            queuedFinal: false,
            deferredToActiveRun: "steer",
            counts: { tool: 0, block: 0, final: 0 },
          },
        };
      }
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Seq step 1",
        steps: [{ step: "First step", status: "in_progress" }],
      });
      await turn.replyOptions?.onPlanUpdate?.({
        phase: "update",
        explanation: "Seq step 2",
        steps: [{ step: "Second step", status: "in_progress" }],
      });
      await turn.delivery.deliver({ text: "Answer 3" }, { kind: "final", final: true });
    });

    const p1 = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "leak-1", message: "first task" }))!,
      client,
    });
    await firstStarted;

    const p2 = dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "leak-2", message: "late steer" }))!,
      client,
    });
    await steerEntered;

    // Turn 1 ends BEFORE Turn 2 resolves with deferredToActiveRun: "steer".
    releaseFirst?.();
    await p1;
    releaseSteerFinish?.();
    await p2;

    const sendsBeforeTurn3 = client.ops.filter((op) => op.op === "send").length;
    await dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "leak-3", message: "fresh turn" }))!,
      client,
    });

    expect(client.ops.filter((op) => op.op === "send")).toHaveLength(sendsBeforeTurn3 + 1);
    expect(client.ops.filter((op) => op.op === "delete")).toHaveLength(0);
    expect(client.ops.filter((op) => op.op === "edit").at(-1)).toMatchObject({
      messageId: "msg-2",
      text: "Answer 3",
    });
  });

  it("never suppresses an abort intent and releases the in-flight slot if turn 1 fails", async () => {
    const client = makeProgressClient();
    const dispatchedIds: string[] = [];
    let failFirst = true;
    const runtime = makeProgressRuntime(async (turn, raw) => {
      dispatchedIds.push(raw.messageId);
      if (failFirst && raw.messageId === "evt:fail-1") {
        failFirst = false;
        throw new Error("transient dispatch failure");
      }
      await turn.delivery.deliver({ text: `ok ${raw.messageId}` }, { kind: "final", final: true });
    });

    await expect(
      dispatchCliqInbound({
        runtime,
        cfg,
        account: progressAccount(),
        parsed: parseCliqWebhookPayload(dmPayload({ eventId: "fail-1", message: "retryable task" }))!,
        client,
      }),
    ).rejects.toThrow("transient dispatch failure");

    // Slot was released in finally -> a fresh-eventId retry succeeds.
    await dispatchCliqInbound({
      runtime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "fail-2", message: "retryable task" }))!,
      client,
    });
    expect(dispatchedIds).toEqual(["evt:fail-1", "evt:fail-2"]);

    // Overlapping abort intents are never suppressed.
    let releaseStop: (() => void) | undefined;
    let stopStartedResolve: (() => void) | undefined;
    const stopStarted = new Promise<void>((resolve) => {
      stopStartedResolve = resolve;
    });
    const abortDispatched: string[] = [];
    const abortRuntime = makeProgressRuntime(async (_turn, raw) => {
      abortDispatched.push(raw.messageId);
      if (raw.messageId === "evt:stop-1") {
        stopStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseStop = resolve;
        });
      }
    });
    const s1 = dispatchCliqInbound({
      runtime: abortRuntime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "stop-1", message: "/stop" }))!,
      client,
    });
    await stopStarted;
    const s2 = dispatchCliqInbound({
      runtime: abortRuntime,
      cfg,
      account: progressAccount(),
      parsed: parseCliqWebhookPayload(dmPayload({ eventId: "stop-2", message: "/stop" }))!,
      client,
    });
    releaseStop?.();
    await Promise.all([s1, s2]);
    expect(abortDispatched).toEqual(["evt:stop-1", "evt:stop-2"]);
  });

  describe("progress draft last-update time line (issue #386)", () => {
    const timeLineRe = /^_\d{2}:\d{2}:\d{2}_$/;

    it("appends italic local time to progress edits only and omits it from placeholder and final reply", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(2026, 11, 22, 15, 4, 5));
        const client = makeProgressClient();
        const runtime = makeProgressRuntime(async (turn) => {
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            explanation: "Reading repository files",
            steps: [{ step: "Inspect config", status: "in_progress" }],
          });
          vi.setSystemTime(new Date(2026, 11, 22, 15, 4, 19));
          await turn.replyOptions?.onItemEvent?.({
            kind: "preamble",
            phase: "end",
            itemId: "pre-time-1",
            progressText: "Writing summary",
          });
          await turn.delivery.deliver({ text: "Final clean answer." }, { kind: "final", final: true });
        });

        await dispatchCliqInbound({
          runtime,
          cfg,
          account: progressAccount(),
          parsed: parseCliqWebhookPayload(dmPayload({ eventId: "evt-time-1", message: "status" }))!,
          client,
        });

        const sends = client.ops.filter((op) => op.op === "send");
        const edits = client.ops.filter((op) => op.op === "edit");
        expect(sends).toHaveLength(1);
        expect(sends[0]?.text).toBe("💭 …");
        expect(sends[0]?.text).not.toMatch(/_\d{2}:\d{2}:\d{2}_/);

        expect(edits.length).toBeGreaterThanOrEqual(3);
        expect(edits[0]?.text.split("\n").at(-1)).toBe("_15:04:05_");
        expect(edits[1]?.text.split("\n").at(-1)).toBe("_15:04:19_");
        expect(edits.at(-1)?.text).toBe("Final clean answer.");
        expect(edits.at(-1)?.text).not.toMatch(/_\d{2}:\d{2}:\d{2}_/);
      } finally {
        vi.useRealTimers();
      }
    });

    it("omits the time line from failure notices, silent NO_REPLY cleanup, and partial previews", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(2026, 11, 22, 8, 9, 10));

        // Failure notice after a progress draft.
        const failClient = makeProgressClient();
        const failRuntime = makeProgressRuntime(async (turn) => {
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            steps: [{ step: "Working", status: "in_progress" }],
          });
          throw new Error("boom");
        });
        await expect(
          dispatchCliqInbound({
            runtime: failRuntime,
            cfg,
            account: progressAccount(),
            parsed: parseCliqWebhookPayload(dmPayload({ eventId: "evt-time-fail", message: "fail" }))!,
            client: failClient,
          }),
        ).rejects.toThrow("boom");
        const failEdits = failClient.ops.filter((op) => op.op === "edit");
        expect(failEdits[0]?.text.split("\n").at(-1)).toMatch(timeLineRe);
        expect(failEdits.at(-1)?.text).toBe("⚠️ Couldn't process that message.");
        expect(failEdits.at(-1)?.text).not.toMatch(/_\d{2}:\d{2}:\d{2}_/);

        // Silent NO_REPLY cleanup after a progress draft (unmentioned always-on group turn,
        // delete refused so it falls back to editing to " ").
        const silentClient = makeProgressClient();
        silentClient.deleteMessage.mockResolvedValueOnce(false);
        const silentRuntime = makeProgressRuntime(async (turn) => {
          await turn.replyOptions?.onPlanUpdate?.({
            phase: "update",
            steps: [{ step: "Checking", status: "in_progress" }],
          });
          return {
            admission: { kind: "dispatch" },
            dispatched: true,
            dispatchResult: { deliberateSilentTerminalReply: true, queuedFinal: false, counts: {} },
          };
        });
        await dispatchCliqInbound({
          runtime: silentRuntime,
          cfg,
          account: {
            ...progressAccount(),
            allowFrom: ["u1"],
            groups: { team: { requireMention: false } },
          },
          parsed: parseCliqWebhookPayload({
            handler: "participation",
            operation: "message_sent",
            eventId: "evt-time-silent",
            data: { message: "quiet check" },
            user: { id: "u1", name: "User One" },
            chat: {
              id: "CT_team",
              type: "channel",
              chat_type: "channel",
              channel_unique_name: "team",
            },
          })!,
          client: silentClient,
        });
        const silentSends = silentClient.ops.filter((op) => op.op === "send");
        const silentEdits = silentClient.ops.filter((op) => op.op === "edit");
        expect(silentSends[0]?.text.split("\n").at(-1)).toMatch(timeLineRe);
        expect(silentEdits.at(-1)?.text).toBe(" ");
        expect(silentEdits.at(-1)?.text).not.toMatch(/_\d{2}:\d{2}:\d{2}_/);

        // Partial preview mode never appends the progress time line.
        const partialClient = makeProgressClient();
        const partialRuntime = makeProgressRuntime(async (turn) => {
          await turn.replyOptions?.onPartialReply?.({ text: "Draft answer text" });
          await turn.delivery.deliver({ text: "Draft answer text complete." }, { kind: "final", final: true });
        });
        await dispatchCliqInbound({
          runtime: partialRuntime,
          cfg,
          account: {
            ...progressAccount(),
            streaming: { mode: "partial", progress: {} },
          },
          parsed: parseCliqWebhookPayload(dmPayload({ eventId: "evt-time-partial", message: "partial" }))!,
          client: partialClient,
        });
        for (const op of partialClient.ops) {
          if (op.op === "send" || op.op === "edit") {
            expect(op.text).not.toMatch(/_\d{2}:\d{2}:\d{2}_/);
          }
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("delivers final answer as a new message and retires draft when streaming.finalDelivery is new (#400)", async () => {
      const client = makeProgressClient();
      const runtime = makeProgressRuntime(async (turn) => {
        await turn.replyOptions?.onToolStart?.({ name: "Read" });
        await turn.delivery.deliver({ text: "Fresh final answer" }, { kind: "final", final: true });
      });
      await dispatchCliqInbound({
        runtime,
        cfg,
        account: {
          ...progressAccount(),
          streaming: { mode: "progress", progress: {}, finalDelivery: "new" },
        },
        parsed: parseCliqWebhookPayload(dmPayload({ eventId: "evt-final-new", message: "hello" }))!,
        client,
      });

      const ops = client.ops.map((op) => op.op);
      const sendTexts = client.ops.filter((op) => op.op === "send").map((op) => op.text);
      expect(sendTexts.at(-1)).toBe("Fresh final answer");
      expect(ops.lastIndexOf("send")).toBeLessThan(ops.indexOf("delete"));
      expect(client.ops.some((op) => op.op === "edit" && op.text === "Fresh final answer")).toBe(false);
    });

    it("keeps failure notice editing the placeholder in place when streaming.finalDelivery is new (#400)", async () => {
      const client = makeProgressClient();
      const runtime = makeProgressRuntime(async () => {
        // Emit no reply so cleanupStrayPlaceholder routes failureText through deliver.
      });
      await dispatchCliqInbound({
        runtime,
        cfg,
        account: {
          ...progressAccount(),
          streaming: { mode: "progress", progress: {}, finalDelivery: "new" },
        },
        parsed: parseCliqWebhookPayload(dmPayload({ eventId: "evt-final-new-fail", message: "oops" }))!,
        client,
      });

      const sends = client.ops.filter((op) => op.op === "send");
      const edits = client.ops.filter((op) => op.op === "edit");
      expect(sends).toHaveLength(1); // placeholder only
      expect(edits.at(-1)?.text).toBe("⚠️ Couldn't process that message.");
      expect(client.ops.filter((op) => op.op === "delete")).toHaveLength(0);
    });
  });
});

describe("captioned image payloads across handlers (issue #412)", () => {
  const channelChat = {
    id: "CT_channel_412",
    type: "channel",
    chat_type: "channel",
    channel_unique_name: "always-on",
    title: "#AlwaysOn",
  };
  const dmChat = { id: "CT_dm_412", type: "single" };
  const user = { id: "u-412", name: "Alice" };
  const imageFile = {
    id: "file-img-412",
    name: "screenshot.png",
    type: "image/png",
  };

  it("extracts caption from participation data.message.comment (attachment shape)", () => {
    const participationMessage = {
      id: "1734868800000_111",
      type: "attachment",
      file: imageFile,
      comment: "Look at this error",
    };
    const parsed = parseCliqWebhookPayload({
      handler: "participation",
      handlerSchema: "v7",
      operation: "message_sent",
      message: participationMessage,
      data: {
        message: participationMessage,
        time: 1734868800000,
      },
      user,
      chat: channelChat,
      eventId: "ev-412-part-comment",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.handler).toBe("participation");
    expect(parsed!.nativeMessageIdSource).toBe("message.id");
    expect(parsed!.text).toBe("Look at this error");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-412",
        fileName: "screenshot.png",
        mimeType: "image/png",
        caption: "Look at this error",
      },
    ]);
  });

  it("extracts caption from stringified participation data.message.comment", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "participation",
      handlerSchema: "v7",
      operation: "message_sent",
      data: {
        message: JSON.stringify({
          id: "1734868800000_112",
          type: "attachment",
          file: imageFile,
          comment: "Caption inside stringified JSON",
        }),
      },
      user,
      chat: channelChat,
      eventId: "ev-412-part-str",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("Caption inside stringified JSON");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-412",
        fileName: "screenshot.png",
        mimeType: "image/png",
        caption: "Caption inside stringified JSON",
      },
    ]);
  });

  it("extracts caption from participation data.message.content.comment (including stringified content)", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "participation",
      handlerSchema: "v7",
      operation: "message_sent",
      data: {
        message: {
          id: "1734868800000_113",
          type: "file",
          content: JSON.stringify({
            file: imageFile,
            comment: "Caption from content.comment",
          }),
        },
      },
      user,
      chat: channelChat,
      eventId: "ev-412-part-content",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("Caption from content.comment");
    expect(parsed!.attachments).toHaveLength(1);
    expect(parsed!.attachments[0]?.fileId).toBe("file-img-412");
    expect(parsed!.attachments[0]?.caption).toBe("Caption from content.comment");
  });

  it("extracts caption for message handler from message.content.comment and from message_details.message.comment", () => {
    const fromContent = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      message: {
        id: "1734868800000_211",
        type: "file",
        content: { file: imageFile, comment: "DM caption in content" },
      },
      user,
      chat: dmChat,
      eventId: "ev-412-msg-content",
    } as CliqWebhookPayload);
    expect(fromContent!.text).toBe("DM caption in content");
    expect(fromContent!.attachments[0]?.caption).toBe("DM caption in content");

    const fromDetails = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      message: "",
      attachments: [imageFile],
      message_details: {
        time: 1734868800000,
        message: {
          id: "1734868800000_212",
          type: "attachment",
          file: imageFile,
          comment: "DM caption in message_details",
        },
      },
      user,
      chat: dmChat,
      eventId: "ev-412-msg-details",
    } as CliqWebhookPayload);
    expect(fromDetails!.text).toBe("DM caption in message_details");
    expect(fromDetails!.attachments[0]?.caption).toBe("DM caption in message_details");
  });

  it("extracts caption for mention handler from message_details.message.comment and content.comment", () => {
    const fromComment = parseCliqWebhookPayload({
      handler: "mention",
      handlerSchema: "v7",
      message: "",
      attachments: [imageFile],
      message_details: {
        time: 1734868800000,
        message: {
          id: "1734868800000_311",
          type: "attachment",
          file: imageFile,
          comment: "@MyBot check this chart",
        },
      },
      user,
      chat: channelChat,
      eventId: "ev-412-mention-comment",
    } as CliqWebhookPayload);
    expect(fromComment!.handler).toBe("mention");
    expect(fromComment!.isMention).toBe(true);
    expect(fromComment!.text).toBe("@MyBot check this chart");
    expect(fromComment!.attachments[0]?.caption).toBe("@MyBot check this chart");

    const fromContentComment = parseCliqWebhookPayload({
      handler: "mention",
      handlerSchema: "v7",
      message: "",
      attachments: [imageFile],
      message_details: {
        time: 1734868800000,
        message: {
          id: "1734868800000_312",
          type: "file",
          content: {
            file: imageFile,
            comment: "@MyBot check content comment",
          },
        },
      },
      user,
      chat: channelChat,
      eventId: "ev-412-mention-content",
    } as CliqWebhookPayload);
    expect(fromContentComment!.text).toBe("@MyBot check content comment");
    expect(fromContentComment!.attachments[0]?.caption).toBe("@MyBot check content comment");
  });

  it("falls back to chat history for missing caption on participation image when replyContextRecovery is enabled", async () => {
    const parsed = parseCliqWebhookPayload({
      handler: "participation",
      handlerSchema: "v7",
      operation: "message_sent",
      data: {
        message: {
          id: "1734868800000_412",
          type: "attachment",
          file: imageFile,
        },
      },
      user,
      chat: channelChat,
      eventId: "ev-412-history-caption",
    } as CliqWebhookPayload)!;
    expect(parsed.text).toBe("<media:image>");

    const listChatMessages = vi.fn(async () => [
      {
        messageId: "1734868800000_412",
        chatId: "CT_channel_412",
        senderId: "u-412",
        text: "Recovered caption from history",
        file: { id: "file-img-412", name: "screenshot.png", type: "image/png" },
      },
    ]);
    let capturedCtx: Record<string, unknown> | undefined;
    const runtime: CliqRuntime = {
      channel: {
        routing: { resolveAgentRoute: vi.fn(() => ({ agentId: "main", sessionKey: "s-412" })) },
        session: {
          resolveStorePath: vi.fn(() => "/tmp/store"),
          recordInboundSession: vi.fn(),
        },
        reply: {
          resolveEnvelopeFormatOptions: vi.fn(() => ({})),
          formatAgentEnvelope: vi.fn((p: Record<string, unknown>) => String(p.body ?? "")),
          finalizeInboundContext: vi.fn((fields: Record<string, unknown>) => {
            capturedCtx = fields;
            return fields;
          }),
          dispatchReplyWithBufferedBlockDispatcher: vi.fn(async () => ({})),
        },
        inbound: {
          run: vi.fn(async ({ adapter }: { adapter: { ingest: (r: ParsedCliqInbound) => unknown; resolveTurn: (i: unknown, c: unknown, p: unknown) => unknown } }) => {
            const ingested = adapter.ingest(parsed);
            adapter.resolveTurn(ingested, "group", {});
            return {};
          }),
        },
        pairing: {
          buildPairingReply: vi.fn(() => ""),
          upsertPairingRequest: vi.fn(async () => ({ code: "0", created: false })),
        },
      },
    };
    const client = {
      sendMessage: vi.fn(async () => ({ messageId: "m-out", chatId: "CT_channel_412" })),
      sendCard: vi.fn(async () => ({ messageId: "m-card", chatId: "CT_channel_412" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "m-media", chatId: "CT_channel_412" })),
      editMessage: vi.fn(async () => ({ messageId: "m-out", chatId: "CT_channel_412" })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages,
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => ({
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        contentType: "image/png",
      })),
    };

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { allowFrom: ["*"] } } } as Parameters<typeof dispatchCliqInbound>[0]["cfg"],
      account: account({
        refreshToken: "rt-412",
        replyContextRecovery: { enabled: true },
        thinking: { mode: "off", text: "💭 …", animate: "off" },
      }),
      parsed,
      client,
    });

    expect(listChatMessages).toHaveBeenCalledWith("CT_channel_412", { limit: 50 });
    expect(capturedCtx?.Body).toBe("Recovered caption from history");
    expect(capturedCtx?.BodyForAgent).toBe("Recovered caption from history");
    expect(capturedCtx?.RawBody).toBe("Recovered caption from history");
    expect(capturedCtx?.CommandBody).toBe("Recovered caption from history");
    expect(capturedCtx?.MediaType).toBe("image/png");
    expect(capturedCtx?.MediaPaths).toHaveLength(1);
  });

  it("does not read chat history for missing caption when replyContextRecovery is disabled", async () => {
    const parsed = parseCliqWebhookPayload({
      handler: "participation",
      handlerSchema: "v7",
      operation: "message_sent",
      data: {
        message: {
          id: "1734868800000_413",
          type: "attachment",
          file: imageFile,
        },
      },
      user,
      chat: channelChat,
      eventId: "ev-412-no-recovery",
    } as CliqWebhookPayload)!;

    const listChatMessages = vi.fn(async () => []);
    let capturedCtx: Record<string, unknown> | undefined;
    const runtime: CliqRuntime = {
      channel: {
        routing: { resolveAgentRoute: vi.fn(() => ({ agentId: "main", sessionKey: "s-413" })) },
        session: {
          resolveStorePath: vi.fn(() => "/tmp/store"),
          recordInboundSession: vi.fn(),
        },
        reply: {
          resolveEnvelopeFormatOptions: vi.fn(() => ({})),
          formatAgentEnvelope: vi.fn((p: Record<string, unknown>) => String(p.body ?? "")),
          finalizeInboundContext: vi.fn((fields: Record<string, unknown>) => {
            capturedCtx = fields;
            return fields;
          }),
          dispatchReplyWithBufferedBlockDispatcher: vi.fn(async () => ({})),
        },
        inbound: {
          run: vi.fn(async () => ({})),
        },
        pairing: {
          buildPairingReply: vi.fn(() => ""),
          upsertPairingRequest: vi.fn(async () => ({ code: "0", created: false })),
        },
      },
    };
    const client = {
      sendMessage: vi.fn(async () => ({ messageId: "m-out", chatId: "CT_channel_412" })),
      sendCard: vi.fn(async () => ({ messageId: "m-card", chatId: "CT_channel_412" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "m-media", chatId: "CT_channel_412" })),
      editMessage: vi.fn(async () => ({ messageId: "m-out", chatId: "CT_channel_412" })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages,
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => ({
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        contentType: "image/png",
      })),
    };

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { allowFrom: ["*"] } } } as Parameters<typeof dispatchCliqInbound>[0]["cfg"],
      account: account({
        refreshToken: "rt-412",
        replyContextRecovery: { enabled: false },
        thinking: { mode: "off", text: "💭 …", animate: "off" },
      }),
      parsed,
      client,
    });

    expect(listChatMessages).not.toHaveBeenCalled();
    expect(capturedCtx?.Body).toBe("<media:image>");
  });
});

describe("remaining inbound media caption and attachment shapes (issue #413)", () => {
  const channelChat = {
    id: "CT_channel_413",
    type: "channel",
    chat_type: "channel",
    channel_unique_name: "always-on",
    title: "#AlwaysOn",
  };
  const dmChat = { id: "CT_dm_413", type: "single" };
  const user = { id: "u-413", name: "Alice" };
  const imageFile = {
    id: "file-img-413",
    name: "measure.png",
    type: "image/png",
  };

  it("extracts attachment and caption from mention message_details without top-level attachments", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "mention",
      handlerSchema: "v7",
      message: "",
      message_details: {
        time: 1734868800000,
        message: {
          id: "1734868800000_501",
          type: "attachment",
          file: imageFile,
          comment: "@MyBot measurement is 12.5 cm",
        },
      },
      user,
      chat: channelChat,
      eventId: "ev-413-mention-details-only",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.handler).toBe("mention");
    expect(parsed!.isMention).toBe(true);
    expect(parsed!.text).toBe("@MyBot measurement is 12.5 cm");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-413",
        fileName: "measure.png",
        mimeType: "image/png",
        caption: "@MyBot measurement is 12.5 cm",
      },
    ]);
  });

  it("keeps caption-less message_details-only mention attachment as <media:image> for history recovery", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "mention",
      handlerSchema: "v7",
      message: "",
      message_details: JSON.stringify({
        time: 1734868800000,
        message: JSON.stringify({
          id: "1734868800000_502",
          type: "attachment",
          file: imageFile,
        }),
      }),
      user,
      chat: channelChat,
      eventId: "ev-413-mention-details-nocap",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("<media:image>");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-413",
        fileName: "measure.png",
        mimeType: "image/png",
        caption: undefined,
      },
    ]);
  });

  it("prefers structured message_details.message.file over duplicate bare top-level attachments name", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      message: "",
      attachments: ["measure.png"],
      message_details: {
        time: 1734868800000,
        message: {
          id: "1734868800000_503",
          type: "attachment",
          file: imageFile,
          comment: "12.5 cm across",
        },
      },
      user,
      chat: channelChat,
      eventId: "ev-413-dedupe-bare-name",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("12.5 cm across");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-413",
        fileName: "measure.png",
        mimeType: "image/png",
        caption: "12.5 cm across",
      },
    ]);
  });

  it("extracts attachment and caption from participation data.message when top-level message is empty string", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "participation",
      handlerSchema: "v7",
      operation: "message_sent",
      message: "",
      data: {
        time: 1734868800000,
        message: {
          id: "1734868800000_504",
          type: "attachment",
          file: imageFile,
          comment: "Part empty top-level message",
        },
      },
      user,
      chat: channelChat,
      eventId: "ev-413-part-empty-msg",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("Part empty top-level message");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-413",
        fileName: "measure.png",
        mimeType: "image/png",
        caption: "Part empty top-level message",
      },
    ]);
  });

  it("decodes stringified participation data objects carrying attachment captions", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "participation",
      handlerSchema: "v7",
      operation: "message_sent",
      data: JSON.stringify({
        time: 1734868800000,
        message: {
          id: "1734868800000_505",
          type: "attachment",
          file: imageFile,
          comment: "Caption inside stringified data",
        },
      }),
      user,
      chat: channelChat,
      eventId: "ev-413-part-string-data",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("Caption inside stringified data");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-413",
        fileName: "measure.png",
        mimeType: "image/png",
        caption: "Caption inside stringified data",
      },
    ]);
  });

  it("does not let payload.content without comment shadow message.content.comment", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      content: { file: imageFile },
      message: {
        id: "1734868800000_506",
        type: "file",
        content: {
          file: imageFile,
          comment: "Unshadowed DM caption",
        },
      },
      user,
      chat: dmChat,
      eventId: "ev-413-content-shadow",
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("Unshadowed DM caption");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-413",
        fileName: "measure.png",
        mimeType: "image/png",
        caption: "Unshadowed DM caption",
      },
    ]);
  });

  it("unwraps params.message_details, params.comment, and params.data", () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      params: {
        message: { id: "1734868800000_507", text: "" },
        message_details: {
          time: 1734868800000,
          message: {
            id: "1734868800000_507",
            type: "attachment",
            file: imageFile,
            comment: "Caption inside params.message_details",
          },
        },
        user,
        chat: dmChat,
        eventId: "ev-413-params-details",
      },
    } as CliqWebhookPayload);

    expect(parsed).not.toBeNull();
    expect(parsed!.text).toBe("Caption inside params.message_details");
    expect(parsed!.attachments).toEqual([
      {
        fileId: "file-img-413",
        fileName: "measure.png",
        mimeType: "image/png",
        caption: "Caption inside params.message_details",
      },
    ]);
  });

  it("recovers caption from chat history for a post-merge multipart attachment carrying <file: name> placeholder", async () => {
    const parsed = parseCliqWebhookPayload({
      handler: "message",
      handlerSchema: "v7",
      message: "",
      attachments: ["measure.png"],
      message_details: {
        time: 1734868800000,
        message: { id: "1734868800000_508" },
      },
      user,
      chat: channelChat,
      eventId: "ev-413-multipart-history",
    } as CliqWebhookPayload)!;
    expect(parsed.text).toBe("<file: measure.png>");
    // Simulate index.ts merging multipart file bytes + mimeType after parse.
    parsed.attachments = [
      {
        fileName: "measure.png",
        mimeType: "image/png",
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      },
    ];

    const listChatMessages = vi.fn(async () => [
      {
        messageId: "1734868800000_508",
        chatId: "CT_channel_413",
        senderId: "u-413",
        text: "Recovered multipart caption",
        file: { id: "file-img-508", name: "measure.png", type: "image/png" },
      },
    ]);
    let capturedCtx: Record<string, unknown> | undefined;
    const runtime: CliqRuntime = {
      channel: {
        routing: { resolveAgentRoute: vi.fn(() => ({ agentId: "main", sessionKey: "s-508" })) },
        session: {
          resolveStorePath: vi.fn(() => "/tmp/store"),
          recordInboundSession: vi.fn(),
        },
        reply: {
          resolveEnvelopeFormatOptions: vi.fn(() => ({})),
          formatAgentEnvelope: vi.fn((p: Record<string, unknown>) => String(p.body ?? "")),
          finalizeInboundContext: vi.fn((fields: Record<string, unknown>) => {
            capturedCtx = fields;
            return fields;
          }),
          dispatchReplyWithBufferedBlockDispatcher: vi.fn(async () => ({})),
        },
        inbound: {
          run: vi.fn(async ({ adapter }: { adapter: { ingest: (r: ParsedCliqInbound) => unknown; resolveTurn: (i: unknown, c: unknown, p: unknown) => unknown } }) => {
            const ingested = adapter.ingest(parsed);
            adapter.resolveTurn(ingested, "group", {});
            return {};
          }),
        },
        pairing: {
          buildPairingReply: vi.fn(() => ""),
          upsertPairingRequest: vi.fn(async () => ({ code: "0", created: false })),
        },
      },
    };
    const client = {
      sendMessage: vi.fn(async () => ({ messageId: "m-out", chatId: "CT_channel_413" })),
      sendCard: vi.fn(async () => ({ messageId: "m-card", chatId: "CT_channel_413" })),
      sendMediaMessage: vi.fn(async () => ({ messageId: "m-media", chatId: "CT_channel_413" })),
      editMessage: vi.fn(async () => ({ messageId: "m-out", chatId: "CT_channel_413" })),
      resolveChannelChatId: vi.fn(async () => undefined),
      listChatMessages,
      deleteMessage: vi.fn(async () => true),
      downloadAttachment: vi.fn(async () => {
        throw new Error("should use multipart bytes");
      }),
    };

    await dispatchCliqInbound({
      runtime,
      cfg: { channels: { cliq: { allowFrom: ["*"] } } } as Parameters<typeof dispatchCliqInbound>[0]["cfg"],
      account: account({
        refreshToken: "rt-413",
        replyContextRecovery: { enabled: true },
        thinking: { mode: "off", text: "💭 …", animate: "off" },
      }),
      parsed,
      client,
    });

    expect(listChatMessages).toHaveBeenCalledWith("CT_channel_413", { limit: 50 });
    expect(capturedCtx?.BodyForAgent).toBe("<file: measure.png>\nRecovered multipart caption");
    expect(capturedCtx?.MediaType).toBe("image/png");
    expect(capturedCtx?.MediaPaths).toHaveLength(1);
  });
});
