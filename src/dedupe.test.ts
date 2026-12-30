import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  buildCliqDedupeKey,
  beginCliqActiveConversationTurn,
  beginCliqContentTurn,
  beginCliqInFlightEventTurn,
  claimCliqMessage,
  commitCliqMessage,
  releaseCliqMessage,
  resetCliqDedupeForTest,
  type CliqContentTurn,
} from "./dedupe.js";
import { parseCliqWebhookPayload, type ParsedCliqInbound } from "./inbound.js";

function parsed(overrides: Partial<ParsedCliqInbound> = {}): ParsedCliqInbound {
  return {
    text: "hello",
    messageId: "m1",
    timestamp: "2024-01-01T00:00:00Z",
    senderId: "u1",
    senderName: "Alice",
    chatId: "CT_dm_chat-B1",
    isGroup: false,
    isMention: false,
    mentionIds: [],
    attachments: [],
    handler: "message",
    ...overrides,
  };
}

const account = { accountId: "default" as string | null };
const accountAcct = { accountId: "acct-1" };

describe("buildCliqDedupeKey", () => {
  it("prefers messageId with namespace prefix", () => {
    expect(buildCliqDedupeKey(parsed(), account)).toBe("cliq:default:mid:m1");
  });

  it("scopes by accountId when present", () => {
    expect(buildCliqDedupeKey(parsed(), accountAcct)).toBe("cliq:acct-1:mid:m1");
  });

  it("falls back to sender:chat:text composite when messageId absent", () => {
    const p = parsed({ messageId: "" });
    expect(buildCliqDedupeKey(p, account)).toBe(
      "cliq:default:cmp:u1:CT_dm_chat-B1:hello",
    );
  });

  it("returns null when nothing stable to key on", () => {
    expect(buildCliqDedupeKey(parsed({ messageId: "", senderId: "" }), account)).toBeNull();
    expect(buildCliqDedupeKey(parsed({ messageId: "", chatId: "" }), account)).toBeNull();
    expect(buildCliqDedupeKey(parsed({ messageId: "", text: "" }), account)).toBeNull();
  });
});

describe("claimCliqMessage / commit / release", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
  });

  it("claims a fresh message id", async () => {
    const claim = await claimCliqMessage(parsed(), account);
    expect(claim).not.toBeNull();
    expect(claim!.kind).toBe("claimed");
    expect(claim!.key).toBe("cliq:default:mid:m1");
  });

  it("reports a duplicate after commit", async () => {
    const claim1 = await claimCliqMessage(parsed(), account);
    expect(claim1!.kind).toBe("claimed");
    await commitCliqMessage(claim1!.key);

    const claim2 = await claimCliqMessage(parsed(), account);
    expect(claim2!.kind).toBe("duplicate");
  });

  it("allows re-claim after release (retryable failure)", async () => {
    const claim1 = await claimCliqMessage(parsed(), account);
    expect(claim1!.kind).toBe("claimed");
    releaseCliqMessage(claim1!.key, new Error("boom"));

    const claim2 = await claimCliqMessage(parsed(), account);
    expect(claim2!.kind).toBe("claimed");
  });

  it("reports inflight for a concurrent claim of the same id", async () => {
    const claim1 = await claimCliqMessage(parsed(), account);
    expect(claim1!.kind).toBe("claimed");
    // Without committing/releasing, a second claim of the same key is inflight.
    const claim2 = await claimCliqMessage(parsed(), account);
    expect(claim2!.kind).toBe("inflight");
  });

  it("dedupes across distinct message ids independently", async () => {
    const a = await claimCliqMessage(parsed({ messageId: "a" }), account);
    const b = await claimCliqMessage(parsed({ messageId: "b" }), account);
    expect(a!.kind).toBe("claimed");
    expect(b!.kind).toBe("claimed");
    await commitCliqMessage(a!.key);
    await commitCliqMessage(b!.key);
    const a2 = await claimCliqMessage(parsed({ messageId: "a" }), account);
    expect(a2!.kind).toBe("duplicate");
  });

  it("scopes dedupe by account namespace", async () => {
    const c1 = await claimCliqMessage(parsed(), { accountId: "acct-a" });
    const c2 = await claimCliqMessage(parsed(), { accountId: "acct-b" });
    expect(c1!.kind).toBe("claimed");
    expect(c2!.kind).toBe("claimed");
    await commitCliqMessage(c1!.key);
    // Same message id under a different account is NOT a duplicate.
    const c1bis = await claimCliqMessage(parsed(), { accountId: "acct-a" });
    expect(c1bis!.kind).toBe("duplicate");
  });

  it("returns null (no dedupe) when no stable key", async () => {
    const p = parsed({ messageId: "", senderId: "", chatId: "" });
    const claim = await claimCliqMessage(p, account);
    expect(claim).toBeNull();
    // commit/release on null key are no-ops.
    await commitCliqMessage(null);
    releaseCliqMessage(null);
  });

  it("falls back to composite key dedupe when messageId absent", async () => {
    const p = parsed({ messageId: "" });
    const c1 = await claimCliqMessage(p, account);
    expect(c1!.kind).toBe("claimed");
    expect(c1!.key).toBe("cliq:default:cmp:u1:CT_dm_chat-B1:hello");
    await commitCliqMessage(c1!.key);
    const c2 = await claimCliqMessage(p, account);
    expect(c2!.kind).toBe("duplicate");
  });

  it("keys a caption-less file message by sender:chat:file:<names> (issue #84)", () => {
    const p = parsed({
      messageId: "",
      text: "",
      attachments: [{ fileName: "2020_03.png" }],
    });
    expect(buildCliqDedupeKey(p, account)).toBe(
      "cliq:default:cmp:u1:CT_dm_chat-B1:file:2020_03.png",
    );
  });

  it("keys a caption-less file message with multiple names by joined names", () => {
    const p = parsed({
      messageId: "",
      text: "",
      attachments: [{ fileName: "a.png" }, { fileName: "b.png" }],
    });
    expect(buildCliqDedupeKey(p, account)).toBe(
      "cliq:default:cmp:u1:CT_dm_chat-B1:file:a.png,b.png",
    );
  });

  it("dedupes a redelivered caption-less file message (issue #84)", async () => {
    const p = parsed({
      messageId: "",
      text: "",
      attachments: [{ fileName: "2020_03.png" }],
    });
    const c1 = await claimCliqMessage(p, account);
    expect(c1!.kind).toBe("claimed");
    expect(c1!.key).toBe("cliq:default:cmp:u1:CT_dm_chat-B1:file:2020_03.png");
    await commitCliqMessage(c1!.key);
    // Cliq redelivers the same upload ~20s later → deduped.
    const c2 = await claimCliqMessage(p, account);
    expect(c2!.kind).toBe("duplicate");
  });

  it("returns null for a caption-less file with no attachment names", () => {
    const p = parsed({ messageId: "", text: "", attachments: [{ fileName: "" }] });
    expect(buildCliqDedupeKey(p, account)).toBeNull();
  });

  it("uses the synthetic id (syn:...) as the dedupe key when parseCliqWebhookPayload generated one (issue #88)", async () => {
    // After issue #88, parseCliqWebhookPayload generates a synthetic
    // messageId for empty-id attachment messages. The dedupe layer uses
    // that synthetic id directly as the key (the `mid:` path).
    const syntheticId = "syn:a1b2c3d4e5f60718";
    const p = parsed({
      messageId: syntheticId,
      text: "<file: photo.png>",
      attachments: [{ fileName: "photo.png" }],
    });
    const c1 = await claimCliqMessage(p, account);
    expect(c1).not.toBeNull();
    expect(c1!.kind).toBe("claimed");
    expect(c1!.key).toBe(`cliq:default:mid:${syntheticId}`);
    await commitCliqMessage(c1!.key);
    // Redelivery with the same synthetic id → deduped (no self-conflict).
    const c2 = await claimCliqMessage(p, account);
    expect(c2!.kind).toBe("duplicate");
  });

  it("a synthetic-id message is deduped independently from a real-id message", async () => {
    const synthetic = parsed({ messageId: "syn:abc123" });
    const real = parsed({ messageId: "real-msg-id" });
    const c1 = await claimCliqMessage(synthetic, account);
    const c2 = await claimCliqMessage(real, account);
    expect(c1!.kind).toBe("claimed");
    expect(c2!.kind).toBe("claimed");
    expect(c1!.key).not.toBe(c2!.key);
  });
});

describe("dedupe TTL by key kind (issue #114)", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    resetCliqDedupeForTest();
  });

  const REDELIVERY_WINDOW_MS = 20_000;
  const PAST_CONTENT_TTL_MS = 5 * 60 * 1000;

  it("re-claims an identical slash command sent again well after the redelivery window (synthetic id)", async () => {
    const payload = {
      handler: "message",
      message: "/status",
      user: { id: "fake-user", name: "Test User" },
      chat: { id: "fake-chat", type: "dm" },
    };
    const command = parseCliqWebhookPayload(payload);
    expect(command).not.toBeNull();
    expect(command!.messageId).toMatch(/^syn:/);

    const sameCommandAgain = parseCliqWebhookPayload(payload);
    expect(sameCommandAgain).not.toBeNull();
    expect(sameCommandAgain!.messageId).toBe(command!.messageId);

    const first = await claimCliqMessage(command!, account);
    expect(first!.kind).toBe("claimed");
    await commitCliqMessage(first!.key);

    vi.advanceTimersByTime(REDELIVERY_WINDOW_MS);
    const redelivery = await claimCliqMessage(sameCommandAgain!, account);
    expect(redelivery!.kind).toBe("duplicate");

    vi.advanceTimersByTime(PAST_CONTENT_TTL_MS);
    const resend = await claimCliqMessage(sameCommandAgain!, account);
    expect(resend!.kind).toBe("claimed");
  });

  it("re-claims an identical slash command sent again well after the redelivery window (composite key)", async () => {
    const command = parsed({ messageId: "", text: "/new" });

    const first = await claimCliqMessage(command, account);
    expect(first!.kind).toBe("claimed");
    expect(first!.key).toBe("cliq:default:cmp:u1:CT_dm_chat-B1:/new");
    await commitCliqMessage(first!.key);

    vi.advanceTimersByTime(REDELIVERY_WINDOW_MS);
    const redelivery = await claimCliqMessage(command, account);
    expect(redelivery!.kind).toBe("duplicate");

    vi.advanceTimersByTime(PAST_CONTENT_TTL_MS);
    const resend = await claimCliqMessage(command, account);
    expect(resend!.kind).toBe("claimed");
  });

  it("keeps deduping a redelivered caption-less file message inside the redelivery window (issue #84)", async () => {
    const upload = parsed({
      messageId: "",
      text: "",
      attachments: [{ fileName: "quarterly.png" }],
    });

    const first = await claimCliqMessage(upload, account);
    expect(first!.kind).toBe("claimed");
    await commitCliqMessage(first!.key);

    vi.advanceTimersByTime(REDELIVERY_WINDOW_MS);
    const redelivery = await claimCliqMessage(upload, account);
    expect(redelivery!.kind).toBe("duplicate");
  });

  it("keeps the long TTL for a real message id, which is unique per message", async () => {
    const real = parsed({ messageId: "real-msg-1" });

    const first = await claimCliqMessage(real, account);
    expect(first!.kind).toBe("claimed");
    await commitCliqMessage(first!.key);

    vi.advanceTimersByTime(PAST_CONTENT_TTL_MS);
    const redelivery = await claimCliqMessage(real, account);
    expect(redelivery!.kind).toBe("duplicate");
  });

  it("keeps the long TTL for the synthetic welcome id so a subscriber is never greeted twice", async () => {
    const welcome = parsed({ messageId: "welcome:u1", text: "", attachments: [] });

    const first = await claimCliqMessage(welcome, account);
    expect(first!.kind).toBe("claimed");
    await commitCliqMessage(first!.key);

    vi.advanceTimersByTime(PAST_CONTENT_TTL_MS);
    const redelivery = await claimCliqMessage(welcome, account);
    expect(redelivery!.kind).toBe("duplicate");
  });
});

describe("beginCliqContentTurn (issue #123)", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
  });

  function contentMessage(text = "explain this"): ParsedCliqInbound {
    const message = parseCliqWebhookPayload({
      handler: "message",
      message: text,
      user: { id: "u-1", name: "Alice" },
      chat: { id: "CT_dm", type: "dm" },
    });
    expect(message).not.toBeNull();
    expect(message!.messageId).toMatch(/^syn:/);
    return message!;
  }

  it("reports no equivalent turn in flight for the first content-derived delivery", () => {
    const turn = beginCliqContentTurn(contentMessage(), account);
    expect(turn).not.toBeNull();
    expect(turn!.hadInFlightTurn).toBe(false);
    turn!.finish();
  });

  it("reports an equivalent turn in flight for a redelivery of the same content", () => {
    const first = beginCliqContentTurn(contentMessage(), account);
    expect(first!.hadInFlightTurn).toBe(false);

    const redelivery = beginCliqContentTurn(contentMessage(), account);
    expect(redelivery!.hadInFlightTurn).toBe(true);

    redelivery!.finish();
    first!.finish();
  });

  it("clears the in-flight marker once the original turn finishes", () => {
    const first = beginCliqContentTurn(contentMessage(), account);
    first!.finish();

    const later = beginCliqContentTurn(contentMessage(), account);
    expect(later!.hadInFlightTurn).toBe(false);
    later!.finish();
  });

  it("keeps distinct senders, chats and texts independent", () => {
    const alice = beginCliqContentTurn(contentMessage("same words"), account);
    expect(alice!.hadInFlightTurn).toBe(false);

    const otherText = beginCliqContentTurn(contentMessage("different words"), account);
    expect(otherText!.hadInFlightTurn).toBe(false);

    const otherAccount = beginCliqContentTurn(contentMessage("same words"), {
      accountId: "acct-b",
    });
    expect(otherAccount!.hadInFlightTurn).toBe(false);

    otherAccount!.finish();
    otherText!.finish();
    alice!.finish();
  });

  it("does not track a real Cliq message id (not content-derived)", () => {
    const turn: CliqContentTurn | null = beginCliqContentTurn(
      parsed({ messageId: "real-1" }),
      account,
    );
    expect(turn).toBeNull();
  });

  it("does not track a Deluge eventId as content-derived (issue #196)", () => {
    const turn: CliqContentTurn | null = beginCliqContentTurn(
      parsed({ messageId: "evt:abc123", text: "/new" }),
      account,
    );
    expect(turn).toBeNull();
  });
});

describe("Deluge eventId handoff (issue #196)", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    resetCliqDedupeForTest();
  });

  it("lets two identical commands through when each has its own eventId", async () => {
    const first = parseCliqWebhookPayload({
      handler: "message",
      message: "/new",
      eventId: "delivery-1",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    });
    const second = parseCliqWebhookPayload({
      handler: "message",
      message: "/new",
      eventId: "delivery-2",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    });
    expect(first!.messageId).toBe("evt:delivery-1");
    expect(second!.messageId).toBe("evt:delivery-2");

    const c1 = await claimCliqMessage(first!, account);
    expect(c1!.kind).toBe("claimed");
    await commitCliqMessage(c1!.key);
    const c2 = await claimCliqMessage(second!, account);
    expect(c2!.kind).toBe("claimed");
  });

  it("dedupes an exact webhook replay of the same eventId past the content TTL", async () => {
    const payload = {
      handler: "message",
      message: "/new",
      eventId: "same-delivery",
      user: { id: "u1", name: "Alice" },
      chat: { id: "CT_dm" },
    };
    const first = parseCliqWebhookPayload(payload);
    const replay = parseCliqWebhookPayload(payload);
    expect(first!.messageId).toBe(replay!.messageId);

    const c1 = await claimCliqMessage(first!, account);
    expect(c1!.kind).toBe("claimed");
    await commitCliqMessage(c1!.key);

    vi.advanceTimersByTime(5 * 60 * 1000);
    const c2 = await claimCliqMessage(replay!, account);
    expect(c2!.kind).toBe("duplicate");
    expect(c2!.key).toBe("cliq:default:mid:evt:same-delivery");
  });
});

describe("beginCliqInFlightEventTurn (issue #363)", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
  });

  it("flags a concurrent Deluge retry with a fresh eventId and clears on finish", () => {
    const first = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:151802-111", text: "Run check ISS210-FRANZI-20261211" }),
      account,
    );
    expect(first).not.toBeNull();
    expect(first!.duplicateOfInFlight).toBe(false);

    const retry = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:151821-222", text: "Run check ISS210-FRANZI-20261211" }),
      account,
    );
    expect(retry).not.toBeNull();
    expect(retry!.duplicateOfInFlight).toBe(true);
    expect(retry!.activeMessageId).toBe("evt:151802-111");

    // Calling retry.finish() must not release the active first turn.
    retry!.finish();
    const stillActive = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:151825-333", text: "Run check ISS210-FRANZI-20261211" }),
      account,
    );
    expect(stillActive!.duplicateOfInFlight).toBe(true);

    // Releasing the first turn allows a deliberate sequential repeat.
    first!.finish();
    const sequential = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:151930-444", text: "Run check ISS210-FRANZI-20261211" }),
      account,
    );
    expect(sequential!.duplicateOfInFlight).toBe(false);
    sequential!.finish();
  });

  it("keeps distinct text, sender, chat, account, and attachment bytes independent", () => {
    const base = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:a1", text: "same text" }),
      account,
    );
    expect(base!.duplicateOfInFlight).toBe(false);

    const diffText = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:a2", text: "other text" }),
      account,
    );
    const diffSender = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:a3", text: "same text", senderId: "u2" }),
      account,
    );
    const diffChat = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:a4", text: "same text", chatId: "CT_other" }),
      account,
    );
    const diffAccount = beginCliqInFlightEventTurn(
      parsed({ messageId: "evt:a5", text: "same text" }),
      { accountId: "other-acct" },
    );
    const img1 = beginCliqInFlightEventTurn(
      parsed({
        messageId: "evt:img1",
        text: "<media:image>",
        attachments: [{ fileName: "shot.png", bytes: new Uint8Array([1, 2, 3]) }],
      }),
      account,
    );
    const img2 = beginCliqInFlightEventTurn(
      parsed({
        messageId: "evt:img2",
        text: "<media:image>",
        attachments: [{ fileName: "shot.png", bytes: new Uint8Array([4, 5, 6]) }],
      }),
      account,
    );

    expect(diffText!.duplicateOfInFlight).toBe(false);
    expect(diffSender!.duplicateOfInFlight).toBe(false);
    expect(diffChat!.duplicateOfInFlight).toBe(false);
    expect(diffAccount!.duplicateOfInFlight).toBe(false);
    expect(img1!.duplicateOfInFlight).toBe(false);
    expect(img2!.duplicateOfInFlight).toBe(false);

    base!.finish();
    diffText!.finish();
    diffSender!.finish();
    diffChat!.finish();
    diffAccount!.finish();
    img1!.finish();
    img2!.finish();
  });

  it("ignores native message ids, synthetic syn: ids, and textless empty events", () => {
    expect(
      beginCliqInFlightEventTurn(parsed({ messageId: "real-msg-1", text: "hi" }), account),
    ).toBeNull();
    expect(
      beginCliqInFlightEventTurn(parsed({ messageId: "syn:abcdef", text: "hi" }), account),
    ).toBeNull();
    expect(
      beginCliqInFlightEventTurn(parsed({ messageId: "evt:empty", text: "   ", attachments: [] }), account),
    ).toBeNull();
  });
});

describe("beginCliqActiveConversationTurn (issue #385)", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
  });

  it("tracks overlapping DM turns per (account, sessionKey, target) and clears idempotently", () => {
    const first = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    });
    expect(first?.hadActiveTurn).toBe(false);

    const second = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    });
    expect(second?.hadActiveTurn).toBe(true);

    // Distinct user sharing sessionKey (e.g. dmScope: main), distinct session, or distinct account stay independent.
    const otherTarget = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u2",
    });
    const otherSession = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u3",
      target: "u1",
    });
    const otherAccount = beginCliqActiveConversationTurn({
      accountId: "other",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    });
    expect(otherTarget?.hadActiveTurn).toBe(false);
    expect(otherSession?.hadActiveTurn).toBe(false);
    expect(otherAccount?.hadActiveTurn).toBe(false);

    // Calling finish twice on first must not drop second's slot.
    first?.finish();
    first?.finish();
    const thirdWhileSecondActive = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    });
    expect(thirdWhileSecondActive?.hadActiveTurn).toBe(true);

    second?.finish();
    thirdWhileSecondActive?.finish();
    otherTarget?.finish();
    otherSession?.finish();
    otherAccount?.finish();

    const sequential = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    });
    expect(sequential?.hadActiveTurn).toBe(false);
    sequential?.finish();
  });

  it("returns null when sessionKey or target is missing", () => {
    expect(
      beginCliqActiveConversationTurn({ accountId: "default", sessionKey: "", target: "u1" }),
    ).toBeNull();
    expect(
      beginCliqActiveConversationTurn({ accountId: "default", sessionKey: "s1", target: "  " }),
    ).toBeNull();
  });

  it("signals progress-draft rotation only to active peer turns on the same lane (#432)", () => {
    const turn1 = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    })!;
    const turn2 = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    })!;
    const otherTarget = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u2",
    })!;
    const otherAccount = beginCliqActiveConversationTurn({
      accountId: "other",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    })!;
    const otherSession = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u3",
      target: "u1",
    })!;

    expect(turn2.requestPeerProgressDraftRotation()).toBe(1);
    expect(turn1.hasProgressDraftRotation()).toBe(true);
    expect(turn2.hasProgressDraftRotation()).toBe(false);
    expect(otherTarget.hasProgressDraftRotation()).toBe(false);
    expect(otherAccount.hasProgressDraftRotation()).toBe(false);
    expect(otherSession.hasProgressDraftRotation()).toBe(false);

    // Consuming clears the signal; a second steer re-arms it.
    expect(turn1.consumeProgressDraftRotation()).toBe(true);
    expect(turn1.consumeProgressDraftRotation()).toBe(false);
    expect(turn1.hasProgressDraftRotation()).toBe(false);
    expect(turn2.requestPeerProgressDraftRotation()).toBe(1);
    expect(turn1.hasProgressDraftRotation()).toBe(true);

    // Once turn1 finishes, its slot is gone and later signals cannot leak into turn3.
    turn1.finish();
    expect(turn1.hasProgressDraftRotation()).toBe(false);
    expect(turn1.consumeProgressDraftRotation()).toBe(false);
    expect(turn2.requestPeerProgressDraftRotation()).toBe(0);
    turn2.finish();

    const turn3 = beginCliqActiveConversationTurn({
      accountId: "default",
      sessionKey: "agent:main:cliq:direct:u1",
      target: "u1",
    })!;
    expect(turn3.hadActiveTurn).toBe(false);
    expect(turn3.hasProgressDraftRotation()).toBe(false);
    turn3.finish();
    otherTarget.finish();
    otherAccount.finish();
    otherSession.finish();
  });
});
