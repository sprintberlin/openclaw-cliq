import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  buildCliqInboundDebounceKey,
  createCliqInboundDebouncer,
  hasStableDebounceEventId,
  mergeCliqInboundBatch,
  resolveCliqInboundDebounceMs,
  shouldDebounceCliqInbound,
  type CliqIngressMonitorLifecycleLike,
} from "./inbound-debounce.js";
import type { ParsedCliqInbound } from "./inbound.js";
import type { ResolvedCliqAccount } from "./client.js";
import {
  CliqIngressMonitorRegistry,
  setCliqIngressGlobalsForTest,
  type CliqIngressRuntimeSurface,
} from "./ingress-runtime.js";
import { createTestIngressQueue } from "./test-ingress-queue.js";
import { resetCliqDedupeForTest } from "./dedupe.js";
import {
  createCliqTestConfig,
  createMockIncomingRequest,
  createMockServerResponse,
  createTestRuntimeChannel,
  registerCliqPluginForTest,
} from "./test-api.js";

const TEST_ACCOUNT = {
  accountId: null,
  botId: "bot-1",
  botName: "openclaw-bot",
  selfSenderIds: ["bot-1"],
} as unknown as ResolvedCliqAccount;

function makeParsed(overrides: Partial<ParsedCliqInbound> = {}): ParsedCliqInbound {
  return {
    messageId: "evt:1",
    timestamp: "2026-12-22T19:00:00.000Z",
    chatId: "chat-dm-1",
    senderId: "user-1",
    senderName: "Alice",
    text: "hello",
    isGroup: false,
    isMention: false,
    mentionIds: [],
    attachments: [],
    handler: "message",
    ...overrides,
  };
}

function makeLifecycle(overrides: Partial<CliqIngressMonitorLifecycleLike> = {}) {
  const controller = new AbortController();
  const events: string[] = [];
  const lifecycle: CliqIngressMonitorLifecycleLike = {
    admission: "exclusive",
    abortSignal: controller.signal,
    onAdopted: vi.fn(async () => {
      events.push("adopted");
    }),
    onDeferred: vi.fn(() => {
      events.push("deferred");
    }),
    onDeferredHeartbeat: vi.fn(() => {
      events.push("heartbeat");
    }),
    onAdoptionFinalizing: vi.fn(() => {
      events.push("finalizing");
    }),
    onFailed: vi.fn(async () => {
      events.push("failed");
    }),
    onCancelled: vi.fn(async () => {
      events.push("cancelled");
    }),
    onAbandoned: vi.fn(async () => {
      events.push("abandoned");
    }),
    ...overrides,
  };
  return { lifecycle, controller, events };
}

function cfgWithDebounce(
  byChannelCliq?: number,
  globalDebounceMs?: number,
): OpenClawConfig {
  return {
    messages: {
      inbound: {
        ...(globalDebounceMs !== undefined ? { debounceMs: globalDebounceMs } : {}),
        ...(byChannelCliq !== undefined
          ? { byChannel: { cliq: byChannelCliq } }
          : {}),
      },
    },
  } as unknown as OpenClawConfig;
}

async function waitFor(
  predicate: () => boolean,
  options?: { timeoutMs?: number; intervalMs?: number },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 3000;
  const intervalMs = options?.intervalMs ?? 15;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("resolveCliqInboundDebounceMs", () => {
  it("returns 0 when unset", () => {
    expect(resolveCliqInboundDebounceMs({} as OpenClawConfig)).toBe(0);
  });

  it("honors messages.inbound.byChannel.cliq over global debounceMs", () => {
    expect(resolveCliqInboundDebounceMs(cfgWithDebounce(2500, 500))).toBe(2500);
    expect(resolveCliqInboundDebounceMs(cfgWithDebounce(0, 500))).toBe(0);
  });

  it("falls back to messages.inbound.debounceMs when byChannel.cliq is unset", () => {
    expect(resolveCliqInboundDebounceMs(cfgWithDebounce(undefined, 1500))).toBe(1500);
  });
});

describe("buildCliqInboundDebounceKey / hasStableDebounceEventId", () => {
  it("scopes DM keys by account, chat, and sender", () => {
    expect(buildCliqInboundDebounceKey("acct-a", makeParsed())).toBe(
      "cliq:acct-a:dm:chat-dm-1:user-1",
    );
    expect(buildCliqInboundDebounceKey(null, makeParsed())).toBe(
      "cliq:default:dm:chat-dm-1:user-1",
    );
  });

  it("returns null for group messages or missing sender/chat", () => {
    expect(
      buildCliqInboundDebounceKey(null, makeParsed({ isGroup: true, channelUniqueName: "eng" })),
    ).toBeNull();
    expect(buildCliqInboundDebounceKey(null, makeParsed({ chatId: "" }))).toBeNull();
    expect(buildCliqInboundDebounceKey(null, makeParsed({ senderId: "" }))).toBeNull();
  });

  it("treats evt: and native ids as stable and syn: / empty as unstable", () => {
    expect(hasStableDebounceEventId(makeParsed({ messageId: "evt:abc" }))).toBe(true);
    expect(hasStableDebounceEventId(makeParsed({ messageId: "1700000000.123" }))).toBe(true);
    expect(hasStableDebounceEventId(makeParsed({ messageId: "syn:deadbeef" }))).toBe(false);
    expect(hasStableDebounceEventId(makeParsed({ messageId: "" }))).toBe(false);
  });
});

describe("shouldDebounceCliqInbound", () => {
  it("debounces DMs with text, attachments, or attachment-only payloads", () => {
    expect(shouldDebounceCliqInbound(makeParsed({ text: "Check these" }), TEST_ACCOUNT)).toBe(true);
    expect(
      shouldDebounceCliqInbound(
        makeParsed({ text: "", attachments: [{ fileName: "a.pdf" }] }),
        TEST_ACCOUNT,
      ),
    ).toBe(true);
    expect(
      shouldDebounceCliqInbound(
        makeParsed({ text: "first file", attachments: [{ fileName: "a.png" }] }),
        TEST_ACCOUNT,
      ),
    ).toBe(true);
  });

  it("bypasses groups, commands, abort intents, control actions, catchup, and empty events", () => {
    expect(shouldDebounceCliqInbound(makeParsed({ isGroup: true }), TEST_ACCOUNT)).toBe(false);
    expect(shouldDebounceCliqInbound(makeParsed({ text: "/stop" }), TEST_ACCOUNT)).toBe(false);
    expect(
      shouldDebounceCliqInbound(makeParsed({ text: "/stop@openclaw-bot" }), TEST_ACCOUNT),
    ).toBe(false);
    expect(shouldDebounceCliqInbound(makeParsed({ text: "stop" }), TEST_ACCOUNT)).toBe(false);
    expect(shouldDebounceCliqInbound(makeParsed({ text: "/new" }), TEST_ACCOUNT)).toBe(false);
    expect(shouldDebounceCliqInbound(makeParsed({ text: "/model" }), TEST_ACCOUNT)).toBe(false);
    expect(shouldDebounceCliqInbound(makeParsed({ handler: "catchup" }), TEST_ACCOUNT)).toBe(false);
    expect(
      shouldDebounceCliqInbound(makeParsed({ confirmAction: "confirm" }), TEST_ACCOUNT),
    ).toBe(false);
    expect(
      shouldDebounceCliqInbound(
        makeParsed({ pairingAction: { kind: "approve", code: "123456" } }),
        TEST_ACCOUNT,
      ),
    ).toBe(false);
    expect(
      shouldDebounceCliqInbound(makeParsed({ formValues: { k: "v" } }), TEST_ACCOUNT),
    ).toBe(false);
    expect(
      shouldDebounceCliqInbound(makeParsed({ text: "   ", attachments: [] }), TEST_ACCOUNT),
    ).toBe(false);
  });
});

describe("mergeCliqInboundBatch", () => {
  it("returns single-item batches untouched", () => {
    const single = makeParsed({ text: "only one", attachments: [{ fileName: "only.txt" }] });
    expect(mergeCliqInboundBatch([single])).toBe(single);
  });

  it("merges a 5-event multi-attachment burst into one turn preserving text and order", () => {
    const items = [
      makeParsed({
        messageId: "evt:1",
        text: "Please review these 4 files",
        attachments: [{ fileName: "f1.pdf", bytes: new Uint8Array([1]) }],
        nativeMessageId: "native-1",
        nativeMessageIdSource: "message_details.message.id",
      }),
      makeParsed({
        messageId: "evt:2",
        text: "",
        attachments: [{ fileName: "f2.pdf", bytes: new Uint8Array([2]) }],
      }),
      makeParsed({
        messageId: "evt:3",
        text: "",
        attachments: [{ fileName: "f3.pdf", bytes: new Uint8Array([3]) }],
      }),
      makeParsed({
        messageId: "evt:4",
        text: "",
        attachments: [{ fileName: "f4.pdf", bytes: new Uint8Array([4]) }],
      }),
      makeParsed({
        messageId: "evt:5",
        text: "Thanks!",
        attachments: [],
      }),
    ];

    const merged = mergeCliqInboundBatch(items);
    expect(merged.messageId).toBe("evt:1");
    expect(merged.nativeMessageId).toBe("native-1");
    expect(merged.nativeMessageIdSource).toBe("message_details.message.id");
    expect(merged.text).toBe("Please review these 4 files\nThanks!");
    expect(merged.attachments.map((a) => a.fileName)).toEqual([
      "f1.pdf",
      "f2.pdf",
      "f3.pdf",
      "f4.pdf",
    ]);
  });

  it("dedupes identical non-empty fileIds while preserving distinct id-less files", () => {
    const merged = mergeCliqInboundBatch([
      makeParsed({
        messageId: "evt:1",
        attachments: [
          { fileId: "same-id", fileName: "dup.pdf" },
          { fileName: "scan.png", bytes: new Uint8Array([1]) },
        ],
      }),
      makeParsed({
        messageId: "evt:2",
        attachments: [
          { fileId: "same-id", fileName: "dup.pdf" },
          { fileName: "scan.png", bytes: new Uint8Array([2]) },
        ],
      }),
    ]);

    expect(merged.attachments).toHaveLength(3);
    expect(merged.attachments[0]?.fileId).toBe("same-id");
    expect(merged.attachments[1]?.bytes).toEqual(new Uint8Array([1]));
    expect(merged.attachments[2]?.bytes).toEqual(new Uint8Array([2]));
  });
});

describe("createCliqInboundDebouncer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds a multi-attachment DM burst and dispatches one merged turn", async () => {
    const dispatched: ParsedCliqInbound[] = [];
    const debouncer = createCliqInboundDebouncer({
      resolveDebounceMs: () => 2500,
      dispatchBatch: async ({ merged }) => {
        dispatched.push(merged);
      },
    });

    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({
        messageId: "evt:1",
        text: "Review these",
        attachments: [{ fileName: "a.pdf" }],
      }),
    });
    await vi.advanceTimersByTimeAsync(1000);
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({
        messageId: "evt:2",
        text: "",
        attachments: [{ fileName: "b.pdf" }],
      }),
    });
    await vi.advanceTimersByTimeAsync(1000);
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({
        messageId: "evt:3",
        text: "",
        attachments: [{ fileName: "c.pdf" }],
      }),
    });

    expect(dispatched).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2499);
    expect(dispatched).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await debouncer.drain();

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.text).toBe("Review these");
    expect(dispatched[0]?.attachments.map((a) => a.fileName)).toEqual([
      "a.pdf",
      "b.pdf",
      "c.pdf",
    ]);
  });

  it("bypasses the window for /stop and /new without merging them into a burst", async () => {
    const dispatched: ParsedCliqInbound[] = [];
    const debouncer = createCliqInboundDebouncer({
      resolveDebounceMs: () => 3000,
      dispatchBatch: async ({ merged }) => {
        dispatched.push(merged);
      },
    });

    // Standalone /new runs immediately.
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:new-1", text: "/new" }),
    });
    expect(dispatched.map((p) => p.text)).toEqual(["/new"]);

    // Buffered attachment followed by /stop: flushes burst immediately, then /stop immediately.
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({
        messageId: "evt:file-1",
        text: "with file",
        attachments: [{ fileName: "doc.pdf" }],
      }),
    });
    expect(dispatched).toHaveLength(1);

    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:stop-1", text: "/stop" }),
    });
    await debouncer.drain();

    expect(dispatched.map((p) => p.text)).toEqual(["/new", "with file", "/stop"]);
    expect(dispatched[1]?.attachments).toEqual([{ fileName: "doc.pdf" }]);
    expect(dispatched[2]?.attachments).toEqual([]);
  });

  it("isolates different senders and chats into separate turns", async () => {
    const dispatched: ParsedCliqInbound[] = [];
    const debouncer = createCliqInboundDebouncer({
      resolveDebounceMs: () => 1000,
      dispatchBatch: async ({ merged }) => {
        dispatched.push(merged);
      },
    });

    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:a1", senderId: "user-a", chatId: "chat-a", text: "A" }),
    });
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:b1", senderId: "user-b", chatId: "chat-b", text: "B" }),
    });

    await vi.advanceTimersByTimeAsync(1000);
    await debouncer.drain();

    expect(dispatched).toHaveLength(2);
    expect(dispatched.map((p) => p.text).sort()).toEqual(["A", "B"]);
  });

  it("skips already-dispatched eventIds after merge while allowing syn: repeats", async () => {
    const dispatched: ParsedCliqInbound[] = [];
    const skipped: string[] = [];
    const debouncer = createCliqInboundDebouncer({
      resolveDebounceMs: () => 1000,
      dispatchBatch: async ({ merged }) => {
        dispatched.push(merged);
      },
      onDuplicateSkipped: (item) => skipped.push(item.parsed.messageId),
    });

    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:m1", text: "one", attachments: [{ fileName: "1.png" }] }),
    });
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:m2", text: "", attachments: [{ fileName: "2.png" }] }),
    });
    await vi.advanceTimersByTimeAsync(1000);
    await debouncer.drain();

    expect(dispatched).toHaveLength(1);

    // Replay of evt:m2 (the second file in the already-merged turn) is skipped.
    const replayOutcome = await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:m2", text: "", attachments: [{ fileName: "2.png" }] }),
    });
    expect(replayOutcome).toBe("duplicate");
    expect(skipped).toEqual(["evt:m2"]);
    expect(dispatched).toHaveLength(1);

    // Content-derived syn: ids are NOT permanently suppressed across turns.
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "syn:abc", text: "repeat me" }),
    });
    await vi.advanceTimersByTimeAsync(1000);
    await debouncer.drain();
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "syn:abc", text: "repeat me" }),
    });
    await vi.advanceTimersByTimeAsync(1000);
    await debouncer.drain();
    expect(dispatched).toHaveLength(3);
  });

  it("does not mark eventIds dispatched when flush throws and fans out lifecycle failure", async () => {
    let shouldFail = true;
    const dispatched: ParsedCliqInbound[] = [];
    const debouncer = createCliqInboundDebouncer({
      resolveDebounceMs: () => 500,
      dispatchBatch: async ({ merged, lifecycle }) => {
        if (shouldFail) throw new Error("transient failure");
        dispatched.push(merged);
        await lifecycle?.onAdopted();
      },
    });

    const first = makeLifecycle();
    const second = makeLifecycle();
    const committed: string[] = [];
    const failed: string[] = [];

    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:r1", text: "hi", attachments: [{ fileName: "1.pdf" }] }),
      ingressLifecycle: first.lifecycle,
      onCommitted: () => committed.push("r1"),
      onFailed: () => failed.push("r1"),
    });
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:r2", text: "", attachments: [{ fileName: "2.pdf" }] }),
      ingressLifecycle: second.lifecycle,
      onCommitted: () => committed.push("r2"),
      onFailed: () => failed.push("r2"),
    });

    await vi.advanceTimersByTimeAsync(500);
    await debouncer.drain();

    expect(failed).toEqual(["r1", "r2"]);
    expect(committed).toEqual([]);
    expect(first.lifecycle.onFailed).toHaveBeenCalledTimes(1);
    expect(second.lifecycle.onFailed).toHaveBeenCalledTimes(1);
    expect(debouncer.isAlreadyDispatched("default", makeParsed({ messageId: "evt:r1" }))).toBe(false);

    // Retry succeeds and marks both adopted/dispatched.
    shouldFail = false;
    const retry1 = makeLifecycle();
    const retry2 = makeLifecycle();
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:r1", text: "hi", attachments: [{ fileName: "1.pdf" }] }),
      ingressLifecycle: retry1.lifecycle,
      onCommitted: () => committed.push("r1"),
    });
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:r2", text: "", attachments: [{ fileName: "2.pdf" }] }),
      ingressLifecycle: retry2.lifecycle,
      onCommitted: () => committed.push("r2"),
    });

    await vi.advanceTimersByTimeAsync(500);
    await debouncer.drain();

    expect(dispatched).toHaveLength(1);
    expect(committed).toEqual(["r1", "r2"]);
    expect(retry1.lifecycle.onAdopted).toHaveBeenCalledTimes(1);
    expect(retry2.lifecycle.onAdopted).toHaveBeenCalledTimes(1);
  });

  it("cancels pending buffers on cancelAccount and releases durable claims via onCancelled", async () => {
    const dispatched: ParsedCliqInbound[] = [];
    const debouncer = createCliqInboundDebouncer({
      resolveDebounceMs: () => 2000,
      dispatchBatch: async ({ merged }) => {
        dispatched.push(merged);
      },
    });
    const lc = makeLifecycle();
    await debouncer.enqueue({
      accountId: "default",
      account: TEST_ACCOUNT,
      parsed: makeParsed({ messageId: "evt:cancel-1", text: "pending" }),
      ingressLifecycle: lc.lifecycle,
    });

    debouncer.cancelAccount("default");
    await vi.advanceTimersByTimeAsync(5000);
    await debouncer.drain();

    expect(dispatched).toHaveLength(0);
    expect(lc.lifecycle.onCancelled).toHaveBeenCalledTimes(1);
  });
});

describe("durable Core ingress debounce integration (issue #388)", () => {
  afterEach(() => {
    setCliqIngressGlobalsForTest(null);
  });

  it("merges a 4-event DM attachment burst into one turn and completes all durable claims", async () => {
    const testQueue = createTestIngressQueue();
    const surface: CliqIngressRuntimeSurface = {
      isAvailable: () => true,
      openQueue: () => testQueue.queue,
    };
    const cfg = createCliqTestConfig({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot-1",
      botName: "openclaw-bot",
      webhookSecret: "s3cr3t",
    });
    (cfg as Record<string, unknown>).messages = {
      inbound: { byChannel: { cliq: 120 } },
    };

    const registry = new CliqIngressMonitorRegistry(surface, () => cfg);
    const dispatched: ParsedCliqInbound[] = [];

    const started = await registry.startAccount("default", {
      deliver: async ({ parsed }, lifecycle) => {
        dispatched.push(parsed);
        await lifecycle?.onAdopted();
        return { kind: "completed" };
      },
    });
    expect(started).toBe("started");

    try {
      for (let i = 1; i <= 4; i++) {
        const res = await registry.admitEvent(
          "default",
          makeParsed({
            messageId: `evt:burst-${i}`,
            text: i === 1 ? "Here are 4 files" : "",
            attachments: [{ fileName: `file-${i}.pdf`, bytes: new Uint8Array([i]) }],
          }),
        );
        expect(res.kind).toBe("admitted");
      }

      await waitFor(() => dispatched.length === 1, { timeoutMs: 2500 });
      await registry.drainDebouncer();
      await waitFor(
        () =>
          ["evt:burst-1", "evt:burst-2", "evt:burst-3", "evt:burst-4"].every(
            (id) => testQueue.statusOf(id) === "completed",
          ),
        { timeoutMs: 2000 },
      );

      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.text).toBe("Here are 4 files");
      expect(dispatched[0]?.attachments.map((a) => a.fileName)).toEqual([
        "file-1.pdf",
        "file-2.pdf",
        "file-3.pdf",
        "file-4.pdf",
      ]);

      // Replaying any event from the burst is rejected as duplicate with no second turn.
      const replay = await registry.admitEvent(
        "default",
        makeParsed({
          messageId: "evt:burst-3",
          text: "",
          attachments: [{ fileName: "file-3.pdf" }],
        }),
      );
      expect(replay.kind).toBe("duplicate");
      expect(dispatched).toHaveLength(1);
    } finally {
      await registry.stopAll();
      registry.resetForTest();
    }
  });

  it("releases buffered claims cleanly without marking them completed when account stops mid-window", async () => {
    const testQueue = createTestIngressQueue();
    const surface: CliqIngressRuntimeSurface = {
      isAvailable: () => true,
      openQueue: () => testQueue.queue,
    };
    const cfg = createCliqTestConfig({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot-1",
      botName: "openclaw-bot",
      webhookSecret: "s3cr3t",
    });
    (cfg as Record<string, unknown>).messages = {
      inbound: { byChannel: { cliq: 5000 } },
    };

    const registry = new CliqIngressMonitorRegistry(surface, () => cfg);
    const dispatched: ParsedCliqInbound[] = [];

    await registry.startAccount("default", {
      deliver: async ({ parsed }, lifecycle) => {
        dispatched.push(parsed);
        await lifecycle?.onAdopted();
        return { kind: "completed" };
      },
    });

    await registry.admitEvent(
      "default",
      makeParsed({
        messageId: "evt:stop-mid-1",
        text: "buffered text",
        attachments: [{ fileName: "mid.pdf" }],
      }),
    );

    await waitFor(() => testQueue.statusOf("evt:stop-mid-1") === "claimed", {
      timeoutMs: 1500,
    });

    await registry.stopAll();
    expect(dispatched).toHaveLength(0);
    expect(testQueue.statusOf("evt:stop-mid-1")).not.toBe("completed");
    registry.resetForTest();
  });

  it("bypasses the debounce window for /stop and /new in durable ingress", async () => {
    const testQueue = createTestIngressQueue();
    const surface: CliqIngressRuntimeSurface = {
      isAvailable: () => true,
      openQueue: () => testQueue.queue,
    };
    const cfg = createCliqTestConfig({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot-1",
      botName: "openclaw-bot",
      webhookSecret: "s3cr3t",
    });
    (cfg as Record<string, unknown>).messages = {
      inbound: { byChannel: { cliq: 4000 } },
    };

    const registry = new CliqIngressMonitorRegistry(surface, () => cfg);
    const dispatched: ParsedCliqInbound[] = [];

    await registry.startAccount("default", {
      deliver: async ({ parsed }, lifecycle) => {
        dispatched.push(parsed);
        await lifecycle?.onAdopted();
        return { kind: "completed" };
      },
    });

    try {
      const start = Date.now();
      await registry.admitEvent(
        "default",
        makeParsed({ messageId: "evt:cmd-stop", text: "/stop" }),
      );
      await waitFor(() => dispatched.length === 1, { timeoutMs: 1500 });
      expect(Date.now() - start).toBeLessThan(1500);
      expect(dispatched[0]?.text).toBe("/stop");
      expect(testQueue.statusOf("evt:cmd-stop")).toBe("completed");
    } finally {
      await registry.stopAll();
      registry.resetForTest();
    }
  });
});

describe("webhook route debounce in after_dispatch fallback mode (issue #388)", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
  });

  afterEach(() => {
    setCliqIngressGlobalsForTest(null);
  });

  it("merges consecutive DM webhook POSTs into one agent turn", async () => {
    const dispatchedBodies: string[] = [];
    const dispatchedAttachments: number[] = [];
    const cfg = createCliqTestConfig({
      clientId: "id",
      clientSecret: "secret",
      botId: "bot-1",
      botName: "openclaw-bot",
      webhookSecret: "s3cr3t",
      ackPolicy: "after_dispatch",
      allowBlockingAck: true,
      allowFrom: ["*"],
    });
    (cfg as Record<string, unknown>).messages = {
      inbound: { byChannel: { cliq: 80 } },
    };

    const runtime = createTestRuntimeChannel(async (params) => {
      const raw = (params as { raw?: ParsedCliqInbound }).raw;
      dispatchedBodies.push(raw?.text ?? "");
      dispatchedAttachments.push(raw?.attachments?.length ?? 0);
    });

    const { webhook } = registerCliqPluginForTest({ config: cfg, runtime });

    const postDm = (eventId: string, text: string, attachments?: string[]) => {
      const res = createMockServerResponse();
      const payload = {
        handler: "message",
        eventId,
        message: text,
        user: { id: "user-42", name: "Alice" },
        chat: { id: "dm-chat-42", type: "direct" },
        ...(attachments ? { attachments } : {}),
      };
      const done = webhook.handler(
        createMockIncomingRequest("POST", payload, {
          "x-cliq-webhook-secret": "s3cr3t",
        }),
        res as unknown as never,
      );
      return { res, done };
    };

    const first = postDm("evt:wh-1", "Check both files", ["one.pdf"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = postDm("evt:wh-2", "", ["two.pdf"]);

    await Promise.all([first.done, second.done]);

    expect(first.res.statusCode).toBe(200);
    expect(second.res.statusCode).toBe(200);
    expect(dispatchedBodies).toHaveLength(1);
    expect(dispatchedBodies[0]).toContain("Check both files");
    expect(dispatchedBodies[0]).toContain("one.pdf");
    expect(dispatchedBodies[0]).toContain("two.pdf");
    expect(dispatchedAttachments).toEqual([2]);
  });
});
