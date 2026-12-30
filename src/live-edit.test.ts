import { afterEach, describe, it, expect, vi } from "vitest";
import {
  clearLiveEditProgressDraft,
  createLiveEditDeliver,
  deleteLiveEditProgressDraft,
  deletePlaceholderDraft,
  getLiveEditDeliverStats,
  getLiveEditPlaceholderConsumed,
  getLiveEditProgressDraftActive,
  editStatusCardPhase,
} from "./live-edit.js";
import { CliqClient } from "./client.js";
import { CliqSendError } from "./send-retry.js";
import type { CliqLogger } from "./logger.js";
import { DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES } from "./media-limits.js";

/** A minimal fake client recording sendMessage/editMessage calls. */
interface FakeClient {
  sends: { to: string; text: string; isDm?: boolean }[];
  edits: { chatId: string; messageId: string; text: string }[];
  deletes: { chatId: string; messageId: string }[];
  chatIdResolves: { name: string; chatId: string | undefined }[];
  messageListCalls: { chatId: string; limit?: number }[];
  cardSends: {
    to: string;
    text?: string;
    isDm?: boolean;
    buttons?: unknown[];
    theme?: string;
    pollOptions?: string[];
  }[];
  mediaSends: {
    to: string;
    text?: string;
    isDm?: boolean;
    fileName: string;
    mimeType?: string;
    bytes: number;
  }[];
  sendMessage: (opts: { to: string; text: string; isDm?: boolean }) => Promise<{
    messageId?: string;
    chatId?: string;
  }>;
  editMessage: (opts: {
    chatId: string;
    messageId: string;
    text: string;
  }) => Promise<{ messageId?: string; chatId?: string }>;
  resolveChannelChatId: (name: string) => Promise<string | undefined>;
  listChatMessages: (
    chatId: string,
    opts?: { limit?: number },
  ) => Promise<{ messageId: string; chatId: string; text?: string }[]>;
  deleteMessage: (opts: { chatId: string; messageId: string }) => Promise<boolean>;
  sendCard: (opts: {
    to: string;
    text?: string;
    isDm?: boolean;
    buttons?: unknown[];
    theme?: string;
    pollOptions?: string[];
  }) => Promise<{ messageId?: string; chatId?: string }>;
  sendMediaMessage: (opts: {
    to: string;
    text?: string;
    isDm?: boolean;
    attachment: { bytes: Uint8Array; fileName: string; mimeType?: string };
  }) => Promise<{ messageId?: string }>;
}

function makeFakeClient(opts: {
  dmChatId?: string;
  editFails?: boolean;
  channelChatId?: string | undefined;
  recentMessages?: { messageId: string; chatId: string; text?: string }[];
  channelResolveFails?: boolean;
  deleteFails?: boolean;
  dmSendFails?: boolean;
  groupSendWithoutId?: boolean;
  cardSendFails?: boolean;
  cardChatId?: string;
  mediaSendFails?: boolean;
  deleteBehavior?: (call: number, target: { chatId: string; messageId: string }) => boolean | Promise<boolean>;
} = {}): FakeClient & Pick<
  CliqClient,
  "sendMessage" | "editMessage" | "resolveChannelChatId" | "listChatMessages" | "deleteMessage" | "sendCard" | "sendMediaMessage"
> & Partial<Pick<CliqClient, "deletePlaceholderCleanup">> {
  const sends: { to: string; text: string; isDm?: boolean }[] = [];
  const edits: { chatId: string; messageId: string; text: string }[] = [];
  const deletes: { chatId: string; messageId: string }[] = [];
  const chatIdResolves: { name: string; chatId: string | undefined }[] = [];
  const messageListCalls: { chatId: string; limit?: number }[] = [];
  const mediaSends: FakeClient["mediaSends"] = [];
  const cardSends: {
    to: string;
    text?: string;
    isDm?: boolean;
    buttons?: unknown[];
    theme?: string;
    pollOptions?: string[];
  }[] = [];
  const fake: FakeClient = {
    sends,
    edits,
    deletes,
    chatIdResolves,
    messageListCalls,
    mediaSends,
    cardSends,
    sendMessage: vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
      if (opts.dmSendFails) throw new Error("send rejected");
      sends.push(o);
      // DM send: respond with message_details-style ref (chatId present).
      // Group send: respond with only a top-level id (no chatId).
      return o.isDm
        ? { messageId: `m${sends.length}`, chatId: opts.dmChatId ?? `chat-${o.to}` }
        : opts.groupSendWithoutId ? {} : { messageId: `m${sends.length}` };
    }),
    editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => {
      edits.push(o);
      if (opts.editFails) throw new Error("edit rejected");
      return { messageId: o.messageId, chatId: o.chatId };
    }),
    resolveChannelChatId: vi.fn(async (name: string) => {
      const result = opts.channelResolveFails ? undefined : (opts.channelChatId ?? undefined);
      chatIdResolves.push({ name, chatId: result });
      return result;
    }),
    listChatMessages: vi.fn(async (chatId: string, callOpts?: { limit?: number }) => {
      messageListCalls.push({ chatId, limit: callOpts?.limit });
      return opts.recentMessages ?? [];
    }),
    deleteMessage: vi.fn(async (o: { chatId: string; messageId: string }) => {
      deletes.push(o);
      if (opts.deleteBehavior) return opts.deleteBehavior(deletes.length, o);
      if (opts.deleteFails) throw new Error("delete rejected");
      return true;
    }),
    sendMediaMessage: vi.fn(
      async (o: {
        to: string;
        text?: string;
        isDm?: boolean;
        attachment: { bytes: Uint8Array; fileName: string; mimeType?: string };
      }) => {
        if (opts.mediaSendFails) throw new Error("media send rejected");
        mediaSends.push({
          to: o.to,
          text: o.text,
          isDm: o.isDm,
          fileName: o.attachment.fileName,
          mimeType: o.attachment.mimeType,
          bytes: o.attachment.bytes.byteLength,
        });
        return { messageId: `md${mediaSends.length}` };
      },
    ),
    sendCard: vi.fn(async (o) => {
      if (opts.cardSendFails) throw new Error("card send rejected");
      cardSends.push(o);
      // A card post returns the same shape as a bot-message send.
      return o.isDm
        ? { messageId: `c${cardSends.length}`, chatId: opts.cardChatId ?? opts.dmChatId ?? `chat-${o.to}` }
        : { messageId: `c${cardSends.length}` };
    }),
  };
  return fake;
}

describe("createLiveEditDeliver — disabled (legacy)", () => {
  it("sends each block as a separate message", async () => {
    const fake = makeFakeClient();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
    });
    await deliver({ text: "block one" });
    await deliver({ text: "block two" });
    expect(fake.sends).toHaveLength(2);
    expect(fake.sends[0].text).toBe("block one");
    expect(fake.sends[1].text).toBe("block two");
    expect(fake.edits).toHaveLength(0);
  });

  it("chunks a single reply exceeding the char limit", async () => {
    const fake = makeFakeClient();
    const long = "a".repeat(6000);
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      charLimit: 5000,
    });
    await deliver({ text: long });
    // One send call would exceed 5000 → chunked into two messages.
    expect(fake.sends).toHaveLength(2);
    expect(fake.sends[0].text.length).toBeLessThanOrEqual(5000);
    expect(fake.sends[1].text.length).toBeLessThanOrEqual(5000);
    expect(fake.sends[0].text + fake.sends[1].text).toContain("a".repeat(100));
  });

  it("skips empty/missing text payloads", async () => {
    const fake = makeFakeClient();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
    });
    await deliver({});
    await deliver({ text: "" });
    expect(fake.sends).toHaveLength(0);
  });
});

describe("createLiveEditDeliver — enabled (live-edit)", () => {
  it("sends the first block then edits in place for subsequent blocks (DM)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "hello" });
    await deliver({ text: "world" });
    await deliver({ text: "more" });
    // First block: one send. Subsequent: two edits. No extra sends.
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("hello");
    expect(fake.edits).toHaveLength(2);
    // Edit text is the accumulated plain text markdown-converted.
    expect(fake.edits[0].text).toBe("hello\n\nworld");
    expect(fake.edits[1].text).toBe("hello\n\nworld\n\nmore");
    // Edit targets the chatId/messageId returned by the DM send.
    expect(fake.edits[0].chatId).toBe("chat-u1");
    expect(fake.edits[0].messageId).toBe("m1");
  });

  it("starts a new message when accumulated text overflows the limit", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 30,
    });
    await deliver({ text: "first" });
    // Fits into the draft → edit.
    await deliver({ text: "second block here" });
    // Appended to the accumulated text, exceeds 30 → new message with just
    // this block (which alone fits).
    await deliver({ text: "overflow now please" });
    expect(fake.sends).toHaveLength(2);
    expect(fake.edits).toHaveLength(1);
    expect(fake.sends[1].text).toBe("overflow now please");
  });

  it("edits again on a block after an overflow reset (new draft)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 30,
    });
    await deliver({ text: "first" });
    await deliver({ text: "second block here" }); // edit
    await deliver({ text: "overflow now please" }); // overflow → new draft
    await deliver({ text: "tail" }); // edit the new draft
    expect(fake.sends).toHaveLength(2);
    expect(fake.edits).toHaveLength(2);
    expect(fake.edits[1].text).toBe("overflow now please\n\ntail");
    // Edit targets the SECOND message's ref (m2 / chat-u1).
    expect(fake.edits[1].messageId).toBe("m2");
  });

  it("delivers a single over-limit block as separate non-editable messages", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 50,
    });
    // A single block that itself exceeds the cap → chunked into 2 sends,
    // no editable draft retained.
    await deliver({ text: "x".repeat(60) });
    expect(fake.sends).toHaveLength(2);
    expect(fake.edits).toHaveLength(0);
    // A follow-up small block starts a fresh draft (send, not edit).
    await deliver({ text: "after" });
    expect(fake.sends).toHaveLength(3);
    expect(fake.edits).toHaveLength(0);
    expect(fake.sends[2].text).toBe("after");
  });

  it("falls back to a new message when edit fails", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "hello" });
    await deliver({ text: "world" });
    // First block: send. Edit fails → fallback send of accumulated text.
    expect(fake.sends).toHaveLength(2);
    expect(fake.edits).toHaveLength(1);
    expect(fake.sends[1].text).toBe("hello\n\nworld");
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.editFailures).toBe(1);
  });

  it("group posts resolve the channel chat id via resolveChannelChatId for edits", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
    });
    await deliver({ text: "first" });
    await deliver({ text: "second" });
    // The channel unique name was resolved to a chat id once after the send.
    expect(fake.chatIdResolves).toHaveLength(1);
    expect(fake.chatIdResolves[0].name).toBe("dev-team");
    expect(fake.chatIdResolves[0].chatId).toBe("CT_dev_team");
    // Edit targets the resolved chat id (NOT the channel unique name).
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].chatId).toBe("CT_dev_team");
    expect(fake.edits[0].messageId).toBe("m1");
  });

  it("group posts with no resolvable chat id leave the draft non-editable", async () => {
    const fake = makeFakeClient({ channelChatId: undefined });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
    });
    await deliver({ text: "first" });
    await deliver({ text: "second" });
    // Resolution returned undefined → no draftChatId → each block is a fresh
    // send, and each group send re-attempts resolution (negatives are not
    // cached, since a missing channel may become available later).
    expect(fake.chatIdResolves).toHaveLength(2);
    expect(fake.edits).toHaveLength(0);
    expect(fake.sends).toHaveLength(2);
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.editFailures).toBe(0);
  });

  it("group edit failure recovers via listChatMessages then retries", async () => {
    // First edit fails (wrong chat id), but listChatMessages returns the
    // canonical editable ref with a different chat id → retry succeeds.
    let editCalls = 0;
    const fake = makeFakeClient({
      channelChatId: "CT_dev_team",
      recentMessages: [{ messageId: "m1", chatId: "CT_real_chat" }],
    });
    const edits = fake.edits;
    fake.editMessage = vi.fn(async (o) => {
      editCalls++;
      edits.push(o);
      if (editCalls === 1) throw new Error("wrong chat id");
      return { messageId: o.messageId, chatId: o.chatId };
    });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
    });
    await deliver({ text: "first" });
    await deliver({ text: "second" });
    // First edit (with resolved chat id) failed → recovery listed messages
    // → second edit (with recovered chat id) succeeded.
    expect(edits).toHaveLength(2);
    expect(edits[0].chatId).toBe("CT_dev_team");
    expect(edits[1].chatId).toBe("CT_real_chat");
    expect(fake.messageListCalls).toHaveLength(1);
    expect(fake.messageListCalls[0].chatId).toBe("CT_dev_team");
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.edits).toBe(1); // the recovered retry counts as a successful edit
    expect(stats?.editFailures).toBe(0);
  });

  it("group edit failure with no recoverable ref degrades to a new message", async () => {
    const fake = makeFakeClient({
      channelChatId: "CT_dev_team",
      editFails: true,
      recentMessages: [],
    });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
    });
    await deliver({ text: "first" });
    await deliver({ text: "second" });
    expect(fake.sends).toHaveLength(2);
    expect(fake.sends[1].text).toBe("first\n\nsecond");
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.editFailures).toBe(1);
  });

  it("converts markdown on send and edit", async () => {
    const fake = makeFakeClient({ dmChatId: "c1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "**bold** start" });
    await deliver({ text: "_italic_ next" });
    expect(fake.sends[0].text).toBe("*bold* start");
    // Accumulated plain text is converted as a whole on edit.
    expect(fake.edits[0].text).toBe("*bold* start\n\n_italic_ next");
  });

  it("exposes send/edit/failure stats", async () => {
    const fake = makeFakeClient({ dmChatId: "c1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "a" });
    await deliver({ text: "b" });
    await deliver({ text: "c" });
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats).toBeDefined();
    expect(stats!.sends).toBe(1);
    expect(stats!.edits).toBe(2);
    expect(stats!.editFailures).toBe(0);
  });

  it("skips an edit when a repeated block does not change the accumulated content", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "hello" });
    await deliver({ text: "world" });
    await deliver({ text: "world" });
    expect(fake.sends).toHaveLength(1);
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].text).toBe("hello\n\nworld");
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.edits).toBe(1);
    expect(stats?.skippedUnchanged).toBe(1);
  });

  it("throttles preview edits and coalesces the latest pending block", async () => {
    let now = 1_000;
    const sleeps: number[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 1_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await deliver({ text: "hello" });
    now += 10;
    const second = deliver({ text: "world" });
    now += 10;
    const third = deliver({ text: "more" });
    await Promise.all([second, third]);
    expect(fake.sends).toHaveLength(1);
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].text).toBe("hello\n\nworld\n\nmore");
    expect(sleeps.some((ms) => ms > 0)).toBe(true);
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.edits).toBe(1);
    expect(stats?.coalesced).toBeGreaterThanOrEqual(1);
  });

  it("does not send a new message from a snapshot when there is no draft", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
    });
    await deliver({ text: "Hel" }, { snapshot: true });
    await deliver({ text: "Hello world" }, { snapshot: true });
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits).toHaveLength(0);
    await deliver({ text: "Hello world, this is the answer." }, { final: true });
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("Hello world, this is the answer.");
  });

  it("does not overflow the draft from a partial snapshot", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 10,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      minEditIntervalMs: 0,
    });
    await deliver({ text: "12345678901" }, { snapshot: true });
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits).toHaveLength(0);
    await deliver({ text: "123456789012345" }, { final: true });
    expect(fake.edits[0].text).toHaveLength(10);
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("12345");
  });

  it("ignores tiny, empty, or whitespace-only snapshots that would clobber the placeholder (issue #203)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "⏳ …" },
      minEditIntervalMs: 0,
    });
    await deliver({ text: "" }, { snapshot: true });
    await deliver({ text: " " }, { snapshot: true });
    await deliver({ text: "A" }, { snapshot: true });
    await deliver({ text: "Ab" }, { snapshot: true });
    expect(fake.edits).toHaveLength(0);
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(false);

    await deliver({ text: "Hello from Mara, this is actual content." }, { snapshot: true });
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].text).toBe("Hello from Mara, this is actual content.");
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("replaces the draft with growing onPartialReply snapshots (issue #185)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      minEditIntervalMs: 0,
    });
    await deliver({ text: "Hel" }, { snapshot: true });
    await deliver({ text: "Hello w" }, { snapshot: true });
    await deliver({ text: "Hello world, this is growing" }, { snapshot: true });
    await deliver(
      { text: "Hello world, this is growing into the final answer." },
      { final: true },
    );
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits.map((e) => e.text)).toEqual([
      "Hel",
      "Hello w",
      "Hello world, this is growing",
      "Hello world, this is growing into the final answer.",
    ]);
    expect(fake.edits.every((e) => e.messageId === "ph-1")).toBe(true);
    const lengths = fake.edits.map((e) => e.text.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b));
  });

  it("does not shrink a snapshot draft when the final block is a prefix of it", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      minEditIntervalMs: 0,
    });
    await deliver({ text: "Hello world, this is growing" }, { snapshot: true });
    await deliver({ text: "Hello world" }, { final: true });
    expect(fake.edits.map((e) => e.text)).toEqual(["Hello world, this is growing"]);
    expect(fake.edits.every((e) => e.messageId === "ph-1")).toBe(true);
  });

  it("grows the same draft monotonically across successive deliver() calls (issue #184)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      minEditIntervalMs: 0,
    });
    await deliver({ text: "first" });
    await deliver({ text: "second" });
    await deliver({ text: "final answer" }, { final: true });
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits.map((e) => e.text)).toEqual([
      "first",
      "first\n\nsecond",
      "first\n\nsecond\n\nfinal answer",
    ]);
    expect(fake.edits.every((e) => e.messageId === "ph-1")).toBe(true);
    const lengths = fake.edits.map((e) => e.text.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b));
  });

  it("flushes a coalesced preview immediately on the final block", async () => {
    let now = 5_000;
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 5_000,
      now: () => now,
      sleep: async () => undefined,
    });
    await deliver({ text: "hello" });
    now += 1;
    await deliver({ text: "world" }, { final: true });
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].text).toBe("hello\n\nworld");
  });

  it("does not apply a late slower edit over newer accumulated content", async () => {
    let now = 10_000;
    let releaseFirst: (() => void) | undefined;
    const firstEditGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    let editCalls = 0;
    fake.editMessage = vi.fn(async (o) => {
      editCalls++;
      fake.edits.push(o);
      if (editCalls === 1) await firstEditGate;
      return { messageId: o.messageId, chatId: o.chatId };
    });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      sleep: async () => undefined,
      now: () => now,
    });
    await deliver({ text: "hello" });
    const first = deliver({ text: "world" });
    await vi.waitFor(() => expect(editCalls).toBe(1));
    now += 50;
    const second = deliver({ text: "more" });
    releaseFirst?.();
    await Promise.all([first, second]);
    expect(fake.edits.at(-1)?.text).toBe("hello\n\nworld\n\nmore");
  });

  it("backs off after a 429 before retrying the latest preview", async () => {
    let now = 20_000;
    const sleeps: number[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    let editCalls = 0;
    fake.editMessage = vi.fn(async (o) => {
      editCalls++;
      fake.edits.push(o);
      if (editCalls === 1) {
        const err = new Error("cliq: send failed [transient] status=429");
        (err as { status?: number }).status = 429;
        (err as { retryAfterMs?: number }).retryAfterMs = 1_500;
        throw err;
      }
      return { messageId: o.messageId, chatId: o.chatId };
    });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await deliver({ text: "hello" });
    await deliver({ text: "world" });
    expect(sleeps).toContain(1_500);
    expect(fake.edits.at(-1)?.text).toBe("hello\n\nworld");
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.edits).toBe(1);
    expect(stats?.editFailures).toBe(0);
  });
});

describe("createLiveEditDeliver — initialDraft (thinking placeholder)", () => {
  it("legacy mode: edits the placeholder into the final reply (DM, single chunk)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "the final reply" });
    // No fresh send — the placeholder was edited in place.
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].messageId).toBe("ph-1");
    expect(fake.edits[0].chatId).toBe("chat-u1");
    expect(fake.edits[0].text).toBe("the final reply");
    expect(fake.deletes).toHaveLength(0);
  });

  it("legacy mode: edits placeholder with first chunk, sends overflow chunks (DM)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const long = "a".repeat(6000);
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      charLimit: 5000,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: long });
    // First chunk edits the placeholder; the second is a fresh send.
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].messageId).toBe("ph-1");
    expect(fake.edits[0].text.length).toBeLessThanOrEqual(5000);
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text.length).toBeLessThanOrEqual(5000);
    expect(fake.deletes).toHaveLength(0);
  });

  it("legacy mode: deletes the placeholder + sends fresh when edit fails", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "reply" });
    // Edit rejected → placeholder deleted, reply sent as a fresh message.
    expect(fake.edits).toHaveLength(1);
    expect(fake.deletes).toHaveLength(1);
    expect(fake.deletes[0].messageId).toBe("ph-1");
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("reply");
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.editFailures).toBe(1);
  });

  it("legacy mode: group placeholder resolves chat id lazily before editing", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: false,
      // Group send response has no chatId — must be resolved on first edit.
      initialDraft: { messageId: "ph-1" },
    });
    await deliver({ text: "reply" });
    expect(fake.chatIdResolves).toHaveLength(1);
    expect(fake.chatIdResolves[0].name).toBe("dev-team");
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].chatId).toBe("CT_dev_team");
    expect(fake.edits[0].messageId).toBe("ph-1");
    expect(fake.sends).toHaveLength(0);
  });

  it("legacy mode: deletes placeholder + sends fresh when group chat id unresolvable", async () => {
    const fake = makeFakeClient({ channelChatId: undefined });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: false,
      initialDraft: { messageId: "ph-1" },
    });
    await deliver({ text: "reply" });
    expect(fake.chatIdResolves).toHaveLength(1);
    expect(fake.deletes).toHaveLength(0); // no chatId → cannot delete
    expect(fake.edits).toHaveLength(0);
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("reply");
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.editFailures).toBe(1);
  });

  it("live-edit mode: edits the placeholder for the first block (DM)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "first" });
    await deliver({ text: "second" });
    await deliver({ text: "third" });
    // Placeholder edited in place across all blocks — no fresh sends.
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits).toHaveLength(3);
    expect(fake.edits[0].text).toBe("first");
    expect(fake.edits[1].text).toBe("first\n\nsecond");
    expect(fake.edits[2].text).toBe("first\n\nsecond\n\nthird");
    expect(fake.edits[0].messageId).toBe("ph-1");
    expect(fake.edits[0].chatId).toBe("chat-u1");
  });

  it("live-edit mode: group placeholder resolves chat id on first edit", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      initialDraft: { messageId: "ph-1" },
    });
    await deliver({ text: "first" });
    await deliver({ text: "second" });
    expect(fake.chatIdResolves).toHaveLength(1);
    expect(fake.edits).toHaveLength(2);
    expect(fake.edits[0].chatId).toBe("CT_dev_team");
    expect(fake.edits[0].messageId).toBe("ph-1");
    expect(fake.sends).toHaveLength(0);
  });

  it("live-edit mode: first block overflow edits placeholder with chunk[0], sends rest fresh", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 30,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    // A single block that itself exceeds the cap.
    await deliver({ text: "x".repeat(60) });
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].messageId).toBe("ph-1");
    expect(fake.edits[0].text.length).toBeLessThanOrEqual(30);
    expect(fake.sends).toHaveLength(1);
    expect(fake.deletes).toHaveLength(0);
    // Draft is sealed — a follow-up block sends a fresh message (no edit).
    await deliver({ text: "tail" });
    expect(fake.sends).toHaveLength(2);
    expect(fake.edits).toHaveLength(1);
  });

  it("live-edit mode: edit failure on placeholder deletes it + sends fresh", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "first" });
    // Edit failed → placeholder deleted, first block sent fresh.
    expect(fake.edits).toHaveLength(1);
    expect(fake.deletes).toHaveLength(1);
    expect(fake.deletes[0].messageId).toBe("ph-1");
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("first");
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.editFailures).toBe(1);
  });

  it("live-edit mode: a later block after placeholder-edit failure still falls back without throwing", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await expect(deliver({ text: "first" })).resolves.toBeUndefined();
    await expect(deliver({ text: "second" })).resolves.toBeUndefined();
    expect(fake.deletes).toHaveLength(1);
    expect(fake.sends[0].text).toBe("first");
    expect(fake.sends.at(-1)?.text).toContain("second");
  });

  it("replaces one progress draft and finalizes the same message", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
    });
    await deliver({ text: "Working\n\n📖 Read: docs.md" }, { progress: true });
    await deliver({ text: "Checking\n\n🔎 Search: Cliq" }, { progress: true });
    await deliver({ text: "Done." }, { final: true });
    expect(fake.sends).toHaveLength(1);
    expect(fake.edits.map((entry) => entry.text)).toEqual([
      "Checking\n\n🔎 Search: Cliq",
      "Done.",
    ]);
    expect(fake.edits.every((entry) => entry.messageId === "m1")).toBe(true);
  });

  it("limits an id-less group placeholder to one bounded progress send and one final", async () => {
    const fake = makeFakeClient({ groupSendWithoutId: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      charLimit: 24,
      inboundGroupChatId: "CT_dev_team",
      uneditableGroupPlaceholderSent: true,
      allowUneditableGroupProgress: true,
    });
    await deliver({ text: "Working " + "x".repeat(100) }, { progress: true });
    await deliver({ text: "Still working" }, { progress: true });
    await deliver({ text: "final answer" }, { final: true });
    await deliver({ text: "Too late" }, { progress: true });

    expect(fake.sends).toHaveLength(2);
    expect(fake.sends[0].text.length).toBeLessThanOrEqual(24);
    expect(fake.sends[0].text).toContain("Working");
    expect(fake.sends[1].text).toBe("final answer");
    expect(fake.edits).toHaveLength(0);
    expect(fake.deletes).toHaveLength(0);
    expect(fake.messageListCalls).toHaveLength(0);
    expect(fake.chatIdResolves).toHaveLength(0);
  });

  it.each([
    { isDm: false, allowed: false },
    { isDm: true, allowed: true },
  ])("never emits id-less fallback progress outside a directed group (%o)", async ({ isDm, allowed }) => {
    const fake = makeFakeClient({ groupSendWithoutId: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "target",
      isDm,
      enabled: true,
      uneditableGroupPlaceholderSent: true,
      allowUneditableGroupProgress: allowed,
    });
    await deliver({ text: "Working" }, { progress: true });
    expect(fake.sends).toHaveLength(0);
    await deliver({ text: "final answer" }, { final: true });
    expect(fake.sends.map((entry) => entry.text)).toEqual(["final answer"]);
  });

  it.each(["text", "card"] as const)(
    "waits for an in-flight id-less progress send before the %s final",
    async (kind) => {
      const fake = makeFakeClient({ groupSendWithoutId: true });
      const events: string[] = [];
      let releaseSend!: () => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const release = new Promise<void>((resolve) => { releaseSend = resolve; });
      fake.sendMessage = vi.fn(async (entry) => {
        if (entry.text === "Working") {
          markStarted();
          await release;
        }
        events.push(entry.text);
        return {};
      });
      fake.sendCard = vi.fn(async () => {
        events.push("card");
        return {};
      });
      const deliver = createLiveEditDeliver({
        client: fake,
        to: "dev-team",
        isDm: false,
        enabled: true,
        uneditableGroupPlaceholderSent: true,
        allowUneditableGroupProgress: true,
      });

      const progress = deliver({ text: "Working" }, { progress: true });
      await started;
      const final = kind === "text"
        ? deliver({ text: "final" }, { final: true })
        : deliver({ channelData: { cliqCard: {
            buttons: [{ label: "Choose", action: { type: "invoke.function", data: {} } }],
          } } }, { final: true });
      await Promise.resolve();
      expect(events).toEqual([]);
      releaseSend();
      await Promise.all([progress, final]);
      await deliver({ text: "Too late" }, { progress: true });
      expect(events).toEqual(["Working", kind === "text" ? "final" : "card"]);
    },
  );

  it("does not resolve a channel chat id after a group post returns no message id", async () => {
    const fake = makeFakeClient({ groupSendWithoutId: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
    });
    await deliver({ text: "final answer" }, { final: true });
    expect(fake.sends.map((entry) => entry.text)).toEqual(["final answer"]);
    expect(fake.chatIdResolves).toHaveLength(0);
  });

  it("converts a rendered Core progress snapshot exactly once", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "*Working*" }, { progress: true, rendered: true });
    expect(fake.edits[0].text).toBe("*Working*");
  });

  it("reuses the progress draft for a long final first chunk", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      charLimit: 20,
    });
    await deliver({ text: "Working" }, { progress: true });
    await deliver({ text: `final\n${"x".repeat(30)}` }, { final: true });
    expect(fake.edits.at(-1)).toMatchObject({ messageId: "ph-1", text: "final" });
    expect(fake.sends.map((entry) => entry.text).join("")).toBe("\n" + "x".repeat(30));
  });

  it("backs off and retries a rate-limited progress edit", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    let calls = 0;
    fake.editMessage = vi.fn(async (entry) => {
      fake.edits.push(entry);
      calls++;
      if (calls === 1) {
        const error = new Error("cliq: send failed [transient] status=429");
        (error as { status?: number }).status = 429;
        (error as { retryAfterMs?: number }).retryAfterMs = 250;
        throw error;
      }
      return { messageId: entry.messageId, chatId: entry.chatId };
    });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await deliver({ text: "Working" }, { progress: true, flush: true });
    expect(sleeps).toEqual([250]);
    expect(getLiveEditDeliverStats(deliver)?.rateLimitRetries).toBe(1);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(true);
  });

  it("recovers a group progress edit through the canonical message ref", async () => {
    let calls = 0;
    const fake = makeFakeClient({
      channelChatId: "CT_dev_team",
      recentMessages: [{ messageId: "ph-1", chatId: "CT_real_chat" }],
    });
    fake.editMessage = vi.fn(async (entry) => {
      fake.edits.push(entry);
      calls++;
      if (calls === 1) throw new Error("wrong chat id");
      return { messageId: entry.messageId, chatId: entry.chatId };
    });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      initialDraft: { messageId: "ph-1" },
    });
    await deliver({ text: "Working" }, { progress: true });
    expect(fake.edits.map((entry) => entry.chatId)).toEqual([
      "CT_dev_team",
      "CT_real_chat",
    ]);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(true);
  });

  it("disables progress after an unrecoverable edit failure without message spam", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "Working" }, { progress: true });
    await deliver({ text: "Still working" }, { progress: true });
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits).toHaveLength(1);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(true);
    await deliver({ text: "OK" }, { final: true });
    expect(fake.sends.map((entry) => entry.text)).toContain("OK");
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(false);
  });

  it("does not reuse a card thinking placeholder as a text progress draft", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "card-1", chatId: "chat-u1", text: "Generating…" },
      initialDraftEditable: false,
    });
    await deliver({ text: "Working" }, { progress: true });
    await deliver({ text: "final answer" }, { final: true });
    expect(fake.sends.map((entry) => entry.text)).toContain("final answer");
    expect(fake.edits).toHaveLength(0);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "card-1" }]);
  });

  it("retires a retracted progress draft by editing the bot message", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", deleteFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "Working" }, { progress: true });
    await clearLiveEditProgressDraft(deliver);
    expect(fake.edits.at(-1)).toMatchObject({ messageId: "ph-1", text: " " });
    expect(fake.deletes).toHaveLength(0);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(false);
  });

  it("deletes a progress draft first on silent NO_REPLY and falls back to editing when delete fails (#382)", async () => {
    const deletable = makeFakeClient({ dmChatId: "chat-u1" });
    const d1 = createLiveEditDeliver({
      client: deletable,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await d1({ text: "Working" }, { progress: true });
    await deleteLiveEditProgressDraft(d1);
    expect(deletable.deletes).toEqual([{ chatId: "chat-u1", messageId: "m1" }]);
    expect(deletable.edits).toHaveLength(0);
    expect(getLiveEditProgressDraftActive(d1)).toBe(false);

    const nonDeletable = makeFakeClient({ dmChatId: "chat-u1", deleteFails: true });
    const d2 = createLiveEditDeliver({
      client: nonDeletable,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await d2({ text: "Working" }, { progress: true });
    await deleteLiveEditProgressDraft(d2);
    expect(nonDeletable.deletes).toEqual([{ chatId: "chat-u1", messageId: "m1" }]);
    expect(nonDeletable.edits.at(-1)).toMatchObject({ messageId: "m1", text: " " });
    expect(getLiveEditProgressDraftActive(d2)).toBe(false);
  });

  it("reuses a thinking placeholder for progress and a shorter final", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
    });
    await deliver({ text: "Working\n\n📖 Read: a very long document path" }, { progress: true });
    await deliver({ text: "OK" }, { final: true });
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits.map((entry) => entry.text)).toEqual([
      "Working\n\n📖 Read: a very long document path",
      "OK",
    ]);
    expect(fake.edits.every((entry) => entry.messageId === "ph-1")).toBe(true);
  });

  it("forces a pending progress edit when Core requests flush", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      minEditIntervalMs: 1_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await deliver({ text: "Working\n\n📖 Read" }, { progress: true });
    await deliver({ text: "Working\n\n🔎 Search" }, { progress: true, flush: true });
    expect(sleeps).toEqual([]);
    expect(fake.edits.map((entry) => entry.text)).toEqual([
      "Working\n\n📖 Read",
      "Working\n\n🔎 Search",
    ]);
  });

  it("caps an over-limit progress draft to one editable message", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 30,
    });
    await deliver({ text: `Working\n\n${"x".repeat(80)}` }, { progress: true });
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text.length).toBeLessThanOrEqual(30);
  });

  it("never loses the final when replacing a progress draft fails", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "Working\n\n📖 Read" }, { progress: true });
    await deliver({ text: "final answer" }, { final: true });
    expect(fake.sends.map((entry) => entry.text)).toContain("final answer");
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "m1" }]);
  });

  it("keeps final delivery even when stale-progress cleanup also fails", async () => {
    const fake = makeFakeClient({
      dmChatId: "chat-u1",
      editFails: true,
      deleteFails: true,
    });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "Working" }, { progress: true });
    await deliver({ text: "final answer" }, { final: true });
    expect(fake.sends.map((entry) => entry.text)).toContain("final answer");
  });

  it("retires progress when a card-only final is delivered", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "Working\n\n📖 Read" }, { progress: true });
    await deliver({
      channelData: {
        cliqCard: {
          buttons: [{ label: "Choose", action: { type: "invoke.function", data: {} } }],
        },
      },
    }, { final: true });
    expect(fake.cardSends).toHaveLength(1);
    expect(fake.edits.at(-1)).toMatchObject({ messageId: "m1", text: " " });
  });
});

describe("getLiveEditPlaceholderConsumed", () => {
  it("returns true when no initialDraft was supplied (nothing to clean up)", () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
    });
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("returns false when a placeholder was supplied but no deliver ever ran", () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(false);
  });

  it("returns false when the only deliver carried empty text (no-op)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "" });
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(false);
  });

  it("returns true after a legacy-mode edit into the reply", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "the reply" });
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("returns true after a legacy-mode delete + fresh send on edit failure", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "the reply" });
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("returns true after a streaming-mode first-block edit of the placeholder", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "first" });
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("returns true after a streaming-mode edit-failure delete + fresh send", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "first" });
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });
});

describe("createLiveEditDeliver — card replies via channelData.cliqCard (issue #90)", () => {
  /** Buttons-only prompt card like /models emits (no top-level text). */
  const modelsCard = {
    cliqCard: {
      buttons: [
        { label: "anthropic (3)", type: "+", action: "invoke", data: "/models anthropic" },
      ],
      theme: "prompt",
    },
  };

  it("live-edit mode: sends the card via sendCard and marks the placeholder consumed (no failure-notice edit)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ channelData: modelsCard });
    // The card was sent as a NEW message (sendCard), not edited in place.
    expect(fake.cardSends).toHaveLength(1);
    expect(fake.cardSends[0].to).toBe("u1");
    expect(fake.cardSends[0].isDm).toBe(true);
    expect(fake.cardSends[0].buttons).toEqual(modelsCard.cliqCard.buttons);
    expect(fake.cardSends[0].theme).toBe("prompt");
    // The placeholder was finalized to the card text (none here → minimal
    // marker), never left as the raw 💳 placeholder, never the failure notice.
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].messageId).toBe("ph-1");
    expect(fake.edits[0].chatId).toBe("chat-u1");
    // No plain sendMessage for the card itself (no overflow chunks).
    expect(fake.sends).toHaveLength(0);
    // Placeholder consumed → the inbound cleanup would NOT fire the notice.
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.sends).toBe(1);
    expect(stats?.edits).toBe(1);
  });

  it("live-edit mode: a card with body text edits the placeholder to that text", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    const card = {
      cliqCard: {
        text: "Pick a provider",
        buttons: [
          { label: "anthropic", type: "+", action: "invoke", data: "/models anthropic" },
        ],
      },
    };
    await deliver({ channelData: card });
    expect(fake.cardSends).toHaveLength(1);
    // First text chunk rides with the card.
    expect(fake.cardSends[0].text).toBe("Pick a provider");
    // Placeholder edited to the card's body text.
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].text).toBe("Pick a provider");
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("legacy (disabled) mode: sends the card + finalizes the placeholder", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ channelData: modelsCard });
    expect(fake.cardSends).toHaveLength(1);
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].messageId).toBe("ph-1");
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("does not double-deliver text: a card payload's text is NOT also sent as a plain message", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    const card = {
      cliqCard: {
        text: "menu title",
        buttons: [
          { label: "x", type: "+", action: "invoke", data: "/models x" },
        ],
      },
    };
    await deliver({ text: "menu title", channelData: card });
    expect(fake.cardSends).toHaveLength(1);
    expect(fake.cardSends[0].text).toBe("menu title");
    // No separate plain sendMessage for the same text.
    expect(fake.sends).toHaveLength(0);
  });

  it("a follow-up text block after a card sends a fresh message (draft is sealed)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ channelData: modelsCard });
    await deliver({ text: "after the card" });
    expect(fake.cardSends).toHaveLength(1);
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("after the card");
  });

  it("without a placeholder: sends the card as a new message (no placeholder edit)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ channelData: modelsCard });
    expect(fake.cardSends).toHaveLength(1);
    expect(fake.edits).toHaveLength(0);
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("a text-only reply (no cliqCard) still routes through the normal text path", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ text: "just text" });
    expect(fake.cardSends).toHaveLength(0);
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].text).toBe("just text");
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("swallows a placeholder-finalize edit failure (card already delivered, no failure notice)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
    });
    await deliver({ channelData: modelsCard });
    // Card was still delivered.
    expect(fake.cardSends).toHaveLength(1);
    // The finalize edit threw, but it's swallowed — consumed still true so
    // the inbound cleanup does NOT turn the placeholder into the notice.
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.sends).toBe(1);
  });

  it("group post: resolves the chat id before finalizing the placeholder", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      initialDraft: { messageId: "ph-1" },
    });
    await deliver({ channelData: modelsCard });
    expect(fake.cardSends).toHaveLength(1);
    expect(fake.cardSends[0].isDm).toBe(false);
    expect(fake.chatIdResolves).toHaveLength(1);
    expect(fake.chatIdResolves[0].name).toBe("dev-team");
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].chatId).toBe("CT_dev_team");
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });
});

describe("createLiveEditDeliver — media replies via payload.mediaUrl (issue #237)", () => {
  it("posts a mediaUrl payload through sendMediaMessage with the text as caption", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      mediaReadFile: async () => Buffer.from("XLSXBYTES"),
    });
    await deliver(
      { text: "Hier ist die Excel-Datei", mediaUrl: "/tmp/report.xlsx" },
      { final: true },
    );
    expect(fake.mediaSends).toHaveLength(1);
    expect(fake.mediaSends[0]).toMatchObject({
      to: "u1",
      isDm: true,
      fileName: "report.xlsx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      bytes: 9,
    });
    expect(fake.mediaSends[0].text).toBe("Hier ist die Excel-Datei");
    // The regression: the file used to be dropped and only text was sent.
    expect(fake.sends).toHaveLength(0);
  });

  it("posts every entry of mediaUrls and captions only the first", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      mediaReadFile: async () => Buffer.from("DATA"),
    });
    await deliver(
      { text: "zwei Dateien", mediaUrls: ["/tmp/a.pdf", "/tmp/b.png"] },
      { final: true },
    );
    expect(fake.mediaSends).toHaveLength(2);
    expect(fake.mediaSends[0].fileName).toBe("a.pdf");
    expect(fake.mediaSends[0].text).toBe("zwei Dateien");
    expect(fake.mediaSends[1].fileName).toBe("b.png");
    expect(fake.mediaSends[1].text).toBeUndefined();
  });

  it("deduplicates a mediaUrl that is repeated in mediaUrls", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      mediaReadFile: async () => Buffer.from("DATA"),
    });
    await deliver(
      { text: "eine Datei", mediaUrl: "/tmp/same.xlsx", mediaUrls: ["/tmp/same.xlsx"] },
      { final: true },
    );
    expect(fake.mediaSends).toHaveLength(1);
  });

  it("consumes the thinking placeholder instead of leaving it for the failure notice", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      mediaReadFile: async () => Buffer.from("DATA"),
    });
    await deliver(
      { text: "Datei folgt", mediaUrl: "/tmp/report.xlsx" },
      { final: true },
    );
    expect(fake.mediaSends).toHaveLength(1);
    // The placeholder must be reconciled (edited to the caption), so the
    // inbound stray-placeholder cleanup does not turn it into an error.
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
    expect(fake.edits.at(-1)?.text).toBe("Datei folgt");
    // ...and the upload must NOT repeat that same text as its caption, or the
    // user sees the sentence twice (live 2026-09-08: the reconciled draft and
    // the `send media` caption both carried the identical text).
    expect(fake.mediaSends[0].text).toBeUndefined();
  });

  it("keeps the caption on the upload when there is no draft to carry the text", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      mediaReadFile: async () => Buffer.from("DATA"),
    });
    await deliver(
      { text: "Hier ist die Datei", mediaUrl: "/tmp/report.xlsx" },
      { final: true },
    );
    // Without a placeholder nothing else shows the text, so the caption stays
    // on the attachment — the reply must never lose its sentence.
    expect(fake.mediaSends[0].text).toBe("Hier ist die Datei");
    expect(fake.edits).toHaveLength(0);
    expect(fake.sends).toHaveLength(0);
  });

  it("keeps the caption when the draft cannot be edited (text would be lost otherwise)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "\u{1F4AD} \u2026" },
      initialDraftEditable: false,
      mediaReadFile: async () => Buffer.from("DATA"),
    });
    await deliver(
      { text: "Nicht editierbar", mediaUrl: "/tmp/report.xlsx" },
      { final: true },
    );
    // A non-editable draft is deleted, so the attachment must carry the text.
    expect(fake.mediaSends[0].text).toBe("Nicht editierbar");
  });

  it("falls back to the text path when the media source cannot be read", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      mediaReadFile: async () => {
        throw new Error("ENOENT");
      },
    });
    await deliver(
      { text: "Antwort trotzdem", mediaUrl: "/tmp/missing.xlsx" },
      { final: true },
    );
    expect(fake.mediaSends).toHaveLength(0);
    // A lost attachment must never swallow the answer as well.
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("Antwort trotzdem");
  });

  it("falls back to the text path when the media upload is rejected", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", mediaSendFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      mediaReadFile: async () => Buffer.from("DATA"),
    });
    await deliver(
      { text: "Antwort trotzdem", mediaUrl: "/tmp/report.xlsx" },
      { final: true },
    );
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("Antwort trotzdem");
  });

  it("cancels an oversized remote media fetch and falls back to the text path (#441)", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "content-length": String(DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES + 1),
      },
    })));
    try {
      const fake = makeFakeClient({ dmChatId: "chat-u1" });
      const deliver = createLiveEditDeliver({
        client: fake,
        to: "u1",
        isDm: true,
        enabled: true,
      });
      await deliver(
        { text: "Antwort trotzdem", mediaUrl: "https://example.com/media/huge.pdf" },
        { final: true },
      );
      expect(canceled).toBe(true);
      expect(fake.mediaSends).toHaveLength(0);
      expect(fake.sends).toHaveLength(1);
      expect(fake.sends[0].text).toBe("Antwort trotzdem");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves text-only payloads on the text path (no media call)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
    });
    await deliver({ text: "nur Text" }, { final: true });
    expect(fake.mediaSends).toHaveLength(0);
    expect(fake.sends).toHaveLength(1);
  });

  it("posts media on the legacy (block-streaming off) path too", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      mediaReadFile: async () => Buffer.from("DATA"),
    });
    await deliver({ text: "Datei", mediaUrl: "/tmp/report.xlsx" }, { final: true });
    expect(fake.mediaSends).toHaveLength(1);
    expect(fake.sends).toHaveLength(0);
  });

  it("ignores media on a progress draft (preview keeps its own lifecycle)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      mediaReadFile: async () => Buffer.from("DATA"),
    });
    await deliver(
      { text: "Zwischenstand", mediaUrl: "/tmp/report.xlsx" },
      { progress: true },
    );
    expect(fake.mediaSends).toHaveLength(0);
  });
});

describe("editStatusCardPhase (issue #78)", () => {
  it("edits the card title in place when the chat id is already known (DM)", async () => {
    const fake = makeFakeClient();
    await editStatusCardPhase({
      client: fake,
      draft: { messageId: "card-1", chatId: "chat-u1" },
      to: "u1",
      isDm: true,
      text: "Generating…",
    });
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0]).toEqual({
      chatId: "chat-u1",
      messageId: "card-1",
      text: "Generating…",
    });
    expect(fake.chatIdResolves).toHaveLength(0);
  });

  it("resolves the chat id lazily for a group post before editing", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    await editStatusCardPhase({
      client: fake,
      draft: { messageId: "card-1" },
      to: "dev-team",
      isDm: false,
      text: "Generating…",
    });
    expect(fake.chatIdResolves).toHaveLength(1);
    expect(fake.chatIdResolves[0]).toEqual({ name: "dev-team", chatId: "CT_dev_team" });
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].chatId).toBe("CT_dev_team");
  });

  it("is a no-op when the group chat id cannot be resolved", async () => {
    const fake = makeFakeClient({ channelChatId: undefined });
    await editStatusCardPhase({
      client: fake,
      draft: { messageId: "card-1" },
      to: "dev-team",
      isDm: false,
      text: "Generating…",
    });
    expect(fake.edits).toHaveLength(0);
  });

  it("swallows a failed edit and reports it via onError", async () => {
    const fake = makeFakeClient({ editFails: true });
    const errors: { kind: string }[] = [];
    await editStatusCardPhase({
      client: fake,
      draft: { messageId: "card-1", chatId: "chat-u1" },
      to: "u1",
      isDm: true,
      text: "Generating…",
      onError: (_err, info) => errors.push(info),
    });
    expect(fake.edits).toHaveLength(1);
    expect(errors).toEqual([{ kind: "thinking-card-phase" }]);
  });

  it("is a no-op when the next phase text is empty", async () => {
    const fake = makeFakeClient();
    await editStatusCardPhase({
      client: fake,
      draft: { messageId: "card-1", chatId: "chat-u1" },
      to: "u1",
      isDm: true,
      text: "",
    });
    expect(fake.edits).toHaveLength(0);
  });
});

describe("createLiveEditDeliver — fallback logging (issue #353)", () => {
  const FINAL_TEXT = "private final answer body";
  const SECRET = "ACCESS_TOKEN_VALUE_xyz";

  function nestedFetchFailed(code: string, syscall: string): TypeError {
    return Object.assign(new TypeError("fetch failed"), {
      cause: { code, syscall, message: `connect https://cliq.zoho.eu token=${SECRET}` },
    });
  }

  function captureLogger(): { logger: CliqLogger; lines: string[] } {
    const lines: string[] = [];
    const logger: CliqLogger = {};
    for (const level of ["debug", "info", "warn", "error"] as const) {
      logger[level] = (msg: string) => lines.push(msg);
    }
    return { logger, lines };
  }

  function rejectEdits(fake: ReturnType<typeof makeFakeClient>, err: unknown): void {
    fake.editMessage = vi.fn(async (o) => {
      fake.edits.push(o);
      throw err;
    });
  }

  function readFallbackLines(lines: string[]) {
    return lines
      .filter((line) => line.includes("fallback"))
      .map((line) => ({
        line,
        state: line.match(/\bstate=(starting|accepted|failed)\b/)?.[1],
        id: line.match(
          /\bfallbackId=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i,
        )?.[1],
      }));
  }

  function expectNoLeaks(lines: string[]): void {
    for (const line of lines) {
      expect(line).not.toContain(FINAL_TEXT);
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain("fetch failed");
      expect(line).not.toContain("cliq.zoho.eu");
    }
  }

  it("logs matching starting and accepted lines for a successful fresh final send without text or secrets", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    rejectEdits(fake, nestedFetchFailed("ECONNRESET", "read"));
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      logger,
    });

    await deliver({ text: FINAL_TEXT }, { final: true });

    expect(fake.sends.map((entry) => entry.text)).toEqual([FINAL_TEXT]);
    const entries = readFallbackLines(lines);
    const starting = entries.filter((entry) => entry.state === "starting");
    const accepted = entries.filter((entry) => entry.state === "accepted");
    expect(entries).toHaveLength(2);
    expect(starting).toHaveLength(1);
    expect(accepted).toHaveLength(1);
    expect(starting[0].id).toBeDefined();
    expect(accepted[0].id).toBe(starting[0].id);
    for (const entry of [starting[0], accepted[0]]) {
      expect(entry.line).toContain("fallback");
      expect(entry.line).toContain("op=send");
      expect(entry.line).toContain("target=dm");
    }
    expect(starting[0].line).toContain("reason=edit_failed");
    expect(starting[0].line).toContain("code=ECONNRESET");
    expect(starting[0].line).toContain("syscall=read");
    expectNoLeaks(lines);
  });

  it("throws on a rejected fresh final send and logs a matching failed line that is never accepted", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", dmSendFails: true });
    rejectEdits(fake, nestedFetchFailed("ECONNRESET", "read"));
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      logger,
    });

    await expect(deliver({ text: FINAL_TEXT }, { final: true })).rejects.toThrow("send rejected");

    const entries = readFallbackLines(lines);
    const starting = entries.filter((entry) => entry.state === "starting");
    const failed = entries.filter((entry) => entry.state === "failed");
    expect(entries).toHaveLength(2);
    expect(starting).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(starting[0].id).toBeDefined();
    expect(failed[0].id).toBe(starting[0].id);
    expect(failed[0].line).toContain("op=send");
    expect(failed[0].line).toContain("target=dm");
    expect(entries.some((entry) => entry.state === "accepted")).toBe(false);
    expectNoLeaks(lines);
  });

  it("logs one fallback covering every chunk when the overflow fallback exceeds charLimit", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    rejectEdits(fake, nestedFetchFailed("ECONNRESET", "read"));
    const baseSend = fake.sendMessage;
    const { logger, lines } = captureLogger();
    fake.sendMessage = vi.fn(async (o) => {
      lines.push("SEND");
      return baseSend(o);
    });
    const text = "x".repeat(60);
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 30,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      logger,
    });

    await deliver({ text }, { final: true });

    expect(fake.sends.length).toBeGreaterThan(1);
    expect(fake.sends.every((entry) => entry.text.length <= 30)).toBe(true);
    expect(fake.sends.map((entry) => entry.text).join("")).toBe(text);
    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].id).toBeDefined();
    expect(entries[1].id).toBe(entries[0].id);
    const timeline = lines
      .filter((line) => line === "SEND" || line.includes("fallback"))
      .map((line) => (line === "SEND" ? "send" : line.match(/\bstate=(\w+)/)?.[1]));
    expect(timeline).toEqual([
      "starting",
      ...fake.sends.map(() => "send"),
      "accepted",
    ]);
    for (const entry of entries) {
      expect(entry.line).toContain("op=send");
      expect(entry.line).toContain("target=dm");
    }
    expectNoLeaks(lines);
  });

  it("logs an edit_failed fallback when the legacy disabled initial draft edit is rejected", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    rejectEdits(fake, nestedFetchFailed("ECONNRESET", "read"));
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      logger,
    });

    await deliver({ text: FINAL_TEXT });

    expect(fake.sends.map((entry) => entry.text)).toEqual([FINAL_TEXT]);
    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].id).toBeDefined();
    expect(entries[1].id).toBe(entries[0].id);
    expect(entries[0].line).toContain("op=send");
    expect(entries[0].line).toContain("target=dm");
    expect(entries[0].line).toContain("reason=edit_failed");
    expect(entries[0].line).toContain("code=ECONNRESET");
    expect(entries[0].line).toContain("syscall=read");
    expectNoLeaks(lines);
  });

  it("logs a draft_uneditable fallback when the legacy disabled initial draft cannot be edited", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      initialDraftEditable: false,
      logger,
    });

    await deliver({ text: FINAL_TEXT });

    expect(fake.edits).toHaveLength(0);
    expect(fake.sends.map((entry) => entry.text)).toEqual([FINAL_TEXT]);
    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].id).toBeDefined();
    expect(entries[1].id).toBe(entries[0].id);
    expect(entries[0].line).toContain("op=send");
    expect(entries[0].line).toContain("target=dm");
    expect(entries[0].line).toContain("reason=draft_uneditable");
    expectNoLeaks(lines);
  });

  it("logs a chat_id_unavailable fallback when the group chat id cannot be resolved", async () => {
    const fake = makeFakeClient({ channelChatId: undefined });
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      initialDraft: { messageId: "ph-1" },
      logger,
    });

    await deliver({ text: FINAL_TEXT }, { final: true });

    expect(fake.edits).toHaveLength(0);
    expect(fake.sends.map((entry) => entry.text)).toEqual([FINAL_TEXT]);
    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].id).toBeDefined();
    expect(entries[1].id).toBe(entries[0].id);
    for (const entry of entries) {
      expect(entry.line).toContain("op=send");
      expect(entry.line).toContain("target=channel");
    }
    expect(entries[0].line).toContain("reason=chat_id_unavailable");
    expectNoLeaks(lines);
  });

  it("marks the placeholder consumed when a failed fallback throws", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", dmSendFails: true });
    rejectEdits(fake, nestedFetchFailed("ECONNRESET", "read"));
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      logger,
    });

    await expect(deliver({ text: FINAL_TEXT }, { final: true })).rejects.toThrow("send rejected");

    expect(fake.deletes).toHaveLength(1);
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "failed"]);
    expectNoLeaks(lines);
  });

  it("does not log a stale recovered edit error for a later group fallback", async () => {
    const fake = makeFakeClient({
      channelChatId: "CT_dev_team",
      recentMessages: [{ messageId: "m1", chatId: "CT_real_chat" }],
    });
    let editCalls = 0;
    fake.editMessage = vi.fn(async (o) => {
      editCalls++;
      fake.edits.push(o);
      if (editCalls === 1) throw nestedFetchFailed("ECONNRESET", "read");
      if (editCalls === 3) throw nestedFetchFailed("ETIMEDOUT", "connect");
      return { messageId: o.messageId, chatId: o.chatId };
    });
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      logger,
    });

    await deliver({ text: "first" });
    await deliver({ text: "second" });
    expect(editCalls).toBe(2);
    expect(readFallbackLines(lines)).toHaveLength(0);

    await deliver({ text: "third" }, { final: true });

    expect(editCalls).toBe(3);
    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].id).toBeDefined();
    expect(entries[1].id).toBe(entries[0].id);
    expect(entries[0].line).toContain("op=send");
    expect(entries[0].line).toContain("target=channel");
    expect(entries[0].line).toContain("reason=edit_failed");
    expect(entries[0].line).toContain("code=ETIMEDOUT");
    expect(entries[0].line).toContain("syscall=connect");
    for (const line of lines) {
      expect(line).not.toContain("code=ECONNRESET");
      expect(line).not.toContain("syscall=read");
    }
    expectNoLeaks(lines);
  });

  it("retains the failed edit cause across a concurrent empty deliver while group recovery awaits", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    rejectEdits(fake, nestedFetchFailed("ECONNRESET", "read"));
    let releaseList: (() => void) | undefined;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    fake.listChatMessages = vi.fn(async (chatId: string, callOpts?: { limit?: number }) => {
      fake.messageListCalls.push({ chatId, limit: callOpts?.limit });
      await listGate;
      return [];
    });
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      initialDraft: { messageId: "ph-1" },
      logger,
    });

    const first = deliver({ text: FINAL_TEXT }, { final: true });
    await vi.waitFor(() => expect(fake.messageListCalls).toHaveLength(1));
    await deliver({});
    await deliver({ text: "" });
    releaseList?.();
    await first;

    expect(fake.sends.map((entry) => entry.text)).toEqual([FINAL_TEXT]);
    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].line).toContain("target=channel");
    expect(entries[0].line).toContain("reason=edit_failed");
    expect(entries[0].line).toContain("code=ECONNRESET");
    expect(entries[0].line).toContain("syscall=read");
    expectNoLeaks(lines);
  });

  it("gives every caller coalesced onto one failed edit the same reason and cause", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    let releaseEdit: (() => void) | undefined;
    const editGate = new Promise<void>((resolve) => {
      releaseEdit = resolve;
    });
    fake.editMessage = vi.fn(async (o) => {
      fake.edits.push(o);
      await editGate;
      throw nestedFetchFailed("ECONNRESET", "read");
    });
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      logger,
    });

    const first = deliver({ text: "first" });
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    const second = deliver({ text: "second" }, { final: true });
    releaseEdit?.();
    await Promise.all([first, second]);

    expect(fake.edits).toHaveLength(1);
    expect(getLiveEditDeliverStats(deliver)?.coalesced).toBe(1);
    const starting = readFallbackLines(lines).filter((entry) => entry.state === "starting");
    expect(starting).toHaveLength(2);
    for (const entry of starting) {
      expect(entry.line).toContain("reason=edit_failed");
      expect(entry.line).toContain("code=ECONNRESET");
      expect(entry.line).toContain("syscall=read");
    }
    expectNoLeaks(lines);
  });

  it("keeps the cause of one failed edit out of an overlapping deliver that has no cause", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    let releaseEdit: (() => void) | undefined;
    const editGate = new Promise<void>((resolve) => {
      releaseEdit = resolve;
    });
    fake.editMessage = vi.fn(async (o) => {
      fake.edits.push(o);
      await editGate;
      throw nestedFetchFailed("ECONNRESET", "read");
    });
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      logger,
    });

    const first = deliver({ text: FINAL_TEXT }, { final: true });
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    await deliver({});
    releaseEdit?.();
    await first;

    const starting = readFallbackLines(lines).filter((entry) => entry.state === "starting");
    expect(starting).toHaveLength(1);
    expect(starting[0].line).toContain("reason=edit_failed");
    expect(starting[0].line).toContain("code=ECONNRESET");
    expectNoLeaks(lines);
  });

  it("does not attach an earlier failed edit cause to a later chat_id_unavailable fallback", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    rejectEdits(fake, nestedFetchFailed("ECONNRESET", "read"));
    let resolves = 0;
    fake.resolveChannelChatId = vi.fn(async (name: string) => {
      resolves++;
      const chatId = resolves === 1 ? "CT_dev_team" : undefined;
      fake.chatIdResolves.push({ name, chatId });
      return chatId;
    });
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      initialDraft: { messageId: "ph-1" },
      logger,
    });

    await deliver({ text: FINAL_TEXT }, { final: true });
    await deliver({ text: "later block" });

    const starting = readFallbackLines(lines).filter((entry) => entry.state === "starting");
    expect(starting).toHaveLength(2);
    expect(starting[0].line).toContain("reason=edit_failed");
    expect(starting[0].line).toContain("code=ECONNRESET");
    expect(starting[1].line).toContain("reason=chat_id_unavailable");
    expect(starting[1].line).not.toContain("code=");
    expect(starting[1].line).not.toContain("syscall=");
    expectNoLeaks(lines);
  });

  it("reports the group edit failure reason and cause when the overflow first block cannot be edited", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    rejectEdits(fake, nestedFetchFailed("ETIMEDOUT", "connect"));
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: true,
      charLimit: 30,
      initialDraft: { messageId: "ph-1" },
      logger,
    });

    await deliver({ text: "x".repeat(60) }, { final: true });

    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].line).toContain("reason=edit_failed");
    expect(entries[0].line).toContain("code=ETIMEDOUT");
    expect(entries[0].line).toContain("syscall=connect");
    expectNoLeaks(lines);
  });

  it("legacy disabled mode keeps the edit cause when another deliver starts while group recovery awaits", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    rejectEdits(fake, nestedFetchFailed("ECONNRESET", "read"));
    let releaseList: (() => void) | undefined;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    fake.listChatMessages = vi.fn(async (chatId: string, callOpts?: { limit?: number }) => {
      fake.messageListCalls.push({ chatId, limit: callOpts?.limit });
      await listGate;
      return [];
    });
    const { logger, lines } = captureLogger();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "dev-team",
      isDm: false,
      enabled: false,
      initialDraft: { messageId: "ph-1" },
      logger,
    });

    const first = deliver({ text: FINAL_TEXT });
    await vi.waitFor(() => expect(fake.messageListCalls).toHaveLength(1));
    await deliver({});
    releaseList?.();
    await first;

    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].line).toContain("reason=edit_failed");
    expect(entries[0].line).toContain("code=ECONNRESET");
    expectNoLeaks(lines);
  });

  describe("streaming disabled with an uneditable initial placeholder", () => {
    const modelsCard = {
      cliqCard: {
        buttons: [
          { label: "anthropic (3)", type: "+", action: "invoke", data: "/models anthropic" },
        ],
        theme: "prompt",
      },
    };

    it("sends text then a card without deleting the previously sent reply", async () => {
      const fake = makeFakeClient({ dmChatId: "chat-u1" });
      const deliver = createLiveEditDeliver({
        client: fake,
        to: "u1",
        isDm: true,
        enabled: false,
        initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "Generating…" },
        initialDraftEditable: false,
      });

      await deliver({ text: "the reply" });
      await deliver({ channelData: modelsCard });

      expect(fake.sends.map((entry) => entry.text)).toEqual(["the reply"]);
      expect(fake.cardSends).toHaveLength(1);
      expect(fake.edits).toHaveLength(0);
      expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
      expect(fake.deletes.some((entry) => entry.messageId === "m1")).toBe(false);
      expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
    });

    it("sends every chunk of a long reply directly and leaves none of them deletable by a later card", async () => {
      const fake = makeFakeClient({ dmChatId: "chat-u1" });
      const deliver = createLiveEditDeliver({
        client: fake,
        to: "u1",
        isDm: true,
        enabled: false,
        charLimit: 30,
        initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
        initialDraftEditable: false,
      });

      await deliver({ text: "y".repeat(70) });
      await deliver({ channelData: modelsCard });

      expect(fake.sends.length).toBeGreaterThan(1);
      expect(fake.sends.map((entry) => entry.text).join("")).toBe("y".repeat(70));
      expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
      expect(fake.edits).toHaveLength(0);
      expect(fake.cardSends).toHaveLength(1);
    });

    it("still sends the text and never deletes it when group channel resolution throws", async () => {
      const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
      fake.resolveChannelChatId = vi.fn(async () => {
        throw new Error("channel lookup failed");
      });
      const deliver = createLiveEditDeliver({
        client: fake,
        to: "dev-team",
        isDm: false,
        enabled: false,
        initialDraft: { messageId: "ph-1" },
        initialDraftEditable: false,
      });

      await expect(deliver({ text: "the reply" })).resolves.toBeUndefined();
      await expect(deliver({ channelData: modelsCard })).resolves.toBeUndefined();

      expect(fake.sends.map((entry) => entry.text)).toEqual(["the reply"]);
      expect(fake.cardSends).toHaveLength(1);
      expect(fake.edits).toHaveLength(0);
      expect(fake.deletes).toHaveLength(0);
      expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
    });
  });
});

type RecordedRequest = {
  kind: "oauth" | "edit" | "delete" | "send";
  method: string;
  url: string;
  body?: string;
  authorization?: string;
  grant?: string;
};

describe.each([
  { mode: "streaming enabled", enabled: true },
  { mode: "streaming disabled with initialDraft", enabled: false },
])("createLiveEditDeliver — real client transport recovery, $mode (issue #353)", ({ enabled }) => {
  const FINAL_TEXT = "private final answer body";
  const CLIENT_SECRET = "CLIENT_SECRET_VALUE_xyz";
  const REFRESH_TOKEN = "REFRESH_TOKEN_VALUE_xyz";
  const CC_ACCESS = "CC_ACCESS_TOKEN_VALUE_xyz";
  const REFRESH_ACCESS = "REFRESH_ACCESS_TOKEN_VALUE_xyz";
  const RESPONSE_CONTENT = "ZOHO_RESPONSE_CONTENT_xyz";
  const UUID = /\bfallbackId=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function nestedFetchFailed(code: string, syscall: string): TypeError {
    return Object.assign(new TypeError("fetch failed"), {
      cause: { code, syscall, message: `connect https://cliq.zoho.eu token=${CC_ACCESS}` },
    });
  }

  function editOk(): Response {
    return new Response(JSON.stringify({ text: RESPONSE_CONTENT }), { status: 200 });
  }

  function sendOk(): Response {
    return new Response(
      JSON.stringify({
        text: RESPONSE_CONTENT,
        message_details: { u1: { chat_id: "chat-u1", message_id: "m-fresh" } },
      }),
      { status: 200 },
    );
  }

  function createHarness(handlers: {
    edit: (call: number) => Response;
    send: (call: number) => Response;
  }) {
    const requests: RecordedRequest[] = [];
    const lines: string[] = [];
    const logger: CliqLogger = {};
    for (const level of ["debug", "info", "warn", "error"] as const) {
      logger[level] = (msg: string) => lines.push(msg);
    }
    const counts = { edit: 0, send: 0 };
    const sleep = vi.fn(async (_ms: number) => {});
    const retryOptions = {
      maxAttempts: 3,
      baseDelayMs: 1,
      maxDelayMs: 1,
      sleep,
      random: () => 0,
    };
    const client = new CliqClient(
      "id",
      CLIENT_SECRET,
      "bot",
      undefined,
      undefined,
      retryOptions,
      logger,
      REFRESH_TOKEN,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const record: RecordedRequest = {
          kind: "send",
          method,
          url,
          body: typeof init?.body === "string" ? init.body : undefined,
          authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
        };
        if (url.includes("/oauth/v2/token")) {
          const grant = new URL(url).searchParams.get("grant_type") ?? "";
          requests.push({ ...record, kind: "oauth", grant });
          return new Response(
            JSON.stringify({
              access_token: grant === "refresh_token" ? REFRESH_ACCESS : CC_ACCESS,
              expires_in: 3600,
            }),
            { status: 200 },
          );
        }
        if (method === "PUT") {
          requests.push({ ...record, kind: "edit" });
          return handlers.edit(++counts.edit);
        }
        if (method === "DELETE") {
          requests.push({ ...record, kind: "delete" });
          return new Response(null, { status: 204 });
        }
        requests.push(record);
        return handlers.send(++counts.send);
      }),
    );
    const deliver = createLiveEditDeliver({
      client,
      to: "u1",
      isDm: true,
      enabled,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      sleep,
      logger,
    });
    const of = (kind: RecordedRequest["kind"]) => requests.filter((entry) => entry.kind === kind);
    return { deliver, lines, of };
  }

  function readFallbackLines(lines: string[]) {
    return lines
      .filter((line) => line.includes("fallback"))
      .map((line) => ({
        line,
        state: line.match(/\bstate=(starting|accepted|failed)\b/)?.[1],
        id: line.match(UUID)?.[1],
      }));
  }

  function expectNoLeaks(lines: string[]): void {
    for (const line of lines) {
      for (const secret of [
        FINAL_TEXT,
        CLIENT_SECRET,
        REFRESH_TOKEN,
        CC_ACCESS,
        REFRESH_ACCESS,
        RESPONSE_CONTENT,
        "fetch failed",
        "cliq.zoho.eu",
      ]) {
        expect(line).not.toContain(secret);
      }
    }
  }

  it("retries a reset edit three times, then recovers with one fresh send under one fallbackId", async () => {
    const { deliver, lines, of } = createHarness({
      edit: () => {
        throw nestedFetchFailed("ECONNRESET", "read");
      },
      send: sendOk,
    });

    await deliver({ text: FINAL_TEXT }, { final: true });

    const edits = of("edit");
    expect(edits).toHaveLength(3);
    for (const edit of edits) {
      expect(edit.method).toBe("PUT");
      expect(edit.url).toContain("/api/v2/chats/chat-u1/messages/ph-1");
      expect(edit.authorization).toBe(`Zoho-oauthtoken ${REFRESH_ACCESS}`);
      expect(JSON.parse(edit.body ?? "{}")).toEqual({ text: FINAL_TEXT });
    }
    const sends = of("send");
    expect(sends).toHaveLength(1);
    expect(sends[0].authorization).toBe(`Zoho-oauthtoken ${CC_ACCESS}`);
    expect(JSON.parse(sends[0].body ?? "{}")).toMatchObject({ text: FINAL_TEXT, userids: "u1" });
    expect(of("delete")).toHaveLength(1);
    expect(of("oauth").map((entry) => entry.grant)).toEqual(["refresh_token", "client_credentials"]);

    const retries = lines.filter((line) => line.includes("[cliq] edit transport retry"));
    expect(retries).toHaveLength(2);
    retries.forEach((line, index) => {
      expect(line).toContain("op=edit");
      expect(line).toContain("chatId=chat-u1");
      expect(line).toContain("messageId=ph-1");
      expect(line).toContain(`attempt=${index + 1}/3`);
      expect(line).toContain("code=ECONNRESET");
      expect(line).toContain("syscall=read");
      expect(line).toContain("duplicateRisk=no");
    });
    const exhausted = lines.filter((line) => line.includes("[cliq] edit transport exhausted"));
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toContain("attempt=3/3");
    expect(exhausted[0]).toContain("code=ECONNRESET");

    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "accepted"]);
    expect(entries[0].id).toBeDefined();
    expect(entries[1].id).toBe(entries[0].id);
    for (const entry of entries) {
      expect(entry.line).toContain("op=send");
      expect(entry.line).toContain("target=dm");
    }
    expect(entries[0].line).toContain("reason=edit_failed");
    expect(entries[0].line).toContain("code=ECONNRESET");
    expect(entries[0].line).toContain("syscall=read");

    const indexOf = (needle: string) => lines.findIndex((line) => line.includes(needle));
    expect(indexOf("[cliq] edit transport exhausted")).toBeLessThan(indexOf("state=starting"));
    expect(indexOf("state=starting")).toBeLessThan(indexOf("[cliq] send ok"));
    expect(indexOf("[cliq] send ok")).toBeLessThan(indexOf("state=accepted"));

    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.editFailures).toBe(1);
    expect(stats?.sends).toBe(1);
    expectNoLeaks(lines);
  });

  it("fails the fallback under one fallbackId when the fresh send times out twice, keeping the original cause", async () => {
    const sendErrors: TypeError[] = [];
    const { deliver, lines, of } = createHarness({
      edit: () => {
        throw nestedFetchFailed("ECONNRESET", "read");
      },
      send: () => {
        const err = nestedFetchFailed("ETIMEDOUT", "read");
        sendErrors.push(err);
        throw err;
      },
    });

    const outcome = await deliver({ text: FINAL_TEXT }, { final: true }).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(of("edit")).toHaveLength(3);
    expect(of("send")).toHaveLength(2);
    expect(sendErrors).toHaveLength(2);
    expect(outcome).toBe(sendErrors[1]);
    expect((outcome as TypeError).cause).toMatchObject({ code: "ETIMEDOUT", syscall: "read" });

    const sendRetries = lines.filter((line) => line.includes("[cliq] send transport retry"));
    expect(sendRetries).toHaveLength(1);
    expect(sendRetries[0]).toContain("op=send");
    expect(sendRetries[0]).toContain("dm id=u1");
    expect(sendRetries[0]).toContain("attempt=1/2");
    expect(sendRetries[0]).toContain("code=ETIMEDOUT");
    expect(sendRetries[0]).toContain("syscall=read");
    expect(sendRetries[0]).toContain("delivery=ambiguous");
    expect(sendRetries[0]).toContain("duplicateRisk=yes");
    const sendExhausted = lines.filter((line) => line.includes("[cliq] send transport exhausted"));
    expect(sendExhausted).toHaveLength(1);
    expect(sendExhausted[0]).toContain("op=send");
    expect(sendExhausted[0]).toContain("attempt=2/2");
    expect(sendExhausted[0]).toContain("code=ETIMEDOUT");

    const entries = readFallbackLines(lines);
    expect(entries.map((entry) => entry.state)).toEqual(["starting", "failed"]);
    expect(entries[0].id).toBeDefined();
    expect(entries[1].id).toBe(entries[0].id);
    expect(entries.some((entry) => entry.state === "accepted")).toBe(false);
    for (const entry of entries) {
      expect(entry.line).toContain("op=send");
      expect(entry.line).toContain("target=dm");
    }
    expect(entries[0].line).toContain("reason=edit_failed");
    expect(entries[0].line).toContain("code=ECONNRESET");
    expect(entries[1].line).toContain("code=ETIMEDOUT");
    expect(entries[1].line).toContain("syscall=read");
    expect(lines.some((line) => line.includes("[cliq] send ok"))).toBe(false);
    expectNoLeaks(lines);
  });

  it("does not fall back when a reset edit succeeds on retry", async () => {
    const { deliver, lines, of } = createHarness({
      edit: (call) => {
        if (call === 1) throw nestedFetchFailed("ECONNRESET", "read");
        return editOk();
      },
      send: sendOk,
    });

    await deliver({ text: FINAL_TEXT }, { final: true });

    const edits = of("edit");
    expect(edits).toHaveLength(2);
    for (const edit of edits) {
      expect(edit.url).toContain("/api/v2/chats/chat-u1/messages/ph-1");
      expect(JSON.parse(edit.body ?? "{}")).toEqual({ text: FINAL_TEXT });
    }
    expect(of("send")).toHaveLength(0);
    expect(of("delete")).toHaveLength(0);
    expect(of("oauth").map((entry) => entry.grant)).toEqual(["refresh_token"]);

    const retries = lines.filter((line) => line.includes("[cliq] edit transport retry"));
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain("op=edit");
    expect(retries[0]).toContain("attempt=1/3");
    expect(retries[0]).toContain("code=ECONNRESET");
    expect(retries[0]).toContain("syscall=read");
    expect(lines.some((line) => line.includes("[cliq] edit transport exhausted"))).toBe(false);
    expect(lines.some((line) => line.includes("[cliq] edit ok") && line.includes("attempt=2"))).toBe(true);
    expect(readFallbackLines(lines)).toHaveLength(0);

    const stats = getLiveEditDeliverStats(deliver);
    expect(stats?.edits).toBe(1);
    expect(stats?.editFailures).toBe(0);
    expect(stats?.sends).toBe(0);
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
    expectNoLeaks(lines);
  });
});

function deleteUnsupported(): CliqSendError {
  return new CliqSendError(
    "delete_unsupported",
    400,
    JSON.stringify({
      message: "Unerwarteter Fehler beim Löschen der Mitteilung.",
      code: "message_delete_failed",
    }),
  );
}

function deleteRejected(): CliqSendError {
  return new CliqSendError("fatal", 400, JSON.stringify({ message: "Bad Request" }));
}

describe("deletePlaceholderDraft (issue #352)", () => {
  it("does not edit the placeholder when the delete succeeds", async () => {
    const fake = makeFakeClient();
    await deletePlaceholderDraft({
      client: fake,
      draft: { messageId: "ph-1", chatId: "chat-u1" },
      to: "u1",
      isDm: true,
    });
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(fake.edits).toHaveLength(0);
  });

  it("edits the placeholder to a neutral single space instead of reporting an error when delete returns false", async () => {
    const fake = makeFakeClient({ deleteBehavior: () => false });
    const reported: { err: unknown; info: { kind: string } }[] = [];
    await expect(
      deletePlaceholderDraft({
        client: fake,
        draft: { messageId: "ph-1", chatId: "chat-u1" },
        to: "u1",
        isDm: true,
        onError: (err, info) => reported.push({ err, info }),
      }),
    ).resolves.toBeUndefined();
    expect(fake.deletes).toHaveLength(1);
    expect(fake.edits).toEqual([{ chatId: "chat-u1", messageId: "ph-1", text: " " }]);
    expect(reported).toHaveLength(0);
  });

  it("edits the placeholder to a neutral single space instead of reporting an error on delete_unsupported", async () => {
    const fake = makeFakeClient({ deleteBehavior: () => { throw deleteUnsupported(); } });
    const reported: { err: unknown; info: { kind: string } }[] = [];
    await expect(
      deletePlaceholderDraft({
        client: fake,
        draft: { messageId: "ph-1", chatId: "chat-u1" },
        to: "u1",
        isDm: true,
        onError: (err, info) => reported.push({ err, info }),
      }),
    ).resolves.toBeUndefined();
    expect(fake.edits).toEqual([{ chatId: "chat-u1", messageId: "ph-1", text: " " }]);
    expect(reported).toHaveLength(0);
  });

  it("still edits the placeholder to the neutral marker and reports the cause when the delete fails for another reason", async () => {
    const fake = makeFakeClient({ deleteBehavior: () => { throw deleteRejected(); } });
    const reported: { err: unknown; info: { kind: string } }[] = [];
    await expect(
      deletePlaceholderDraft({
        client: fake,
        draft: { messageId: "ph-1", chatId: "chat-u1" },
        to: "u1",
        isDm: true,
        onError: (err, info) => reported.push({ err, info }),
      }),
    ).resolves.toBeUndefined();
    expect(fake.edits).toEqual([{ chatId: "chat-u1", messageId: "ph-1", text: " " }]);
    expect(reported.map((entry) => entry.info.kind)).toEqual(["thinking-placeholder-cleanup"]);
    expect(reported[0].err).toBeInstanceOf(CliqSendError);
    expect((reported[0].err as CliqSendError).kind).toBe("fatal");
  });

  it("never breaks the caller when the fallback edit fails too, and reports the edit cause once", async () => {
    const fake = makeFakeClient({ editFails: true, deleteBehavior: () => { throw deleteUnsupported(); } });
    const reported: { err: unknown; info: { kind: string } }[] = [];
    await expect(
      deletePlaceholderDraft({
        client: fake,
        draft: { messageId: "ph-1", chatId: "chat-u1" },
        to: "u1",
        isDm: true,
        onError: (err, info) => reported.push({ err, info }),
      }),
    ).resolves.toBeUndefined();
    expect(fake.deletes).toHaveLength(1);
    expect(fake.edits).toHaveLength(1);
    expect(reported.map((entry) => entry.info.kind)).toEqual(["thinking-placeholder-cleanup"]);
    expect(String(reported[0].err)).toContain("edit rejected");
  });

  it("routes the cleanup through deletePlaceholderCleanup when the client exposes it", async () => {
    const fake = makeFakeClient();
    const cleanupTargets: { chatId: string; messageId: string }[] = [];
    fake.deletePlaceholderCleanup = vi.fn(async (target: { chatId: string; messageId: string }) => {
      cleanupTargets.push(target);
      return false;
    });
    await deletePlaceholderDraft({
      client: fake,
      draft: { messageId: "ph-1", chatId: "chat-u1" },
      to: "u1",
      isDm: true,
    });
    expect(cleanupTargets).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(fake.deletes).toHaveLength(0);
    expect(fake.edits).toEqual([{ chatId: "chat-u1", messageId: "ph-1", text: " " }]);
  });

  it("resolves the chat id for a group placeholder before the cleanup delete", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team", deleteBehavior: () => false });
    await deletePlaceholderDraft({
      client: fake,
      draft: { messageId: "ph-1" },
      to: "dev-team",
      isDm: false,
    });
    expect(fake.chatIdResolves).toEqual([{ name: "dev-team", chatId: "CT_dev_team" }]);
    expect(fake.deletes).toEqual([{ chatId: "CT_dev_team", messageId: "ph-1" }]);
    expect(fake.edits).toEqual([{ chatId: "CT_dev_team", messageId: "ph-1", text: " " }]);
  });

  it("reports the resolve failure and touches neither delete nor edit when the group chat id cannot be resolved", async () => {
    const fake = makeFakeClient();
    fake.resolveChannelChatId = vi.fn(async () => {
      throw new Error("channel lookup failed");
    });
    const reported: { err: unknown; info: { kind: string } }[] = [];
    await expect(
      deletePlaceholderDraft({
        client: fake,
        draft: { messageId: "ph-1" },
        to: "dev-team",
        isDm: false,
        onError: (err, info) => reported.push({ err, info }),
      }),
    ).resolves.toBeUndefined();
    expect(reported.map((entry) => entry.info.kind)).toEqual(["thinking-placeholder-cleanup-resolve"]);
    expect(fake.deletes).toHaveLength(0);
    expect(fake.edits).toHaveLength(0);
  });

  it("skips the cleanup edit when a group chat id resolves to nothing", async () => {
    const fake = makeFakeClient();
    await expect(
      deletePlaceholderDraft({
        client: fake,
        draft: { messageId: "ph-1" },
        to: "dev-team",
        isDm: false,
      }),
    ).resolves.toBeUndefined();
    expect(fake.deletes).toHaveLength(0);
    expect(fake.edits).toHaveLength(0);
  });

  it("does not call onError or throw when the cleanup delete throws delete_unsupported", async () => {
    const refused = deleteUnsupported();
    const fake = makeFakeClient({
      deleteBehavior: () => {
        throw refused;
      },
    });
    const onError = vi.fn();
    await expect(
      deletePlaceholderDraft({
        client: fake,
        draft: { messageId: "ph-1", chatId: "chat-u1" },
        to: "u1",
        isDm: true,
        onError,
      }),
    ).resolves.toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("deletePlaceholderDraft with a real CliqClient (issue #352)", () => {
  const REFUSAL_BODY = JSON.stringify({
    message: "Unerwarteter Fehler beim Löschen der Mitteilung.",
    code: "message_delete_failed",
  });
  const REFRESH_ACCESS = "REFRESH_ACCESS_TOKEN_VALUE_xyz";

  type Recorded = { method: string; url: string; body?: string };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function harness(opts: {
    version?: "v2" | "v3";
    delete?: (call: number, url: string) => Response | Promise<Response>;
    edit?: (call: number, url: string) => Response;
  } = {}) {
    const requests: Recorded[] = [];
    const lines: { level: string; msg: string }[] = [];
    const logger: CliqLogger = {};
    for (const level of ["debug", "info", "warn", "error"] as const) {
      logger[level] = (msg: string) => lines.push({ level, msg });
    }
    const counts = { delete: 0, edit: 0 };
    const make = () =>
      new CliqClient(
        "id",
        "CLIENT_SECRET_VALUE_xyz",
        "bot",
        undefined,
        undefined,
        { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, random: () => 0 },
        logger,
        "REFRESH_TOKEN_VALUE_xyz",
        opts.version === "v3" ? "v3" : undefined,
      );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/oauth/v2/token")) {
          return new Response(JSON.stringify({ access_token: REFRESH_ACCESS, expires_in: 3600 }), {
            status: 200,
          });
        }
        requests.push({ method, url, body: typeof init?.body === "string" ? init.body : undefined });
        if (method === "DELETE") {
          return opts.delete
            ? opts.delete(++counts.delete, url)
            : new Response(REFUSAL_BODY, { status: 400 });
        }
        if (method === "PUT") {
          return opts.edit ? opts.edit(++counts.edit, url) : new Response(null, { status: 204 });
        }
        return new Response("{}", { status: 200 });
      }),
    );
    const of = (method: string) => requests.filter((entry) => entry.method === method);
    return { make, lines, of };
  }

  async function cleanup(
    client: CliqClient,
    chatId: string,
    messageId: string,
    onError?: (err: unknown, info: { kind: string }) => void,
  ): Promise<void> {
    await deletePlaceholderDraft({
      client,
      draft: { messageId, chatId },
      to: "u1",
      isDm: true,
      onError,
    });
  }

  function expectQuiet(lines: { level: string; msg: string }[]): void {
    expect(lines.filter((line) => line.level === "error")).toHaveLength(0);
    for (const line of lines) {
      expect(line.msg).not.toContain(REFUSAL_BODY);
      expect(line.msg).not.toContain("Unerwarteter Fehler");
      expect(line.msg).not.toContain("body=");
      expect(line.msg).not.toContain("REFRESH_TOKEN_VALUE_xyz");
      expect(line.msg).not.toContain(REFRESH_ACCESS);
    }
  }

  it.each(["v2", "v3"] as const)(
    "%s: a refused cleanup issues one real DELETE, edits the placeholder to a single space, reports nothing and logs no error",
    async (version) => {
      const { make, lines, of } = harness({ version });
      const client = make();
      const onError = vi.fn();

      await cleanup(client, "CT_chat", "ph-1", onError);

      const deletes = of("DELETE");
      expect(deletes).toHaveLength(1);
      expect(deletes[0].url).toContain(
        version === "v3" ? "/api/v3/chats/CT_chat/messagess" : "/api/v2/chats/CT_chat/messages/ph-1",
      );
      const edits = of("PUT");
      expect(edits).toHaveLength(1);
      expect(edits[0].url).toContain("/api/v2/chats/CT_chat/messages/ph-1");
      expect(JSON.parse(edits[0].body ?? "{}")).toEqual({ text: " " });
      expect(onError).not.toHaveBeenCalled();
      expect(lines.some((line) => line.level === "warn" && line.msg.includes("delete"))).toBe(true);
      expectQuiet(lines);
    },
  );

  it.each(["v2", "v3"] as const)(
    "%s: a second, different placeholder in the same chat skips the DELETE but is still edited to a single space",
    async (version) => {
      const { make, lines, of } = harness({ version });
      const client = make();

      await cleanup(client, "CT_chat", "ph-1");
      await cleanup(client, "CT_chat", "ph-2");

      expect(of("DELETE")).toHaveLength(1);
      const edits = of("PUT");
      expect(edits).toHaveLength(2);
      expect(edits[0].url).toContain("/messages/ph-1");
      expect(edits[1].url).toContain("/messages/ph-2");
      for (const edit of edits) expect(JSON.parse(edit.body ?? "{}")).toEqual({ text: " " });
      expectQuiet(lines);
    },
  );

  it("a refusal in one chat does not suppress the DELETE for another chat", async () => {
    const { make, of } = harness();
    const client = make();

    await cleanup(client, "CT_a", "ph-1");
    await cleanup(client, "CT_b", "ph-2");
    await cleanup(client, "CT_a", "ph-3");

    const urls = of("DELETE").map((entry) => entry.url);
    expect(urls).toHaveLength(2);
    expect(urls.filter((url) => url.includes("CT_a"))).toHaveLength(1);
    expect(urls.filter((url) => url.includes("CT_b"))).toHaveLength(1);
  });

  it("an explicit deleteMessage still issues the HTTP DELETE after a cleanup refusal in the same chat", async () => {
    const { make, of } = harness();
    const client = make();

    await cleanup(client, "CT_a", "ph-1");
    await expect(client.deleteMessage({ chatId: "CT_a", messageId: "user-msg" })).rejects.toMatchObject({
      kind: "delete_unsupported",
    });

    expect(of("DELETE")).toHaveLength(2);
  });

  it("another client instance does not share the refusal memo", async () => {
    const { make, of } = harness();
    const first = make();
    const second = make();

    await cleanup(first, "CT_a", "ph-1");
    await cleanup(second, "CT_a", "ph-2");
    await cleanup(first, "CT_a", "ph-3");

    expect(of("DELETE")).toHaveLength(2);
  });

  it("keeps the memo for every later cleanup on the same cached client", async () => {
    const { make, of } = harness();
    const client = make();

    for (let i = 1; i <= 5; i++) await cleanup(client, "CT_a", `ph-${i}`);

    expect(of("DELETE")).toHaveLength(1);
    expect(of("PUT")).toHaveLength(5);
  });

  it("does not memoize an unrelated 400 and keeps trying the DELETE on later cleanups", async () => {
    const { make, of, lines } = harness({
      delete: () => new Response(JSON.stringify({ message: "Bad Request" }), { status: 400 }),
    });
    const client = make();
    const onError = vi.fn();

    await cleanup(client, "CT_a", "ph-1", onError);
    await cleanup(client, "CT_a", "ph-2", onError);

    expect(of("DELETE")).toHaveLength(2);
    expect(of("PUT")).toHaveLength(2);
    expect(onError).toHaveBeenCalledTimes(2);
    for (const call of onError.mock.calls) {
      expect(call[1]).toEqual({ kind: "thinking-placeholder-cleanup" });
      expect(call[0]).toMatchObject({ kind: "fatal", status: 400 });
    }
    expect(lines.length).toBeGreaterThan(0);
  });

  it("does not memoize a transient delete failure", async () => {
    const { make, of } = harness({ delete: () => new Response("boom", { status: 503 }) });
    const client = make();

    await cleanup(client, "CT_a", "ph-1");
    await cleanup(client, "CT_a", "ph-2");

    expect(of("DELETE")).toHaveLength(2);
  });

  it("does not memoize a successful delete and never edits the placeholder", async () => {
    const { make, of } = harness({ delete: () => new Response(null, { status: 204 }) });
    const client = make();

    await cleanup(client, "CT_a", "ph-1");
    await cleanup(client, "CT_a", "ph-2");

    expect(of("DELETE")).toHaveLength(2);
    expect(of("PUT")).toHaveLength(0);
  });

  it("never throws when the fallback edit is rejected, reports one cleanup error and logs no raw body", async () => {
    const { make, of, lines } = harness({
      edit: () => new Response(JSON.stringify({ message: "edit refused RAW_EDIT_BODY" }), { status: 403 }),
    });
    const client = make();
    const onError = vi.fn();

    await expect(cleanup(client, "CT_a", "ph-1", onError)).resolves.toBeUndefined();

    expect(of("DELETE")).toHaveLength(1);
    expect(of("PUT")).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][1]).toEqual({ kind: "thinking-placeholder-cleanup" });
    expect(lines.filter((line) => line.level === "warn" && line.msg.includes("delete")).length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.msg).not.toContain(REFUSAL_BODY);
      expect(line.msg).not.toContain("RAW_EDIT_BODY");
      expect(line.msg).not.toContain("Unerwarteter Fehler");
    }
  });

  it("warns that the placeholder remains unretired when delete returns message_delete_failed and the space fallback edit returns 400 (#385)", async () => {
    const { make, of, lines } = harness({
      version: "v3",
      edit: () =>
        new Response(JSON.stringify({ message: "Invalid message text RAW_SPACE_BODY" }), {
          status: 400,
        }),
    });
    const client = make();
    const onError = vi.fn();
    const loggerLines: { level: string; msg: string }[] = [];
    const cleanupLogger: CliqLogger = {
      warn: (msg: string) => loggerLines.push({ level: "warn", msg }),
      error: (msg: string) => loggerLines.push({ level: "error", msg }),
    };

    await expect(
      deletePlaceholderDraft({
        client,
        draft: { messageId: "ph-B", chatId: "CT_dm_385" },
        to: "u1",
        isDm: true,
        onError,
        logger: cleanupLogger,
      }),
    ).resolves.toBeUndefined();

    expect(of("DELETE")).toHaveLength(1);
    expect(of("DELETE")[0].url).toContain("/api/v3/chats/CT_dm_385/messagess");
    expect(of("PUT")).toHaveLength(1);
    expect(of("PUT")[0].url).toContain("/api/v2/chats/CT_dm_385/messages/ph-B");
    expect(JSON.parse(of("PUT")[0].body ?? "{}")).toEqual({ text: " " });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][1]).toEqual({ kind: "thinking-placeholder-cleanup" });
    expect(onError.mock.calls[0][0]).toMatchObject({ kind: "format_rejected", status: 400 });

    const unretired = loggerLines.filter((line) =>
      line.level === "warn" && line.msg.includes("thinking placeholder unretired"),
    );
    expect(unretired).toHaveLength(1);
    expect(unretired[0].msg).toContain("delete=unsupported");
    expect(unretired[0].msg).toContain("edit=status=400,kind=format_rejected");
    for (const line of [...lines, ...loggerLines]) {
      expect(line.msg).not.toContain(REFUSAL_BODY);
      expect(line.msg).not.toContain("RAW_SPACE_BODY");
      expect(line.msg).not.toContain("REFRESH_TOKEN_VALUE_xyz");
      expect(line.msg).not.toContain(REFRESH_ACCESS);
    }
  });

  it("serves two overlapping cleanups for one chat and still skips a cleanup that starts after both settle", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let seen = 0;
    const { make, of, lines } = harness({
      delete: async () => {
        seen++;
        if (seen === 1) await gate;
        return new Response(REFUSAL_BODY, { status: 400 });
      },
    });
    const client = make();
    const onError = vi.fn();

    const first = cleanup(client, "CT_a", "ph-1", onError);
    await vi.waitFor(() => expect(seen).toBeGreaterThanOrEqual(1));
    const second = cleanup(client, "CT_a", "ph-2", onError);
    await vi.waitFor(() => expect(seen).toBeGreaterThanOrEqual(2));
    release?.();
    await Promise.all([first, second]);
    await cleanup(client, "CT_a", "ph-3", onError);

    expect(of("DELETE")).toHaveLength(2);
    expect(of("PUT").map((entry) => entry.url.split("/").pop()).sort()).toEqual(["ph-1", "ph-2", "ph-3"]);
    expect(onError).not.toHaveBeenCalled();
    expectQuiet(lines);
  });
});

describe("createLiveEditDeliver — abort signal cancels timers (#351)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("cancels the live-edit throttle timer on abort without sending an edit or fallback", async () => {
    vi.useFakeTimers();
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 1_000,
      signal: controller.signal,
    });
    await deliver({ text: "hello" });
    expect(fake.sends).toHaveLength(1);
    const pending = deliver({ text: "world" });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    controller.abort();
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.edits).toHaveLength(0);
    expect(fake.sends).toHaveLength(1);
    expect(fake.deletes).toHaveLength(0);
    expect(getLiveEditDeliverStats(deliver)?.editFailures).toBe(0);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("cancels the 429 rate-limit backoff timer on abort without retrying or falling back", async () => {
    vi.useFakeTimers();
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    fake.editMessage = vi.fn(async (o) => {
      fake.edits.push(o);
      const err = new Error("cliq: send failed [transient] status=429");
      (err as { status?: number }).status = 429;
      (err as { retryAfterMs?: number }).retryAfterMs = 5_000;
      throw err;
    });
    const controller = new AbortController();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      signal: controller.signal,
    });
    await deliver({ text: "hello" });
    const pending = deliver({ text: "world" });
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.edits).toHaveLength(1);
    expect(fake.sends).toHaveLength(1);
    expect(fake.deletes).toHaveLength(0);
    expect(getLiveEditDeliverStats(deliver)?.editFailures).toBe(0);
  });

  it("clears the throttle timer immediately when woken by a final block", async () => {
    vi.useFakeTimers();
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const controller = new AbortController();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 1_000,
      signal: controller.signal,
    });
    await deliver({ text: "hello" });
    const preview = deliver({ text: "world" });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    await Promise.all([preview, deliver({ text: "done" }, { final: true })]);
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0].text).toBe("hello\n\nworld\n\ndone");
  });

  it("skips new sends and edits when already aborted before delivery", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const controller = new AbortController();
    controller.abort();
    const live = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 1_000,
      signal: controller.signal,
    });
    const legacy = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      signal: controller.signal,
    });
    await live({ text: "ignored" });
    await legacy({ text: "ignored" });
    expect(fake.sends).toHaveLength(0);
    expect(fake.edits).toHaveLength(0);
  });

  it("cancels a throttled progress draft edit on abort without marking it failed", async () => {
    vi.useFakeTimers();
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const controller = new AbortController();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1" },
      minEditIntervalMs: 1_000,
      signal: controller.signal,
    });
    await deliver({ text: "step 1" }, { progress: true, flush: true, rendered: true });
    expect(fake.edits).toHaveLength(1);
    const second = deliver({ text: "step 2" }, { progress: true, rendered: true });
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await second;
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.edits).toHaveLength(1);
    expect(getLiveEditDeliverStats(deliver)?.editFailures).toBe(0);
  });

  it("serializes an in-flight initial sendNew so overlapping progress and final delivers yield one message id (issue #363)", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    let releaseFirstSend: (() => void) | undefined;
    const baseSend = fake.sendMessage;
    fake.sendMessage = vi.fn(async (opts) => {
      if (fake.sends.length === 0) {
        await new Promise<void>((resolve) => {
          releaseFirstSend = resolve;
        });
      }
      return await baseSend(opts);
    });

    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
    });

    const progress = deliver({ text: "Working on step 1" }, { progress: true, rendered: true });
    await vi.waitFor(() => expect(releaseFirstSend).toBeDefined());

    // Final arrives before the initial progress sendMessage has resolved.
    const final = deliver({ text: "Short final" }, { kind: "final", final: true });
    releaseFirstSend?.();
    await Promise.all([progress, final]);

    expect(fake.sends).toHaveLength(1);
    expect(fake.edits).toHaveLength(1);
    expect(fake.edits[0]).toEqual({
      chatId: "chat-u1",
      messageId: "m1",
      text: "Short final",
    });
  });
});

describe("createLiveEditDeliver — streaming.finalDelivery: \"new\" (issue #400)", () => {
  it("progress mode DM: sends final as a new message FIRST, then deletes the progress draft", async () => {
    const order: string[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const baseSend = fake.sendMessage;
    const baseDelete = fake.deleteMessage;
    fake.sendMessage = vi.fn(async (o) => {
      order.push(`send:${o.text}`);
      return await baseSend(o);
    });
    fake.deleteMessage = vi.fn(async (o) => {
      order.push(`delete:${o.messageId}`);
      return await baseDelete(o);
    });

    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      finalDelivery: "new",
    });

    await deliver({ text: "Working on step 1" }, { progress: true, rendered: true });
    await deliver({ text: "Final answer" }, { kind: "final", final: true });

    expect(order).toEqual([
      "send:Working on step 1",
      "send:Final answer",
      "delete:m1",
    ]);
    expect(fake.edits).toHaveLength(0);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(false);
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("progress mode channel: resolves chatId, sends final as a new message FIRST, then deletes draft", async () => {
    const order: string[] = [];
    const fake = makeFakeClient({ channelChatId: "CT_team" });
    const baseSend = fake.sendMessage;
    const baseDelete = fake.deleteMessage;
    fake.sendMessage = vi.fn(async (o) => {
      order.push(`send:${o.text}`);
      return await baseSend(o);
    });
    fake.deleteMessage = vi.fn(async (o) => {
      order.push(`delete:${o.chatId}:${o.messageId}`);
      return await baseDelete(o);
    });

    const deliver = createLiveEditDeliver({
      client: fake,
      to: "team",
      isDm: false,
      enabled: true,
      minEditIntervalMs: 0,
      finalDelivery: "new",
    });

    await deliver({ text: "Working" }, { progress: true, rendered: true });
    await deliver({ text: "Channel final" }, { kind: "final", final: true });

    expect(order).toEqual([
      "send:Working",
      "send:Channel final",
      "delete:CT_team:m1",
    ]);
    expect(fake.edits).toHaveLength(0);
  });

  it("falls back to a quiet closing-line edit when delete fails or is unsupported", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", deleteFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      finalDelivery: "new",
    });

    await deliver({ text: "Working\n\nStep 1" }, { progress: true, rendered: true });
    await deliver({ text: "Done!" }, { kind: "final", final: true });

    expect(fake.sends.map((s) => s.text)).toEqual(["Done!"]);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(fake.edits.map((e) => e.text)).toEqual(["Working\n\nStep 1", "✓"]);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(false);
  });

  it("keeps the already-sent final and logs warn when both delete and closing-line edit fail", async () => {
    const logs: string[] = [];
    const logger: CliqLogger = {
      warn: (msg) => logs.push(msg),
    };
    const fake = makeFakeClient({ dmChatId: "chat-u1", deleteFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      finalDelivery: "new",
      logger,
    });

    await deliver({ text: "Working" }, { progress: true, rendered: true });
    fake.editMessage = vi.fn(async () => {
      throw new CliqSendError("format_rejected", 400, "edit rejected");
    });
    await expect(
      deliver({ text: "Final survives" }, { kind: "final", final: true }),
    ).resolves.toBeUndefined();

    expect(fake.sends.map((s) => s.text)).toEqual(["Final survives"]);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(logs.some((l) => l.includes("unretired") && l.includes("delete=failed"))).toBe(true);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(false);
  });

  it("send failure keeps the draft (never deletes) and falls back to editing it in place", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const logs: string[] = [];
    const logger: CliqLogger = { warn: (msg) => logs.push(msg) };
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      finalDelivery: "new",
      logger,
    });

    await deliver({ text: "Working on a very long step" }, { progress: true, rendered: true });
    fake.sendMessage = vi.fn(async () => {
      throw new Error("send rejected");
    });

    await expect(
      deliver({ text: "OK" }, { kind: "final", final: true }),
    ).resolves.toBeUndefined();

    expect(fake.deletes).toHaveLength(0);
    expect(fake.edits.map((e) => e.text)).toEqual(["Working on a very long step", "OK"]);
    expect(logs.some((l) => l.includes("fell back to draft edit"))).toBe(true);
  });

  it("send failure plus fallback edit failure keeps the draft and rethrows the send error", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", editFails: true, dmSendFails: true });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      finalDelivery: "new",
    });

    await expect(
      deliver({ text: "Final" }, { kind: "final", final: true }),
    ).rejects.toThrow("send rejected");

    expect(fake.deletes).toHaveLength(0);
    expect(fake.edits).toHaveLength(1);
    expect(getLiveEditDeliverStats(deliver)?.editFailures).toBe(1);
  });

  it("card placeholder (uneditable): sends final first, deletes card draft, and keeps card on send failure", async () => {
    const order: string[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const baseSend = fake.sendMessage;
    const baseDelete = fake.deleteMessage;
    fake.sendMessage = vi.fn(async (o) => {
      order.push(`send:${o.text}`);
      return await baseSend(o);
    });
    fake.deleteMessage = vi.fn(async (o) => {
      order.push(`delete:${o.messageId}`);
      return await baseDelete(o);
    });

    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "card-1", chatId: "chat-u1", text: "Generating…" },
      initialDraftEditable: false,
      finalDelivery: "new",
    });
    await deliver({ text: "Card final" }, { kind: "final", final: true });
    expect(order).toEqual(["send:Card final", "delete:card-1"]);
    expect(fake.edits).toHaveLength(0);

    const failing = makeFakeClient({ dmChatId: "chat-u1", dmSendFails: true });
    const d2 = createLiveEditDeliver({
      client: failing,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "card-2", chatId: "chat-u1", text: "Generating…" },
      initialDraftEditable: false,
      finalDelivery: "new",
    });
    await expect(d2({ text: "Card final" }, { kind: "final", final: true })).rejects.toThrow(
      "send rejected",
    );
    expect(failing.deletes).toHaveLength(0);
    expect(failing.edits).toHaveLength(0);
  });

  it("streaming.mode off (enabled=false): sends final new message then retires placeholder; failureNotice edits in place", async () => {
    const order: string[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const baseSend = fake.sendMessage;
    const baseDelete = fake.deleteMessage;
    fake.sendMessage = vi.fn(async (o) => {
      order.push(`send:${o.text}`);
      return await baseSend(o);
    });
    fake.deleteMessage = vi.fn(async (o) => {
      order.push(`delete:${o.messageId}`);
      return await baseDelete(o);
    });

    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      finalDelivery: "new",
    });
    await deliver({ text: "Legacy final" }, { kind: "final", final: true });
    expect(order).toEqual(["send:Legacy final", "delete:ph-1"]);
    expect(fake.edits).toHaveLength(0);

    const noticeFake = makeFakeClient({ dmChatId: "chat-u1" });
    const noticeDeliver = createLiveEditDeliver({
      client: noticeFake,
      to: "u1",
      isDm: true,
      enabled: false,
      initialDraft: { messageId: "ph-2", chatId: "chat-u1", text: "💭 …" },
      finalDelivery: "new",
    });
    await noticeDeliver({ text: "⚠️ Couldn't process that message." }, { failureNotice: true });
    expect(noticeFake.sends).toHaveLength(0);
    expect(noticeFake.deletes).toHaveLength(0);
    expect(noticeFake.edits).toEqual([
      { chatId: "chat-u1", messageId: "ph-2", text: "⚠️ Couldn't process that message." },
    ]);
  });

  it("partial mode: snapshots edit the draft, shorter final sends as new message and retires draft", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      finalDelivery: "new",
    });

    await deliver({ text: "Hello world, this is a draft preview" }, { snapshot: true });
    await deliver({ text: "Hello world" }, { kind: "final", final: true });

    expect(fake.edits.map((e) => e.text)).toEqual(["Hello world, this is a draft preview"]);
    expect(fake.sends.map((s) => s.text)).toEqual(["Hello world"]);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
  });

  it("block mode: duplicate final block still sends a new message and retires the draft", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      finalDelivery: "new",
    });

    await deliver({ text: "Part 1" });
    await deliver({ text: "Part 1" }, { kind: "final", final: true });

    expect(fake.edits.map((e) => e.text)).toEqual(["Part 1"]);
    expect(fake.sends.map((s) => s.text)).toEqual(["Part 1"]);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
  });

  it("chunked long answer: sends all chunks as new messages first, then retires draft; chunk-0 failure falls back", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 10,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      finalDelivery: "new",
    });

    await deliver({ text: "1234567890abcdefghij" }, { kind: "final", final: true });
    expect(fake.sends.map((s) => s.text)).toEqual(["1234567890", "abcdefghij"]);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(fake.edits).toHaveLength(0);

    const failFirst = makeFakeClient({ dmChatId: "chat-u1" });
    let calls = 0;
    const baseSend = failFirst.sendMessage;
    failFirst.sendMessage = vi.fn(async (o) => {
      calls++;
      if (calls === 1) throw new Error("first chunk failed");
      return await baseSend(o);
    });
    const d2 = createLiveEditDeliver({
      client: failFirst,
      to: "u1",
      isDm: true,
      enabled: true,
      charLimit: 10,
      initialDraft: { messageId: "ph-2", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      finalDelivery: "new",
    });
    await d2({ text: "1234567890abcdefghij" }, { kind: "final", final: true });
    expect(failFirst.deletes).toHaveLength(0);
    expect(failFirst.edits.map((e) => e.text)).toEqual(["1234567890"]);
    expect(failFirst.sends.map((s) => s.text)).toEqual(["abcdefghij"]);
  });

  it("media and card replies keep caption on upload, send first, and retire draft instead of duplicating text", async () => {
    const mediaFake = makeFakeClient({ dmChatId: "chat-u1" });
    const mediaDeliver = createLiveEditDeliver({
      client: mediaFake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      mediaReadFile: async () => Buffer.from("hello"),
      finalDelivery: "new",
    });
    await mediaDeliver({ text: "Here is the file", mediaUrl: "/tmp/doc.txt" }, { kind: "final", final: true });
    expect(mediaFake.mediaSends).toHaveLength(1);
    expect(mediaFake.mediaSends[0].text).toBe("Here is the file");
    expect(mediaFake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(mediaFake.edits).toHaveLength(0);

    const cardFake = makeFakeClient({ dmChatId: "chat-u1" });
    const cardDeliver = createLiveEditDeliver({
      client: cardFake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-2", chatId: "chat-u1", text: "💭 …" },
      finalDelivery: "new",
    });
    await cardDeliver(
      {
        text: "Pick an option",
        channelData: { cliqCard: { buttons: [{ label: "A", action: "a" }] } },
      },
      { kind: "final", final: true },
    );
    expect(cardFake.cardSends).toHaveLength(1);
    expect(cardFake.cardSends[0].text).toBe("Pick an option");
    expect(cardFake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-2" }]);
    expect(cardFake.edits).toHaveLength(0);
  });

  it("leaves silent NO_REPLY cleanup and failureNotice edits untouched", async () => {
    const silentFake = makeFakeClient({ dmChatId: "chat-u1", deleteFails: true });
    const silentDeliver = createLiveEditDeliver({
      client: silentFake,
      to: "u1",
      isDm: true,
      enabled: true,
      finalDelivery: "new",
    });
    await silentDeliver({ text: "Working" }, { progress: true, rendered: true });
    await deleteLiveEditProgressDraft(silentDeliver);
    expect(silentFake.deletes).toEqual([{ chatId: "chat-u1", messageId: "m1" }]);
    expect(silentFake.edits.at(-1)).toMatchObject({ messageId: "m1", text: " " });

    const failFake = makeFakeClient({ dmChatId: "chat-u1" });
    const failDeliver = createLiveEditDeliver({
      client: failFake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      finalDelivery: "new",
    });
    await failDeliver({ text: "⚠️ Couldn't process that message." }, { failureNotice: true });
    expect(failFake.sends).toHaveLength(0);
    expect(failFake.deletes).toHaveLength(0);
    expect(failFake.edits).toEqual([
      { chatId: "chat-u1", messageId: "ph-1", text: "⚠️ Couldn't process that message." },
    ]);
  });
});

describe("createLiveEditDeliver — progress-draft rotation on steer (issue #432)", () => {
  function makeRotationSignal() {
    let pending = false;
    return {
      set: () => {
        pending = true;
      },
      rotation: {
        isPending: () => pending,
        consume: () => {
          if (!pending) return false;
          pending = false;
          return true;
        },
      },
    };
  }

  it("retires the old draft and sends one new draft on the next progress update without editing the old id", async () => {
    const order: string[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const baseSend = fake.sendMessage;
    const baseDelete = fake.deleteMessage;
    const baseEdit = fake.editMessage;
    fake.sendMessage = vi.fn(async (o) => {
      const res = await baseSend(o);
      order.push(`send:${res.messageId}:${o.text}`);
      return res;
    });
    fake.deleteMessage = vi.fn(async (o) => {
      order.push(`delete:${o.messageId}`);
      return await baseDelete(o);
    });
    fake.editMessage = vi.fn(async (o) => {
      order.push(`edit:${o.messageId}:${o.text}`);
      return await baseEdit(o);
    });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      progressDraftRotation: signal.rotation,
    });

    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    signal.set();
    await deliver({ text: "Working step 2" }, { progress: true, rendered: true });
    await deliver({ text: "Working step 3" }, { progress: true, rendered: true });

    expect(order).toEqual([
      "send:m1:Working step 1",
      "send:m2:Working step 2",
      "delete:m1",
      "edit:m2:Working step 3",
    ]);
    expect(fake.edits.filter((e) => e.messageId === "m1")).toHaveLength(0);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(true);
  });

  it("keeps editing the single draft in place when no rotation signal is set", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      progressDraftRotation: signal.rotation,
    });

    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    await deliver({ text: "Working step 2" }, { progress: true, rendered: true });

    expect(fake.sends).toHaveLength(1);
    expect(fake.deletes).toHaveLength(0);
    expect(fake.edits).toEqual([{ chatId: "chat-u1", messageId: "m1", text: "Working step 2" }]);
  });

  it("falls back to editing the old draft when delete fails, then sends the new draft", async () => {
    const order: string[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1", deleteFails: true });
    const baseSend = fake.sendMessage;
    const baseDelete = fake.deleteMessage;
    const baseEdit = fake.editMessage;
    fake.sendMessage = vi.fn(async (o) => {
      const res = await baseSend(o);
      order.push(`send:${res.messageId}:${o.text}`);
      return res;
    });
    fake.deleteMessage = vi.fn(async (o) => {
      order.push(`delete:${o.messageId}`);
      return await baseDelete(o);
    });
    fake.editMessage = vi.fn(async (o) => {
      order.push(`edit:${o.messageId}:${o.text}`);
      return await baseEdit(o);
    });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      progressDraftRotation: signal.rotation,
    });

    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    signal.set();
    await deliver({ text: "Working step 2" }, { progress: true, rendered: true });

    expect(order).toEqual([
      "send:m1:Working step 1",
      "send:m2:Working step 2",
      "delete:m1",
      "edit:m1: ",
    ]);
  });

  it("still creates the new draft and logs a redacted progress draft unretired warn when delete and edit fallback both fail", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1", deleteFails: true });
    const baseEdit = fake.editMessage;
    fake.editMessage = vi.fn(async (o) => {
      if (o.messageId === "m1") {
        fake.edits.push(o);
        const err = new Error("cliq: send failed [format_rejected] status=400: private-body");
        (err as { status?: number }).status = 400;
        (err as { kind?: string }).kind = "format_rejected";
        throw err;
      }
      return await baseEdit(o);
    });
    const warns: string[] = [];
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      progressDraftRotation: signal.rotation,
      logger: { warn: (msg) => warns.push(msg) },
    });

    await deliver({ text: "secret progress text" }, { progress: true, rendered: true });
    signal.set();
    await deliver({ text: "Working step 2" }, { progress: true, rendered: true });

    expect(fake.sends).toHaveLength(2);
    expect(fake.sends[1].text).toBe("Working step 2");
    expect(getLiveEditProgressDraftActive(deliver)).toBe(true);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("[cliq] progress draft unretired:");
    expect(warns[0]).toContain("target=dm");
    expect(warns[0]).toContain("messageId=m1");
    expect(warns[0]).toContain("delete=failed");
    expect(warns[0]).not.toContain("secret progress text");
    expect(warns[0]).not.toContain("private-body");
  });

  it("delivers the final answer cleanly after rotation for both finalDelivery edit and new", async () => {
    for (const finalDelivery of ["edit", "new"] as const) {
      const fake = makeFakeClient({ dmChatId: "chat-u1" });
      const signal = makeRotationSignal();
      const deliver = createLiveEditDeliver({
        client: fake,
        to: "u1",
        isDm: true,
        enabled: true,
        minEditIntervalMs: 0,
        finalDelivery,
        progressDraftRotation: signal.rotation,
      });

      await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
      signal.set();
      await deliver({ text: "Working step 2" }, { progress: true, rendered: true });
      await deliver({ text: "Final answer" }, { kind: "final", final: true });

      expect(fake.edits.filter((e) => e.messageId === "m1")).toHaveLength(0);
      if (finalDelivery === "edit") {
        expect(fake.sends).toHaveLength(2);
        expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "m1" }]);
        expect(fake.edits).toEqual([{ chatId: "chat-u1", messageId: "m2", text: "Final answer" }]);
      } else {
        expect(fake.sends).toHaveLength(3);
        expect(fake.sends[2].text).toBe("Final answer");
        expect(fake.deletes).toEqual([
          { chatId: "chat-u1", messageId: "m1" },
          { chatId: "chat-u1", messageId: "m2" },
        ]);
        expect(fake.edits).toHaveLength(0);
      }
    }
  });

  it("consumes a pending rotation signal before sending the first draft so the second update does not rotate spuriously", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      progressDraftRotation: signal.rotation,
    });

    signal.set();
    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    await deliver({ text: "Working step 2" }, { progress: true, rendered: true });

    expect(fake.sends).toHaveLength(1);
    expect(fake.deletes).toHaveLength(0);
    expect(fake.edits).toEqual([{ chatId: "chat-u1", messageId: "m1", text: "Working step 2" }]);
  });

  it("rotates an untouched thinking placeholder on the first progress update after a steer", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      initialDraft: { messageId: "ph-1", chatId: "chat-u1", text: "💭 …" },
      minEditIntervalMs: 0,
      progressDraftRotation: signal.rotation,
    });

    signal.set();
    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });

    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "ph-1" }]);
    expect(fake.edits).toHaveLength(0);
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0].text).toBe("Working step 1");
    expect(getLiveEditProgressDraftActive(deliver)).toBe(true);
    expect(getLiveEditPlaceholderConsumed(deliver)).toBe(true);
  });

  it("respects minEditIntervalMs and 429 retry-after backoff on the rotated send (and lets flush bypass throttle)", async () => {
    let now = 10_000;
    const sleeps: number[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const baseSend = fake.sendMessage;
    let sendCalls = 0;
    fake.sendMessage = vi.fn(async (o) => {
      sendCalls++;
      if (sendCalls === 2) {
        const err = new Error("cliq: send failed [transient] status=429");
        (err as { status?: number }).status = 429;
        (err as { retryAfterMs?: number }).retryAfterMs = 1_250;
        throw err;
      }
      return await baseSend(o);
    });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 1_000,
      progressDraftRotation: signal.rotation,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    now += 300;
    signal.set();
    await deliver({ text: "Working step 2" }, { progress: true, rendered: true });

    expect(sleeps).toEqual([700, 1_250]);
    expect(getLiveEditDeliverStats(deliver)?.rateLimitRetries).toBe(1);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "m1" }]);
    expect(fake.sends).toHaveLength(2);

    // flush bypasses minEditIntervalMs on a second rotation
    now += 200;
    signal.set();
    await deliver({ text: "Working step 3" }, { progress: true, flush: true, rendered: true });
    expect(sleeps).toEqual([700, 1_250]);
    expect(fake.deletes).toEqual([
      { chatId: "chat-u1", messageId: "m1" },
      { chatId: "chat-u1", messageId: "m2" },
    ]);
    expect(fake.sends).toHaveLength(3);
  });

  it("aborts a pending throttled progress edit without editing the old id when rotation arrives", async () => {
    let now = 20_000;
    let sleepCalls = 0;
    let releaseFirstSleep: (() => void) | undefined;
    const sleeps: number[] = [];
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 1_000,
      progressDraftRotation: signal.rotation,
      now: () => now,
      sleep: async (ms) => {
        sleepCalls++;
        sleeps.push(ms);
        if (sleepCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstSleep = resolve;
          });
          return;
        }
        now += ms;
      },
    });

    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    const pendingEdit = deliver({ text: "Working step 2" }, { progress: true, rendered: true });
    await vi.waitFor(() => expect(releaseFirstSleep).toBeDefined());

    signal.set();
    const rotatedUpdate = deliver({ text: "Working step 3" }, { progress: true, rendered: true });
    await Promise.all([pendingEdit, rotatedUpdate]);

    expect(fake.edits).toHaveLength(0);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "m1" }]);
    expect(fake.sends.map((s) => s.text)).toEqual(["Working step 1", "Working step 3"]);
    expect(sleeps).toEqual([1_000, 1_000]);
    releaseFirstSleep?.();
  });

  it("does not post a stale rotated progress draft when a final reply arrives during the rotation throttle wait", async () => {
    let now = 30_000;
    let releaseSleep: (() => void) | undefined;
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 1_000,
      progressDraftRotation: signal.rotation,
      now: () => now,
      sleep: async () => {
        await new Promise<void>((resolve) => {
          releaseSleep = resolve;
        });
      },
    });

    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    signal.set();
    const rotated = deliver({ text: "Working step 2" }, { progress: true, rendered: true });
    await vi.waitFor(() => expect(releaseSleep).toBeDefined());

    const final = deliver({ text: "Final answer" }, { kind: "final", final: true });
    await Promise.all([rotated, final]);

    // Core/Telegram/Slack deferred retirement: because final arrived before the
    // replacement draft sent, m1 was never prematurely deleted and receives the
    // final edit in place under default finalDelivery: "edit".
    expect(fake.deletes).toHaveLength(0);
    expect(fake.sends.map((s) => s.text)).toEqual(["Working step 1"]);
    expect(fake.edits).toEqual([{ chatId: "chat-u1", messageId: "m1", text: "Final answer" }]);
    releaseSleep?.();
  });

  it("keeps the previous draft intact when the rotated send fails and retries rotation on the next progress update", async () => {
    const fake = makeFakeClient({ dmChatId: "chat-u1" });
    const baseSend = fake.sendMessage;
    let sendCalls = 0;
    fake.sendMessage = vi.fn(async (o) => {
      sendCalls++;
      if (sendCalls === 2) {
        throw new Error("cliq: send failed [fatal] status=500");
      }
      return await baseSend(o);
    });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "u1",
      isDm: true,
      enabled: true,
      minEditIntervalMs: 0,
      progressDraftRotation: signal.rotation,
    });

    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    signal.set();
    await expect(
      deliver({ text: "Working step 2" }, { progress: true, rendered: true }),
    ).rejects.toThrow("status=500");

    // Old draft must not be deleted or edited after a failed replacement send.
    expect(fake.deletes).toHaveLength(0);
    expect(fake.edits).toHaveLength(0);

    // Next progress update retries creating the new draft, then retires m1.
    await deliver({ text: "Working step 3" }, { progress: true, rendered: true });
    expect(fake.sends.map((s) => s.text)).toEqual(["Working step 1", "Working step 3"]);
    expect(fake.deletes).toEqual([{ chatId: "chat-u1", messageId: "m1" }]);
    expect(fake.edits).toHaveLength(0);
    expect(getLiveEditProgressDraftActive(deliver)).toBe(true);
  });

  it("resolves group chatId and rotates channel progress drafts cleanly", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_team" });
    const signal = makeRotationSignal();
    const deliver = createLiveEditDeliver({
      client: fake,
      to: "team",
      isDm: false,
      enabled: true,
      minEditIntervalMs: 0,
      progressDraftRotation: signal.rotation,
    });

    await deliver({ text: "Working step 1" }, { progress: true, rendered: true });
    signal.set();
    await deliver({ text: "Working step 2" }, { progress: true, rendered: true });
    await deliver({ text: "Channel final" }, { kind: "final", final: true });

    expect(fake.deletes).toEqual([{ chatId: "CT_team", messageId: "m1" }]);
    expect(fake.edits).toEqual([{ chatId: "CT_team", messageId: "m2", text: "Channel final" }]);
    expect(fake.sends).toHaveLength(2);
  });
});
