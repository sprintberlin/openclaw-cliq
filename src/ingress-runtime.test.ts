import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createChannelIngressMonitor } from "openclaw/plugin-sdk/channel-outbound";
import {
  CliqIngressMonitorRegistry,
  admitCliqEvent,
  configureCliqIngress,
  setCliqIngressGlobalsForTest,
  createCliqIngressPayloadCodec,
  resolveCliqIngressFacts,
  resolveCliqIngressNonRetryableFailure,
  isCliqConsumerClosedError,
  hasStableCliqIngressIdentity,
  type CliqIngressMonitor,
  type CliqIngressRawEvent,
} from "./ingress-runtime.js";
import { createTestIngressQueue } from "./test-ingress-queue.js";
import {
  createCliqTestConfig,
  createMockIncomingRequest,
  createMockServerResponse,
  createTestRuntimeChannel,
  registerCliqPluginForTest,
  createMentionDelugePayload,
} from "./test-api.js";
import { resetCliqDedupeForTest } from "./dedupe.js";
import type { ParsedCliqInbound } from "./inbound.js";

function fakeParsed(overrides: Partial<ParsedCliqInbound> = {}): ParsedCliqInbound {
  return {
    text: "hello",
    messageId: "m-durable-1",
    timestamp: "2026-10-17T12:00:00Z",
    senderId: "user-1",
    senderName: "Alice",
    chatId: "chat-1",
    isGroup: false,
    isMention: true,
    mentionIds: [],
    attachments: [],
    ...overrides,
  } as ParsedCliqInbound;
}

function fakeRegistryMonitor(
  admitImpl: (raw: { parsed: ParsedCliqInbound }) => Promise<{
    kind: "ignored" | "durable";
    queueResult?: { kind: string; duplicate: boolean; record: { id: string } };
  }>,
): CliqIngressMonitor {
  return {
    admit: admitImpl as CliqIngressMonitor["admit"],
    start: () => {},
    stop: async () => {},
    waitForIdle: async () => {},
    isRunning: () => true,
    isStopped: () => false,
  };
}

describe("cliq ingress facts + codec (issue #261)", () => {
  it("derives eventId from messageId and lanes DMs per sender+chat", () => {
    const facts = resolveCliqIngressFacts(fakeParsed());
    expect(facts).toEqual({ eventId: "m-durable-1", laneKey: "cliq:dm:chat-1:user-1" });
  });

  it("lanes group messages by channel identity", () => {
    const facts = resolveCliqIngressFacts(
      fakeParsed({ isGroup: true, channelUniqueName: "general" }),
    );
    expect(facts?.laneKey).toBe("cliq:group:general");
  });

  it("returns null without a stable event identity (ignored admission)", () => {
    expect(resolveCliqIngressFacts(fakeParsed({ messageId: "" }))).toBeNull();
  });

  it("never durably keys a content-derived syn: identity (issue #114, #261)", () => {
    const parsed = fakeParsed({ messageId: "syn:0123456789abcdef" });
    expect(hasStableCliqIngressIdentity(parsed)).toBe(false);
    expect(resolveCliqIngressFacts(parsed)).toBeNull();
  });

  it("round-trips the serialized payload", () => {
    const codec = createCliqIngressPayloadCodec();
    const parsed = fakeParsed({
      attachments: [{ fileName: "a.png", bytes: new Uint8Array([1, 2, 3]) } as never],
    });
    const body = codec.serialize({ parsed, accountId: "default", receivedAt: 1 });
    const claim = {
      id: "m-durable-1",
      accountId: "default",
      receivedAt: 1,
      claim: { token: "t", ownerId: "o", claimedAt: 1 },
    } as never;
    const raw = codec.deserialize(body, { claim });
    expect(raw.parsed.messageId).toBe("m-durable-1");
    expect(raw.accountId).toBe("default");
    expect(raw.parsed.attachments[0].bytes).toBeInstanceOf(Uint8Array);
  });

  it("rejects a corrupt stored body as invalid-version", () => {
    const codec = createCliqIngressPayloadCodec();
    const claim = { id: "m-durable-1", claim: { token: "t" } } as never;
    expect(() => codec.deserialize("not-json{", { claim })).toThrowError(
      /corrupt|unsupported payload version/i,
    );
  });

  it("rejects an identity change after admission", () => {
    const codec = createCliqIngressPayloadCodec();
    const body = codec.serialize({
      parsed: fakeParsed(),
      accountId: "default",
      receivedAt: 1,
    });
    const claim = { id: "different-id", claim: { token: "t" } } as never;
    expect(() => codec.deserialize(body, { claim })).toThrowError(
      /identity changed/i,
    );
  });
});

describe("cliq ingress monitor registry (issue #261)", () => {
  it("reports unavailable when the runtime has no queue surface", async () => {
    const registry = new CliqIngressMonitorRegistry(null);
    expect(await registry.admitEvent("default", fakeParsed())).toEqual({
      kind: "unavailable",
    });
    expect(await registry.startAccount("default", {})).toBe("unavailable");
  });

  it("reports not_ready before startAccount and readiness after", async () => {
    const registry = new CliqIngressMonitorRegistry({
      isAvailable: () => true,
      openQueue: () => ({}) as never,
    });
    expect(registry.isReady("default")).toBe(false);
    expect(
      await registry.admitEvent("default", fakeParsed(), { waitReadyMs: 0 }),
    ).toEqual({ kind: "not_ready" });
    const err = vi.spyOn(console, "warn").mockImplementation(() => {});
    // startAccount will fail creating a real monitor from an empty queue
    // object; both acceptable outcomes below keep the fallback contract.
    const started = await registry.startAccount("default", {
      deliver: async () => ({ kind: "completed" as const }),
    });
    expect(["started", "unavailable"]).toContain(started);
    err.mockRestore();
    await registry.stopAccount("default");
    expect(registry.isReady("default")).toBe(false);
  });

  it("waits for a still-starting monitor instead of answering not_ready", async () => {
    const registry = new CliqIngressMonitorRegistry({
      isAvailable: () => true,
      openQueue: () => ({}) as never,
    });
    const monitor = fakeRegistryMonitor(async () => ({
      kind: "durable",
      queueResult: { kind: "accepted", duplicate: false, record: { id: "m-durable-1" } },
    }));
    setTimeout(() => registry.setForAccount("default", monitor), 120);
    const result = await registry.admitEvent("default", fakeParsed(), {
      waitReadyMs: 2000,
    });
    expect(result.kind).toBe("admitted");
  });

  it("treats an account whose queue cannot open as unavailable, not not_ready", async () => {
    const registry = new CliqIngressMonitorRegistry({
      isAvailable: () => true,
      openQueue: () => undefined,
    });
    const err = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await registry.startAccount("default", {})).toBe("unavailable");
    expect(await registry.admitEvent("default", fakeParsed())).toEqual({
      kind: "unavailable",
    });
    err.mockRestore();
  });

  it("admitCliqEvent routes through the process registry", async () => {
    const registry = new CliqIngressMonitorRegistry(null);
    setCliqIngressGlobalsForTest({ registry });
    expect(await admitCliqEvent("default", fakeParsed())).toEqual({
      kind: "unavailable",
    });
    setCliqIngressGlobalsForTest(null);
  });
});

describe("webhook durable admission before ack (issue #261)", () => {
  let dispatches: number;

  beforeEach(() => {
    resetCliqDedupeForTest();
    dispatches = 0;
  });

  afterEach(() => {
    setCliqIngressGlobalsForTest(null);
  });

  function registerWithRegistry(
    monitor: CliqIngressMonitor | null,
    hasSurface = true,
  ) {
    const registry = new CliqIngressMonitorRegistry(
      hasSurface ? { isAvailable: () => true, openQueue: () => ({}) as never } : null,
    );
    registry.setReadyWaitMs(0);
    if (monitor) registry.setForAccount("default", monitor);
    const { webhook } = registerCliqPluginForTest({
      config: createCliqTestConfig({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        botName: "openclaw-bot",
        webhookSecret: "s3cr3t",
      }),
      runtime: createTestRuntimeChannel(async () => {
        dispatches += 1;
      }),
    });
    // registerCliqPluginForTest re-configured the globals from the mock
    // runtime; replace them with the fake registry under test.
    setCliqIngressGlobalsForTest({ registry });
    return webhook;
  }

  const post = async (webhook: Parameters<typeof registerCliqPluginForTest>[0] extends never ? never : { handler: (req: unknown, res: unknown) => Promise<boolean> }) => {
    const res = createMockServerResponse();
    const result = await webhook.handler(
      createMockIncomingRequest("POST", createMentionDelugePayload(), {
        "x-cliq-webhook-secret": "s3cr3t",
      }),
      res as unknown as never,
    );
    return { res, result };
  };

  it("durably admits a textless mention before acknowledging it", async () => {
    const accepted: ParsedCliqInbound[] = [];
    const webhook = registerWithRegistry(fakeRegistryMonitor(async ({ parsed }) => {
      accepted.push(parsed);
      return { kind: "durable", queueResult: { kind: "accepted", duplicate: false, record: { id: parsed.messageId } } };
    }));
    const res = createMockServerResponse();
    await webhook.handler(createMockIncomingRequest("POST", createMentionDelugePayload({
      handler: "mention", message: "", eventId: "textless-durable-334",
    }), { "x-cliq-webhook-secret": "s3cr3t" }), res as unknown as never);
    expect(res.statusCode).toBe(200);
    expect(accepted).toHaveLength(1);
    expect(accepted[0].messageId).toBe("evt:textless-durable-334");
    expect(accepted[0].text).toBe("");
    expect(dispatches).toBe(0);
  });

  it("does not acknowledge a textless mention when durable admission fails", async () => {
    const webhook = registerWithRegistry(fakeRegistryMonitor(async () => { throw new Error("append failed"); }));
    const res = createMockServerResponse();
    await webhook.handler(createMockIncomingRequest("POST", createMentionDelugePayload({
      handler: "mention", message: "", eventId: "textless-fail-334",
    }), { "x-cliq-webhook-secret": "s3cr3t" }), res as unknown as never);
    expect(res.statusCode).toBe(503);
    expect(dispatches).toBe(0);
  });

  it("acks 200 after a durable admission without awaiting dispatch", async () => {
    const webhook = registerWithRegistry(
      fakeRegistryMonitor(async () => ({
        kind: "durable",
        queueResult: { kind: "accepted", duplicate: false, record: { id: "m1" } },
      })),
    );
    const { res, result } = await post(webhook as never);
    expect(result).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "received" });
    // The dispatch happens in the drain, not in this request.
    expect(dispatches).toBe(0);
  });

  it("acks 200 on a queue duplicate without a second turn", async () => {
    const webhook = registerWithRegistry(
      fakeRegistryMonitor(async () => ({
        kind: "durable",
        queueResult: { kind: "completed", duplicate: true, record: { id: "m1" } },
      })),
    );
    const { res } = await post(webhook as never);
    expect(res.statusCode).toBe(200);
    expect(dispatches).toBe(0);
  });

  it("answers 503 when the monitor is not ready (durable surface present)", async () => {
    const webhook = registerWithRegistry(null);
    const { res } = await post(webhook as never);
    expect(res.statusCode).toBe(503);
    expect(dispatches).toBe(0);
  });

  it("answers 503 when the durable append fails (never ack an unrecorded event)", async () => {
    const webhook = registerWithRegistry(
      fakeRegistryMonitor(async () => {
        throw new Error("sqlite append failed");
      }),
    );
    const { res } = await post(webhook as never);
    expect(res.statusCode).toBe(503);
    expect(dispatches).toBe(0);
  });

  it("falls through to the pre-queue path when the surface is unavailable", async () => {
    const webhook = registerWithRegistry(null, false);
    const { res } = await post(webhook as never);
    // Pre-queue default after the change: after_receive_record degrades to the
    // legacy await-dispatch flow — 200 with exactly one dispatch.
    expect(res.statusCode).toBe(200);
    expect(dispatches).toBe(1);
  });

  it("after_dispatch bypasses the durable branch entirely", async () => {
    const registry = new CliqIngressMonitorRegistry(null);
    registry.setForAccount(
      "default",
      fakeRegistryMonitor(async () => {
        throw new Error("must not be called");
      }),
    );
    const { webhook } = registerCliqPluginForTest({
      config: createCliqTestConfig({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        botName: "openclaw-bot",
        webhookSecret: "s3cr3t",
        ackPolicy: "after_dispatch",
      }),
      runtime: createTestRuntimeChannel(async () => {
        dispatches += 1;
      }),
    });
    setCliqIngressGlobalsForTest({
      registry: new CliqIngressMonitorRegistry({ isAvailable: () => true, openQueue: () => ({}) as never }),
    });
    const res = createMockServerResponse();
    await webhook.handler(
      createMockIncomingRequest("POST", createMentionDelugePayload(), {
        "x-cliq-webhook-secret": "s3cr3t",
      }),
      res as unknown as never,
    );
    expect(res.statusCode).toBe(200);
    expect(dispatches).toBe(1);
  });
});

function rawEvent(parsed: ParsedCliqInbound): CliqIngressRawEvent {
  return { parsed, accountId: "default", receivedAt: 1 };
}

describe("corrupt queue events stay isolated (issue #262)", () => {
  it("dead-letters a corrupt row through Core and still delivers the next event", async () => {
    const store = createTestIngressQueue();
    const codec = createCliqIngressPayloadCodec();
    const delivered: string[] = [];
    const monitor = createChannelIngressMonitor({
      queue: store.queue,
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async (raw: CliqIngressRawEvent) => {
        delivered.push(raw.parsed.messageId);
        return { kind: "completed" as const };
      },
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    store.seedPending({
      id: "evt-corrupt",
      payload: { version: 1, rawEvent: "not-json{" },
      laneKey: "cliq:dm:chat-1:user-1",
    });
    monitor.start();
    try {
      await monitor.waitForIdle();
      expect(store.statusOf("evt-corrupt")).toBe("failed");
      expect(delivered).toEqual([]);

      const healthy = fakeParsed({ messageId: "evt-healthy", text: "still works" });
      const admitted = await monitor.admit(rawEvent(healthy));
      expect(admitted.kind).toBe("durable");
      await monitor.waitForIdle();
      expect(delivered).toEqual(["evt-healthy"]);
      expect(store.statusOf("evt-healthy")).toBe("completed");
    } finally {
      await monitor.stop();
    }
  });

  it("dead-letters an identity mismatch instead of retrying it", async () => {
    const store = createTestIngressQueue();
    const codec = createCliqIngressPayloadCodec();
    const delivered: string[] = [];
    const monitor = createChannelIngressMonitor({
      queue: store.queue,
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async (raw: CliqIngressRawEvent) => {
        delivered.push(raw.parsed.messageId);
        return { kind: "completed" as const };
      },
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    const body = codec.serialize(rawEvent(fakeParsed({ messageId: "evt-original" })));
    store.seedPending({
      id: "evt-rewritten",
      payload: { version: 1, rawEvent: body },
      laneKey: "cliq:dm:chat-1:user-1",
    });
    monitor.start();
    try {
      await monitor.waitForIdle();
      expect(store.statusOf("evt-rewritten")).toBe("failed");
      expect(delivered).toEqual([]);
    } finally {
      await monitor.stop();
    }
  });
});

describe("queue recovery after a crash before adoption (issue #262)", () => {
  it("recovers a claimed event exactly once and ignores the replay", async () => {
    const store = createTestIngressQueue();
    const codec = createCliqIngressPayloadCodec();
    const event = fakeParsed({ messageId: "evt-crash", text: "recover me" });
    const body = codec.serialize(rawEvent(event));
    store.seedClaimed({
      id: "evt-crash",
      payload: { version: 1, rawEvent: body },
      laneKey: "cliq:dm:chat-1:user-1",
      ownerId: "123:999:dead-process",
      claimedAt: Date.now() - 60_000,
    });

    const delivered: string[] = [];
    const monitor = createChannelIngressMonitor({
      queue: store.queue,
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async (raw: CliqIngressRawEvent) => {
        delivered.push(raw.parsed.messageId);
        return { kind: "completed" as const };
      },
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    monitor.start();
    try {
      await monitor.waitForIdle();
      expect(delivered).toEqual(["evt-crash"]);
      expect(store.statusOf("evt-crash")).toBe("completed");

      const replay = await monitor.admit(rawEvent(event));
      expect(replay.kind).toBe("durable");
      if (replay.kind === "durable") expect(replay.queueResult.duplicate).toBe(true);
      await monitor.waitForIdle();
      expect(delivered).toEqual(["evt-crash"]);
    } finally {
      await monitor.stop();
    }
  });

  it("proves the queue append completes before the route writes HTTP 200", async () => {
    const store = createTestIngressQueue();
    const codec = createCliqIngressPayloadCodec();
    const order: string[] = [];
    const monitor = createChannelIngressMonitor({
      queue: {
        ...store.queue,
        enqueue: async (...args: Parameters<typeof store.queue.enqueue>) => {
          order.push("append");
          return store.queue.enqueue(...args);
        },
      },
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async () => ({ kind: "completed" as const }),
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    const registry = new CliqIngressMonitorRegistry({
      isAvailable: () => true,
      openQueue: () => store.queue,
    });
    registry.setForAccount("default", monitor as unknown as CliqIngressMonitor);
    setCliqIngressGlobalsForTest({ registry });
    const { webhook } = registerCliqPluginForTest({
      config: createCliqTestConfig({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        botName: "openclaw-bot",
        webhookSecret: "s3cr3t",
      }),
      runtime: createTestRuntimeChannel(async () => {}),
    });
    setCliqIngressGlobalsForTest({ registry });
    monitor.start();
    try {
      const res = createMockServerResponse();
      const originalEnd = res.end.bind(res);
      res.end = (chunk) => {
        order.push("ack");
        originalEnd(chunk);
      };
      await webhook.handler(
        createMockIncomingRequest("POST", createMentionDelugePayload(), {
          "x-cliq-webhook-secret": "s3cr3t",
        }),
        res as unknown as never,
      );
      expect(res.statusCode).toBe(200);
      expect(order[0]).toBe("append");
      expect(order.indexOf("append")).toBeLessThan(order.indexOf("ack"));
      expect(store.rows.size).toBe(1);
    } finally {
      await monitor.stop();
      setCliqIngressGlobalsForTest(null);
    }
  });
});

describe("handler fallback when the drain cannot deliver (issue #262)", () => {
  it("releases a delivery failure for retry and still delivers the next event", async () => {
    const store = createTestIngressQueue();
    const codec = createCliqIngressPayloadCodec();
    const delivered: string[] = [];
    const monitor = createChannelIngressMonitor({
      queue: store.queue,
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async (raw: CliqIngressRawEvent) => {
        if (raw.parsed.messageId === "evt-down") {
          return { kind: "failed-retryable" as const, error: new Error("handler unavailable") };
        }
        delivered.push(raw.parsed.messageId);
        return { kind: "completed" as const };
      },
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    monitor.start();
    try {
      await monitor.admit(rawEvent(fakeParsed({ messageId: "evt-down" })));
      await monitor.waitForIdle();
      expect(store.statusOf("evt-down")).toBe("pending");
      expect(delivered).toEqual([]);

      await monitor.admit(
        rawEvent(
          fakeParsed({ messageId: "evt-next", text: "next", chatId: "chat-2", senderId: "user-2" }),
        ),
      );
      await monitor.waitForIdle();
      expect(delivered).toEqual(["evt-next"]);
    } finally {
      await monitor.stop();
    }
  });

  it("dead-letters a retryable event once Core's retry budget is exhausted (issue #261)", async () => {
    const store = createTestIngressQueue();
    const codec = createCliqIngressPayloadCodec();
    const event = fakeParsed({ messageId: "evt-exhausted" });
    const body = codec.serialize(rawEvent(event));
    store.seedPending({
      id: "evt-exhausted",
      payload: { version: 1, rawEvent: body },
      laneKey: "cliq:dm:chat-1:user-1",
      receivedAt: Date.now() - 25 * 60 * 60 * 1000,
      attempts: 7,
      lastError: "handler unavailable",
    });
    const monitor = createChannelIngressMonitor({
      queue: store.queue,
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async () => ({
        kind: "failed-retryable" as const,
        error: new Error("handler unavailable"),
      }),
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    monitor.start();
    try {
      await monitor.waitForIdle();
      expect(store.statusOf("evt-exhausted")).toBe("failed");
      expect(store.failedReasonOf("evt-exhausted")).toBe("retry-limit-exceeded");
    } finally {
      await monitor.stop();
    }
  });
});

describe("pending-input idempotency conflict dead-letters on the first attempt (issue #350)", () => {
  const CONFLICT = "Pending input idempotency key conflicts with the accepted input";

  function conflictMonitor(
    store: ReturnType<typeof createTestIngressQueue>,
    fail: () => { kind: "failed-retryable"; error: Error },
  ) {
    const codec = createCliqIngressPayloadCodec();
    const delivered: string[] = [];
    const attempts: string[] = [];
    const monitor = createChannelIngressMonitor({
      queue: store.queue,
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async (raw: CliqIngressRawEvent) => {
        attempts.push(raw.parsed.messageId);
        if (raw.parsed.messageId === "evt-replayed-attachment") return fail();
        delivered.push(raw.parsed.messageId);
        return { kind: "completed" as const };
      },
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    return { monitor, delivered, attempts };
  }

  it("dead-letters a returned conflict at attempt 1 and frees the lane", async () => {
    const store = createTestIngressQueue();
    const { monitor, delivered, attempts } = conflictMonitor(store, () => ({
      kind: "failed-retryable" as const,
      error: new Error(CONFLICT),
    }));
    monitor.start();
    try {
      await monitor.admit(
        rawEvent(fakeParsed({ messageId: "evt-replayed-attachment", attachments: [{ fileName: "voice.ogg" }] as never })),
      );
      await monitor.waitForIdle();
      expect(attempts).toEqual(["evt-replayed-attachment"]);
      expect(store.statusOf("evt-replayed-attachment")).toBe("failed");
      expect(store.failedReasonOf("evt-replayed-attachment")).toBe("input-idempotency-conflict");

      // The lane is free: an unrelated later event on the SAME lane still delivers.
      await monitor.admit(rawEvent(fakeParsed({ messageId: "evt-after-conflict", text: "still works" })));
      await monitor.waitForIdle();
      expect(delivered).toEqual(["evt-after-conflict"]);
      expect(store.statusOf("evt-after-conflict")).toBe("completed");
    } finally {
      await monitor.stop();
    }
  });

  it("dead-letters a thrown conflict wrapped by a cause chain", async () => {
    const store = createTestIngressQueue();
    const wrapped = new Error("dispatch failed", { cause: new Error(CONFLICT) });
    const { monitor, attempts } = conflictMonitor(store, () => {
      throw wrapped;
    });
    monitor.start();
    try {
      await monitor.admit(rawEvent(fakeParsed({ messageId: "evt-replayed-attachment" })));
      await monitor.waitForIdle();
      expect(attempts).toEqual(["evt-replayed-attachment"]);
      expect(store.statusOf("evt-replayed-attachment")).toBe("failed");
      expect(store.failedReasonOf("evt-replayed-attachment")).toBe("input-idempotency-conflict");
    } finally {
      await monitor.stop();
    }
  });

  it("keeps a redelivery of the dead-lettered event out of the agent (no duplicate reply)", async () => {
    const store = createTestIngressQueue();
    const event = fakeParsed({ messageId: "evt-replayed-attachment" });
    const { monitor, attempts } = conflictMonitor(store, () => ({
      kind: "failed-retryable" as const,
      error: new Error(CONFLICT),
    }));
    monitor.start();
    try {
      await monitor.admit(rawEvent(event));
      await monitor.waitForIdle();
      expect(store.statusOf(event.messageId)).toBe("failed");
      const replay = await monitor.admit(rawEvent(event));
      expect(replay.kind).toBe("durable");
      if (replay.kind === "durable") {
        expect(replay.queueResult.duplicate).toBe(true);
        expect(replay.queueResult.kind).toBe("failed");
      }
      await monitor.waitForIdle();
      expect(attempts).toEqual([event.messageId]);
    } finally {
      await monitor.stop();
    }
  });

  it("dead-letters through the production registry deliver seam (startAccount)", async () => {
    const store = createTestIngressQueue();
    const registry = new CliqIngressMonitorRegistry({
      isAvailable: () => true,
      openQueue: () => store.queue,
    });
    const dispatches: string[] = [];
    await registry.startAccount("default", {
      deliver: async (raw) => {
        dispatches.push(raw.parsed.messageId);
        return { kind: "failed", error: new Error(CONFLICT) };
      },
    });
    try {
      const event = fakeParsed({ messageId: "evt-replayed-attachment" });
      const admitted = await registry.admitEvent("default", event);
      expect(admitted.kind).toBe("admitted");
      await vi.waitFor(() => expect(store.statusOf(event.messageId)).toBe("failed"));
      expect(store.failedReasonOf(event.messageId)).toBe("input-idempotency-conflict");
      expect(dispatches).toEqual([event.messageId]);

      // A later redelivery is acked as a duplicate and never reaches dispatch again.
      const replay = await registry.admitEvent("default", event);
      expect(replay).toEqual({ kind: "duplicate", queueKind: "failed" });
      expect(dispatches).toEqual([event.messageId]);
    } finally {
      await registry.stopAccount("default");
    }
  });

  it("still retries transient pending-input custody errors and unknown failures", () => {
    const transient = [
      "Pending input ownership ended; submit a new turn to continue",
      "Pending input is already admitted; wait for its current turn",
      "reply session initialization conflicted",
      "handler unavailable",
      // A longer message that only mentions the phrase is not this error and
      // must stay retryable rather than dropping the event.
      `dispatch failed: ${CONFLICT} (see logs)`,
    ];
    for (const message of transient) {
      expect(resolveCliqIngressNonRetryableFailure(new Error(message))).toBeNull();
      expect(
        resolveCliqIngressNonRetryableFailure(new Error("wrapped", { cause: new Error(message) })),
      ).toBeNull();
    }
    expect(resolveCliqIngressNonRetryableFailure(new Error(CONFLICT))).toEqual({
      reason: "input-idempotency-conflict",
      message: CONFLICT,
    });
    expect(
      resolveCliqIngressNonRetryableFailure(new TypeError(`  ${CONFLICT}  `)),
    ).toMatchObject({ reason: "input-idempotency-conflict" });
  });

  it("keeps retrying a transient pending-input error at the queue level", async () => {
    const store = createTestIngressQueue();
    const codec = createCliqIngressPayloadCodec();
    const monitor = createChannelIngressMonitor({
      queue: store.queue,
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async () => ({
        kind: "failed-retryable" as const,
        error: new Error("Pending input is already admitted; wait for its current turn"),
      }),
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    monitor.start();
    try {
      await monitor.admit(rawEvent(fakeParsed({ messageId: "evt-custody" })));
      await monitor.waitForIdle();
      expect(store.statusOf("evt-custody")).toBe("pending");
      expect(store.rows.get("evt-custody")?.attempts).toBe(1);
    } finally {
      await monitor.stop();
    }
  });
});

describe("turn adoption completes the claim (issue #261)", () => {
  it("keeps the claim open until the threaded lifecycle adopts the turn", async () => {
    const store = createTestIngressQueue();
    const codec = createCliqIngressPayloadCodec();
    const event = fakeParsed({ messageId: "evt-adopt" });
    const body = codec.serialize(rawEvent(event));
    store.seedPending({
      id: "evt-adopt",
      payload: { version: 1, rawEvent: body },
      laneKey: "cliq:dm:chat-1:user-1",
    });
    let adopt: (() => Promise<void>) | null = null;
    const monitor = createChannelIngressMonitor({
      queue: store.queue,
      inspect: (raw: CliqIngressRawEvent) => resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async (_raw, lifecycle) => {
        adopt = async () => { await lifecycle.onAdopted(); };
        lifecycle.onDeferred();
        return { kind: "deferred" as const };
      },
      pollIntervalMs: 20,
      retention: "standard" as const,
      drain: { resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure },
      admissionMode: "while-running" as const,
    });
    monitor.start();
    try {
      await vi.waitFor(() => expect(adopt).not.toBeNull());
      await monitor.waitForIdle();
      expect(store.statusOf("evt-adopt")).toBe("claimed");
      await adopt!();
      await monitor.waitForIdle();
      expect(store.statusOf("evt-adopt")).toBe("completed");
    } finally {
      await monitor.stop();
    }
  });
});

describe("account lifecycle recovery (issue #351)", () => {
  function surface(store: ReturnType<typeof createTestIngressQueue>) {
    return {
      isAvailable: () => true,
      openQueue: () => store.queue,
    };
  }

  function controllableMonitor(options?: { stop?: () => Promise<void> }): CliqIngressMonitor {
    const state = { running: false, stopped: false };
    return {
      admit: async () => ({
        kind: "durable",
        queueResult: {
          kind: "accepted",
          duplicate: false,
          record: { id: "m-controlled" },
        },
      }),
      start: () => {
        state.running = true;
      },
      stop: async () => {
        if (options?.stop) return options.stop();
        state.running = false;
        state.stopped = true;
      },
      waitForIdle: async () => {},
      isRunning: () => state.running,
      isStopped: () => state.stopped,
    };
  }

  const registries: CliqIngressMonitorRegistry[] = [];

  afterEach(() => {
    for (const registry of registries.splice(0)) registry.resetForTest();
  });

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  function createRegistry(onOpen: () => void = () => {}) {
    const store = createTestIngressQueue();
    const registry = new CliqIngressMonitorRegistry({
      isAvailable: () => true,
      openQueue: () => {
        onOpen();
        return store.queue;
      },
    });
    registry.setStopWaitMs(30);
    registry.setStopRetryScheduleForTest(5, 20);
    registries.push(registry);
    return registry;
  }

  function scriptedMonitor(
    behavior: (call: number, markStopped: () => void) => Promise<void>,
  ) {
    const state = {
      running: true,
      stopped: false,
      stopCalls: 0,
      idle: (): Promise<void> => Promise.resolve(),
    };
    const markStopped = () => {
      state.running = false;
      state.stopped = true;
    };
    const monitor: CliqIngressMonitor = {
      admit: async () => ({
        kind: "durable",
        queueResult: {
          kind: "accepted",
          duplicate: false,
          record: { id: "m-scripted" },
        },
      }),
      start: () => {},
      stop: async () => {
        state.stopCalls += 1;
        await behavior(state.stopCalls, markStopped);
      },
      waitForIdle: () => state.idle(),
      isRunning: () => state.running,
      isStopped: () => state.stopped,
    };
    return { monitor, state };
  }

  it("keeps a rejected stop quarantined, retries it, and replaces it only once stopped", async () => {
    const runningAtOpen: boolean[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const old = scriptedMonitor(async (call, markStopped) => {
      if (call === 1) {
        await gate;
        throw new Error("stop rejected");
      }
      markStopped();
    });
    const registry = createRegistry(() => runningAtOpen.push(old.state.running));
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("blocked");
    expect(runningAtOpen).toEqual([]);
    expect(registry.isReady("default")).toBe(false);
    await expect(
      registry.admitEvent("default", fakeParsed(), { waitReadyMs: 50 }),
    ).resolves.toEqual({ kind: "not_ready" });
    release();
    await vi.waitFor(() => expect(registry.isReady("default")).toBe(true));
    expect(runningAtOpen).toEqual([false]);
    expect(old.state.stopCalls).toBe(2);
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
  });

  it("fails closed while stop keeps rejecting and opens no second monitor", async () => {
    let opens = 0;
    const old = scriptedMonitor(async (call, markStopped) => {
      if (call <= 6) throw new Error(`stop rejected ${call}`);
      markStopped();
    });
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("blocked");
    await vi.waitFor(() => expect(old.state.stopCalls).toBeGreaterThanOrEqual(4));
    expect(opens).toBe(0);
    expect(registry.isReady("default")).toBe(false);
    expect(registry.hasRegisteredMonitor("default")).toBe(true);
    await expect(
      registry.admitEvent("default", fakeParsed(), { waitReadyMs: 50 }),
    ).resolves.toEqual({ kind: "not_ready" });
    await vi.waitFor(() => expect(registry.isReady("default")).toBe(true), {
      timeout: 2000,
    });
    expect(old.state.stopCalls).toBe(7);
    expect(opens).toBe(1);
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
  });

  it("calls stop once while it is unresolved and starts nothing until it settles", async () => {
    let opens = 0;
    let finish: () => void = () => {};
    const old = scriptedMonitor(async (_call, markStopped) => {
      await new Promise<void>((resolve) => {
        finish = () => {
          markStopped();
          resolve();
        };
      });
    });
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("blocked");
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("blocked");
    await sleep(120);
    expect(old.state.stopCalls).toBe(1);
    expect(registry.stopAttemptsForTest("default")).toBe(1);
    expect(opens).toBe(0);
    expect(registry.isReady("default")).toBe(false);
    finish();
    await vi.waitFor(() => expect(registry.isReady("default")).toBe(true));
    expect(old.state.stopCalls).toBe(1);
    expect(opens).toBe(1);
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
  });

  it("does not accept a stopped flag as proof while deliveries are still in flight", async () => {
    let opens = 0;
    let releaseIdle: () => void = () => {};
    const idleGate = new Promise<void>((resolve) => {
      releaseIdle = resolve;
    });
    const old = scriptedMonitor(async (_call, markStopped) => {
      markStopped();
      throw new Error("stop rejected after the stopped flag was set");
    });
    old.state.idle = () => idleGate;
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("blocked");
    await sleep(100);
    expect(opens).toBe(0);
    expect(registry.isReady("default")).toBe(false);
    releaseIdle();
    await vi.waitFor(() => expect(registry.isReady("default")).toBe(true));
    expect(opens).toBe(1);
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
  });

  it("replaces a monitor whose stop rejected but which is demonstrably stopped and idle", async () => {
    let opens = 0;
    const old = scriptedMonitor(async (_call, markStopped) => {
      markStopped();
      throw new Error("already stopped");
    });
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("started");
    expect(opens).toBe(1);
    expect(old.state.stopCalls).toBe(1);
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
  });

  it("shutdown cancels a blocked start so the replacement never opens", async () => {
    let opens = 0;
    let allow = false;
    const old = scriptedMonitor(async (_call, markStopped) => {
      if (!allow) throw new Error("stop rejected");
      markStopped();
    });
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("blocked");
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
    expect(registry.getAccountAbortSignal("default")?.aborted).toBe(true);
    allow = true;
    await vi.waitFor(() => expect(registry.hasRegisteredMonitor("default")).toBe(false));
    await sleep(60);
    expect(opens).toBe(0);
    expect(registry.isReady("default")).toBe(false);
    await expect(
      registry.admitEvent("default", fakeParsed(), { waitReadyMs: 50 }),
    ).resolves.toEqual({ kind: "not_ready" });
  });

  it("lets only the newest blocked generation start and ignores a stale stop", async () => {
    let opens = 0;
    let allow = false;
    const old = scriptedMonitor(async (_call, markStopped) => {
      if (!allow) throw new Error("stop rejected");
      markStopped();
    });
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setForAccount("default", old.monitor);
    const second = new AbortController();
    const third = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    await expect(
      registry.startAccount("default", { abortSignal: second.signal }),
    ).resolves.toBe("blocked");
    await expect(
      registry.startAccount("default", {
        abortSignal: third.signal,
        deliver: async (_raw, _lifecycle, signal) => {
          signals.push(signal);
          return { kind: "completed" };
        },
      }),
    ).resolves.toBe("blocked");
    await registry.stopAccount("default", { abortSignal: second.signal });
    expect(registry.getAccountAbortSignal("default")?.aborted).toBe(false);
    allow = true;
    await vi.waitFor(() => expect(registry.isReady("default")).toBe(true));
    await sleep(60);
    expect(opens).toBe(1);
    await registry.admitEvent("default", fakeParsed({ messageId: "newest-1" }));
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]).toBe(registry.getAccountAbortSignal("default"));
    expect(signals[0]?.aborted).toBe(false);
    third.abort();
    await registry.stopAccount("default", { abortSignal: third.signal });
  });

  it("joins concurrent starts that share a lifecycle signal", async () => {
    let opens = 0;
    const registry = createRegistry(() => {
      opens += 1;
    });
    const lifecycle = new AbortController();
    const results = await Promise.all([
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ]);
    expect(results).toEqual(["started", "started", "started"]);
    expect(opens).toBe(1);
    const signal = registry.getAccountAbortSignal("default");
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("already-running");
    expect(opens).toBe(1);
    expect(registry.getAccountAbortSignal("default")).toBe(signal);
    expect(signal?.aborted).toBe(false);
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
  });

  it("cancels the stop retry loop when the registry entry is discarded", async () => {
    const old = scriptedMonitor(async () => {
      throw new Error("stop rejected");
    });
    const registry = createRegistry();
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("blocked");
    await vi.waitFor(() => expect(old.state.stopCalls).toBeGreaterThanOrEqual(2));
    registry.setForAccount("default", null);
    await sleep(30);
    const settled = old.state.stopCalls;
    await sleep(100);
    expect(old.state.stopCalls).toBe(settled);
  });

  it("refuses admission while a stop is in progress and keeps the readiness wait", async () => {
    const registry = new CliqIngressMonitorRegistry({
      isAvailable: () => true,
      openQueue: () => ({}) as never,
    });
    registry.setStopWaitMs(20);
    let releaseStop: () => void = () => {};
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const installed = controllableMonitor({ stop: () => stopGate });
    installed.start();
    registry.setForAccount("default", installed);
    expect(registry.isReady("default")).toBe(true);
    const stopping = registry.stopAccount("default");
    const startedAt = Date.now();
    await expect(
      registry.admitEvent("default", fakeParsed(), { waitReadyMs: 5000 }),
    ).resolves.toEqual({ kind: "not_ready" });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(registry.getAccountAbortSignal("default")?.aborted).toBe(true);
    releaseStop();
    await stopping;
    expect(registry.isReady("default")).toBe(false);

    const waiting = new CliqIngressMonitorRegistry({
      isAvailable: () => true,
      openQueue: () => ({}) as never,
    });
    const later = controllableMonitor();
    later.start();
    setTimeout(() => waiting.setForAccount("default", later), 120);
    await expect(
      waiting.admitEvent("default", fakeParsed(), { waitReadyMs: 2000 }),
    ).resolves.toMatchObject({ kind: "admitted" });
  });

  it("serializes overlapping start and stop so only the newest generation serves", async () => {
    const store = createTestIngressQueue();
    const registry = new CliqIngressMonitorRegistry(surface(store));
    const first = new AbortController();
    const second = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const started = registry.startAccount("default", {
      abortSignal: first.signal,
      deliver: async (_raw, _lifecycle, signal) => {
        signals.push(signal);
        return { kind: "completed" };
      },
    });
    const stopped = registry.stopAccount("default", { abortSignal: first.signal });
    const restarted = registry.startAccount("default", {
      abortSignal: second.signal,
      deliver: async (_raw, _lifecycle, signal) => {
        signals.push(signal);
        return { kind: "completed" };
      },
    });
    await Promise.all([started, stopped, restarted]);
    expect(registry.isReady("default")).toBe(true);
    expect(registry.getAccountAbortSignal("default")?.aborted).toBe(false);
    first.abort();
    expect(registry.isReady("default")).toBe(true);
    await registry.admitEvent("default", fakeParsed({ messageId: "overlap-1" }));
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]?.aborted).toBe(false);
    expect(signals[0]).toBe(registry.getAccountAbortSignal("default"));
    second.abort();
    await registry.stopAccount("default", { abortSignal: second.signal });
  });

  it("does not start a monitor for an already aborted account", async () => {
    const store = createTestIngressQueue();
    const registry = new CliqIngressMonitorRegistry(surface(store));
    const controller = new AbortController();
    controller.abort();
    expect(await registry.startAccount("default", { abortSignal: controller.signal })).toBe(
      "superseded",
    );
    expect(registry.isReady("default")).toBe(false);
    expect(await registry.admitEvent("default", fakeParsed(), { waitReadyMs: 0 })).toEqual({
      kind: "not_ready",
    });
  });

  it("ignores a stale lifecycle stop after the account has restarted", async () => {
    const store = createTestIngressQueue();
    const registry = new CliqIngressMonitorRegistry(surface(store));
    const stale = new AbortController();
    const live = new AbortController();
    await registry.startAccount("default", { abortSignal: stale.signal });
    await registry.stopAccount("default", { abortSignal: stale.signal });
    await registry.startAccount("default", { abortSignal: live.signal });
    expect(registry.isReady("default")).toBe(true);
    const liveSignal = registry.getAccountAbortSignal("default");
    await registry.stopAccount("default", { abortSignal: stale.signal });
    expect(registry.isReady("default")).toBe(true);
    expect(registry.getAccountAbortSignal("default")).toBe(liveSignal);
    stale.abort();
    expect(registry.isReady("default")).toBe(true);
    live.abort();
    expect(await registry.admitEvent("default", fakeParsed(), { waitReadyMs: 0 })).toEqual({
      kind: "not_ready",
    });
    await registry.stopAccount("default", { abortSignal: live.signal });
  });

  it("keeps an unavailable install on the pre-queue path", async () => {
    const registry = new CliqIngressMonitorRegistry(null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await registry.startAccount("default", {})).toBe("unavailable");
    expect(await registry.admitEvent("default", fakeParsed(), { waitReadyMs: 1000 })).toEqual({
      kind: "unavailable",
    });
    warn.mockRestore();
  });

  it("follows a blocked start through the restart and resolves superseded on abort", async () => {
    let opens = 0;
    let allow = false;
    const old = scriptedMonitor(async (_call, markStopped) => {
      if (!allow) throw new Error("stop rejected");
      markStopped();
    });
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    expect(await registry.startAccount("default", { abortSignal: lifecycle.signal })).toBe(
      "blocked",
    );
    expect(registry.canReportReady("default", lifecycle.signal)).toBe(false);
    const waiting = registry.awaitStart("default", lifecycle.signal);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    await sleep(80);
    expect(settled).toBe(false);
    expect(opens).toBe(0);
    allow = true;
    await expect(waiting).resolves.toBe("started");
    expect(opens).toBe(1);
    expect(registry.isReady("default")).toBe(true);
    expect(registry.canReportReady("default", lifecycle.signal)).toBe(true);
    lifecycle.abort();
    await expect(registry.awaitStart("default", lifecycle.signal)).resolves.toBe("superseded");
    expect(registry.canReportReady("default", lifecycle.signal)).toBe(false);
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
  });

  it("aborts a blocked start without waiting out the stop deadline", async () => {
    let opens = 0;
    const old = scriptedMonitor(() => new Promise<void>(() => {}));
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setStopWaitMs(3000);
    registry.setForAccount("default", old.monitor);
    const lifecycle = new AbortController();
    const started = registry.startAccount("default", { abortSignal: lifecycle.signal });
    await sleep(20);
    const startedAt = Date.now();
    lifecycle.abort();
    await expect(started).resolves.toBe("superseded");
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(opens).toBe(0);
    expect(registry.isReady("default")).toBe(false);
    registry.setStopWaitMs(30);
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
    expect(opens).toBe(0);
  });

  it("never lets a memoized rejected stop be mistaken for progress", async () => {
    let opens = 0;
    const state = { running: true, stopped: false, stopCalls: 0, idle: false };
    const rejected = Promise.reject(new Error("stop rejected"));
    rejected.catch(() => {});
    const memoized: CliqIngressMonitor = {
      admit: async () => ({ kind: "ignored" }),
      start: () => {},
      stop: () => {
        state.stopCalls += 1;
        state.running = false;
        state.stopped = true;
        return rejected;
      },
      waitForIdle: () => (state.idle ? Promise.resolve() : new Promise<void>(() => {})),
      isRunning: () => state.running,
      isStopped: () => state.stopped,
    };
    const registry = createRegistry(() => {
      opens += 1;
    });
    registry.setForAccount("default", memoized);
    const lifecycle = new AbortController();
    await expect(
      registry.startAccount("default", { abortSignal: lifecycle.signal }),
    ).resolves.toBe("blocked");
    await sleep(120);
    expect(state.stopCalls).toBeGreaterThanOrEqual(1);
    expect(opens).toBe(0);
    expect(registry.hasRegisteredMonitor("default")).toBe(true);
    expect(registry.isReady("default")).toBe(false);
    state.idle = true;
    await vi.waitFor(() => expect(registry.isReady("default")).toBe(true), { timeout: 2000 });
    expect(opens).toBe(1);
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });
  });

  it("does not report a rejected stop as complete", async () => {
    let stops = 0;
    const old = scriptedMonitor(async () => {
      stops += 1;
      throw new Error("stop rejected");
    });
    const registry = createRegistry();
    registry.setForAccount("default", old.monitor);
    const stopping = registry.stopAccount("default");
    await vi.waitFor(() => expect(stops).toBeGreaterThanOrEqual(1));
    expect(registry.hasRegisteredMonitor("default")).toBe(true);
    expect(registry.canReportReady("default", undefined)).toBe(false);
    const startedAt = Date.now();
    await expect(
      registry.admitEvent("default", fakeParsed(), { waitReadyMs: 5000 }),
    ).resolves.toEqual({ kind: "not_ready" });
    expect(Date.now() - startedAt).toBeLessThan(500);
    registry.setForAccount("default", null);
    await stopping;
    expect(registry.hasRegisteredMonitor("default")).toBe(false);
  });

  it("classifies direct and wrapped consumer-is-closed errors", () => {
    expect(isCliqConsumerClosedError(new Error("Plugin cliq consumer is closed"))).toBe(true);
    expect(
      isCliqConsumerClosedError(
        new Error("dispatch failed", { cause: new Error("Plugin cliq consumer is closed") }),
      ),
    ).toBe(true);
    expect(isCliqConsumerClosedError("Plugin cliq consumer is closed")).toBe(true);
    expect(isCliqConsumerClosedError(new Error("ECONNRESET"))).toBe(false);
    expect(isCliqConsumerClosedError(null)).toBe(false);
  });

  it("backs off exponentially on consumer-is-closed failures and aborts a wedged generation", async () => {
    const store = createTestIngressQueue();
    const registry = new CliqIngressMonitorRegistry(surface(store));
    registries.push(registry);
    registry.setConsumerClosedBackoffForTest(20, 200, 3);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const lifecycle = new AbortController();
    const timestamps: number[] = [];
    await registry.startAccount("default", {
      abortSignal: lifecycle.signal,
      deliver: async () => {
        timestamps.push(Date.now());
        return { kind: "failed", error: new Error("Plugin cliq consumer is closed") };
      },
    });
    const accountSignal = registry.getAccountAbortSignal("default");
    expect(accountSignal?.aborted).toBe(false);
    // Admit three distinct lanes so retries run immediately back-to-back without
    // waiting on per-lane queue retry delay, proving the registry's own backoff
    // and circuit breaker.
    await registry.admitEvent("default", fakeParsed({ messageId: "cc-1", chatId: "c1" }));
    await registry.admitEvent("default", fakeParsed({ messageId: "cc-2", chatId: "c2" }));
    await registry.admitEvent("default", fakeParsed({ messageId: "cc-3", chatId: "c3" }));
    await vi.waitFor(() => expect(accountSignal?.aborted).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(registry.hasRegisteredMonitor("default")).toBe(false), {
      timeout: 3000,
    });
    expect(registry.closedConsumerFailuresForTest("default")).toBe(3);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("consumer is closed persisted across 3 ingress attempts"),
    );
    // Events stay retryable (not dead-lettered) so a restarted healthy generation can deliver them.
    expect(store.statusOf("cc-1")).not.toBe("failed");
    expect(store.statusOf("cc-2")).not.toBe("failed");
    expect(store.statusOf("cc-3")).not.toBe("failed");
    warn.mockRestore();
  });

  it("resets the consumer-is-closed failure counter after a healthy delivery and interrupts backoff on stop", async () => {
    const store = createTestIngressQueue();
    const registry = new CliqIngressMonitorRegistry(surface(store));
    registries.push(registry);
    registry.setConsumerClosedBackoffForTest(15, 200, 4);
    const lifecycle = new AbortController();
    let calls = 0;
    await registry.startAccount("default", {
      abortSignal: lifecycle.signal,
      deliver: async () => {
        calls += 1;
        if (calls === 1) {
          return { kind: "failed", error: new Error("Plugin cliq consumer is closed") };
        }
        return { kind: "completed" };
      },
    });
    await registry.admitEvent("default", fakeParsed({ messageId: "cc-recover-1", chatId: "c1" }));
    await vi.waitFor(() => expect(calls).toBe(1));
    await registry.admitEvent("default", fakeParsed({ messageId: "cc-recover-2", chatId: "c2" }));
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(registry.closedConsumerFailuresForTest("default")).toBe(0);
    expect(registry.isReady("default")).toBe(true);

    // Now trigger a long backoff and verify account stop aborts it promptly.
    lifecycle.abort();
    await registry.stopAccount("default", { abortSignal: lifecycle.signal });

    const second = new AbortController();
    registry.setConsumerClosedBackoffForTest(5_000, 30_000, 4);
    let entered = false;
    await registry.startAccount("default", {
      abortSignal: second.signal,
      deliver: async () => {
        entered = true;
        throw new Error("Plugin cliq consumer is closed");
      },
    });
    await registry.admitEvent("default", fakeParsed({ messageId: "cc-abort-wait", chatId: "c3" }));
    await vi.waitFor(() => expect(entered).toBe(true));
    const startedStopAt = Date.now();
    second.abort();
    await registry.stopAccount("default", { abortSignal: second.signal });
    expect(Date.now() - startedStopAt).toBeLessThan(1_000);
  });
});

describe("configureCliqIngress wiring (issue #261)", () => {
  it("builds an unavailable surface from a runtime without state", () => {
    const registry = configureCliqIngress({
      runtime: {} as never,
      config: () => ({}) as never,
    });
    expect(registry.hasDurableSurface()).toBe(false);
    setCliqIngressGlobalsForTest(null);
  });
});
