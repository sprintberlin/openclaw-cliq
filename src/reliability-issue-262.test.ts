/**
 * Executable reliability tests for issue #262 (repo-doable scope).
 *
 * Complements — without duplicating — the coverage already present in:
 *   - `scripts/smoke-gateway.sh` stage 11 (unrepairable corrupt Deluge body ->
 *     valid DM, wrong/missing secret -> 401, invalid JSON shape -> 400) and
 *     stage 11b (SIGKILL crash after durable ack -> restart -> exactly-once
 *     recovery + completed tombstone + HTTP replay dedupe),
 *   - `src/load.test.ts` (pre-queue auth/corrupt/empty-webhook unit tests),
 *   - `src/ingress-runtime.test.ts` (corrupt/mismatched queue row dead-letter,
 *     seedClaimed crash recovery, append-before-ack, retry-limit-exceeded),
 *   - `src/mock-cliq-api-reliability.test.ts` (outbound Cliq API 400/503/timeout
 *     matrix, issue #258).
 *
 * Adds only the missing executable proofs through the real `/cliq/webhook`
 * route, durable Core ingress queue, `dispatchCliqInbound`, and generated
 * Deluge handler scripts:
 *   1. Corrupt-event isolation in durable-queue mode: invalid JSON, wrong-secret
 *      401 reusing a later eventId, textless DM & mention payloads now accepted
 *      (#334) through codec + dispatch with the textless prompt hint, and
 *      unrecognized/malformed empty payloads still rejected 400 without
 *      poisoning the lane.
 *   2. Queue recovery after a failing handler: transient thrown dispatch error
 *      and session-init conflict through the real `registerFull` delivery seam
 *      retrying to completion on the same event + same-lane follow-up;
 *      non-retryable failure dead-lettering to unblock the same lane; and
 *      pre-queue (`after_dispatch`) dedupe release on failure so redelivery
 *      recovers.
 *   3. Generated Deluge handler fallback contract (Part C, repo-doable):
 *      parses the actual scripts emitted by `buildCliqHandlerScript` and drives
 *      their branches against the real `/cliq/webhook` route across 200, 204,
 *      400, 401, 500, 503, and transport/timeout exception — paired with an
 *      immediately following healthy message after every failure class.
 *      (Live Zoho Deluge execution on an isolated test bot stays optional.)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCliqHandlerScript, type CliqProvisionedHandlerType } from "./bot-provisioning.js";
import { resetCliqDedupeForTest } from "./dedupe.js";
import { resetCliqHandlerSchemaWarningsForTest } from "./handler-schema.js";
import {
  getCliqIngressMonitorRegistry,
  setCliqIngressGlobalsForTest,
} from "./ingress-runtime.js";
import { setCliqDefaultLogger } from "./logger.js";
import { setCliqClientRegistry } from "./runtime-api.js";
import {
  createCliqTestConfig,
  createDmDelugePayload,
  createMentionDelugePayload,
  createMockIncomingRequest,
  createMockServerResponse,
  createTestRuntimeChannel,
  registerCliqPluginForTest,
  type CliqCapturedRoute,
} from "./test-api.js";
import { createTestIngressQueue, type TestIngressQueue } from "./test-ingress-queue.js";

vi.mock("openclaw/plugin-sdk/channel-activity-runtime", () => import("./test-activity.js"));

const SECRET_262 = "CLIQ_TEST_WEBHOOK_SECRET_262";
const CLIENT_SECRET_262 = "CLIQ_TEST_CLIENT_SECRET_262";

interface CapturedLog {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
}

interface DispatchedTurn {
  messageId: string;
  text: string;
  envelopeBody: string;
  rawBody: string;
  isGroup: boolean;
}

function expectNoSecretOrContentLeaks(logs: CapturedLog[], forbidden: string[]): void {
  for (const entry of logs) {
    expect(entry.msg).not.toContain(SECRET_262);
    expect(entry.msg).not.toContain(CLIENT_SECRET_262);
    for (const token of forbidden) {
      expect(entry.msg).not.toContain(token);
    }
  }
}

function createHarness(opts: {
  durableQueue?: TestIngressQueue;
  ackPolicy?: "after_receive_record" | "after_dispatch";
  configExtra?: Record<string, unknown>;
  onDispatch?: (turn: DispatchedTurn) => Promise<void> | void;
} = {}) {
  const logs: CapturedLog[] = [];
  const dispatched: DispatchedTurn[] = [];
  let lastEnvelopeBody = "";
  let lastRawBody = "";

  const runtime = createTestRuntimeChannel(async (params: unknown) => {
    const p = params as {
      raw: { messageId: string; text: string; isGroup: boolean };
    };
    const turn: DispatchedTurn = {
      messageId: p.raw.messageId,
      text: p.raw.text,
      envelopeBody: lastEnvelopeBody,
      rawBody: lastRawBody,
      isGroup: p.raw.isGroup,
    };
    await opts.onDispatch?.(turn);
    dispatched.push(turn);
    return {
      admission: { kind: "dispatch" },
      dispatched: true,
      dispatchResult: { counts: { final: 1 } },
    };
  });

  const replySurface = (runtime.channel as { reply: Record<string, unknown> }).reply;
  replySurface.formatAgentEnvelope = (input: { body?: string }) => {
    lastEnvelopeBody = String(input?.body ?? "");
    return lastEnvelopeBody;
  };
  replySurface.finalizeInboundContext = (input: { RawBody?: string; Body?: string }) => {
    lastRawBody = String(input?.RawBody ?? "");
    return input;
  };

  if (opts.durableQueue) {
    (runtime as Record<string, unknown>).state = {
      openChannelIngressQueue: () => opts.durableQueue!.queue,
    };
  }

  const { webhook, api } = registerCliqPluginForTest({
    config: createCliqTestConfig({
      clientId: "cliq-client-262",
      clientSecret: CLIENT_SECRET_262,
      botId: "openclaw-bot",
      botName: "openclaw-bot",
      webhookSecret: SECRET_262,
      dmPolicy: "open",
      allowFrom: ["*"],
      ackPolicy: opts.ackPolicy ?? (opts.durableQueue ? "after_receive_record" : "after_dispatch"),
      thinking: { mode: "off" },
      ...opts.configExtra,
    }),
    runtime,
    logger: {
      debug: (msg) => logs.push({ level: "debug", msg }),
      info: (msg) => logs.push({ level: "info", msg }),
      warn: (msg) => logs.push({ level: "warn", msg }),
      error: (msg) => logs.push({ level: "error", msg }),
    },
  });

  async function postRaw(
    body: unknown,
    headers: Record<string, string> = { "x-cliq-webhook-secret": SECRET_262 },
  ) {
    const res = createMockServerResponse();
    await webhook.handler(
      createMockIncomingRequest("POST", body, headers),
      res as unknown as never,
    );
    return res;
  }

  return { webhook, api, logs, dispatched, postRaw };
}

/**
 * Faithful contract evaluator for the generated Deluge `message_handler` and
 * `mention_handler` scripts (`buildCliqHandlerScript`).
 *
 * Parses the actual emitted script to verify and extract:
 *   1. initial `response = Map(); response.put("eventId", eventId);` before `try`,
 *   2. `delivery = invokeUrl [ ... detailed: true ];` on the selected branch,
 *   3. exact `responseCode` bounds (`< lo || > hi`),
 *   4. `response = Map();` reset before `response.put("text", ...)` in both the
 *      non-2xx branch and the `catch (e)` branch (Zoho discards `text` when
 *      `eventId` remains in the same response Map).
 *
 * This executes the generated handler control-flow contract against the real
 * `/cliq/webhook` route in CI; live Zoho Deluge execution remains a separate
 * optional human step.
 */
async function executeGeneratedHandlerFallbackContract(params: {
  handlerType: "message_handler" | "mention_handler";
  branch?: "json" | "multipart";
  eventId: string;
  webhookUrl: string;
  webhookSecret: string;
  send: () => Promise<{ responseCode: number }>;
}): Promise<Record<string, string>> {
  const script = buildCliqHandlerScript({
    handlerType: params.handlerType,
    webhookUrl: params.webhookUrl,
    webhookSecret: params.webhookSecret,
  });

  // 1. Must initialize response with eventId BEFORE entering try.
  expect(script).toMatch(/response = Map\(\);\s*response\.put\("eventId", eventId\);\s*try\s*\{/);

  // 2. Select the branch block inside try { ... } catch (e) { ... }.
  const tryMatch = /try\s*\{([\s\S]*?)\n\}\s*catch \(e\)\s*\{([\s\S]*?)\n\}\s*return response;/.exec(script);
  expect(tryMatch).not.toBeNull();
  const tryBody = tryMatch![1]!;
  const catchBody = tryMatch![2]!;

  const invokeBlocks = [...tryBody.matchAll(/delivery = invokeUrl\s*\[([\s\S]*?)\];\s*if \(delivery\.get\("responseCode"\) < (\d+) \|\| delivery\.get\("responseCode"\) > (\d+)\)\s*\{([\s\S]*?)\}/g)];
  const expectedBranches = params.handlerType === "message_handler" ? 2 : 1;
  expect(invokeBlocks).toHaveLength(expectedBranches);

  const selectedBlock =
    params.handlerType === "message_handler" && params.branch === "multipart"
      ? invokeBlocks[1]!
      : invokeBlocks[0]!;

  const invokeSpec = selectedBlock[1]!;
  const minOk = Number(selectedBlock[2]!);
  const maxOk = Number(selectedBlock[3]!);
  const statusFailureBody = selectedBlock[4]!;

  expect(invokeSpec).toContain("detailed: true");
  if (params.branch === "multipart") {
    expect(invokeSpec).toContain("files  : requestFiles");
  } else {
    expect(invokeSpec).toContain("body   : payload");
  }

  const evalFailureBlock = (block: string): Record<string, string> => {
    // Must replace the map (clearing eventId) so Zoho renders text.
    expect(block).toMatch(/response = Map\(\);\s*response\.put\("text", "([^"]+)" \+ eventId \+ "([^"]+)"\);/);
    const m = /response\.put\("text", "([^"]+)" \+ eventId \+ "([^"]+)"\);/.exec(block)!;
    return { text: `${m[1]}${params.eventId}${m[2]}` };
  };

  let response: Record<string, string> = { eventId: params.eventId };
  try {
    const delivery = await params.send();
    if (delivery.responseCode < minOk || delivery.responseCode > maxOk) {
      response = evalFailureBlock(statusFailureBody);
    }
  } catch {
    response = evalFailureBlock(catchBody);
  }
  return response;
}

describe("issue #262 — repo-doable reliability proofs", () => {
  beforeEach(() => {
    resetCliqDedupeForTest();
    resetCliqHandlerSchemaWarningsForTest();
    setCliqClientRegistry(null);
    setCliqDefaultLogger(null);
    setCliqIngressGlobalsForTest(null);
  });

  afterEach(async () => {
    try {
      await getCliqIngressMonitorRegistry().stopAccount("default");
    } catch {
      // No active monitor for pre-queue tests.
    }
    setCliqIngressGlobalsForTest(null);
    setCliqClientRegistry(null);
    setCliqDefaultLogger(null);
  });

  // -------------------------------------------------------------------------
  // 1. Corrupt-event isolation (invalid JSON, textless payload now accepted,
  //    wrong secret 401) in durable Core ingress mode
  // -------------------------------------------------------------------------

  describe("1. corrupt-event isolation through durable queue & dispatch", () => {
    it("isolates invalid JSON and wrong-secret 401, accepts textless DM and mention payloads (#334), and delivers subsequent valid turns cleanly", async () => {
      const store = createTestIngressQueue();
      const { postRaw, logs, dispatched } = createHarness({ durableQueue: store });

      expect(await getCliqIngressMonitorRegistry().startAccount("default", {})).toBe("started");

      // (a) Truncated / invalid JSON -> 400, redacted skip log, zero queue rows.
      const badJsonRes = await postRaw('{"handler":"message","message":"SENSITIVE_INVALID_JSON');
      expect(badJsonRes.statusCode).toBe(400);
      expect(store.rows.size).toBe(0);
      expect(dispatched).toHaveLength(0);
      const emptyBodySkips = logs.filter((l) => l.msg.startsWith("[cliq] inbound skipped: empty_body"));
      expect(emptyBodySkips).toHaveLength(1);

      // (b) Wrong secret (401) carrying the SAME eventId that a legitimate
      //     request will send next -> 401 + Connection: close, never touches
      //     the queue or dedupe state for that eventId.
      const forgedPayload = createDmDelugePayload({
        handler: "message",
        handlerSchema: "v6",
        eventId: "shared-id-after-401",
        message: "FORGED_BODY_262",
        user: { id: "user-iso", name: "Iso User" },
        chat: { id: "CT_iso_dm", type: "single" },
      });
      const wrongSecretRes = await postRaw(forgedPayload, {
        "x-cliq-webhook-secret": "WRONG_SECRET_262",
      });
      expect(wrongSecretRes.statusCode).toBe(401);
      expect(wrongSecretRes.headers["Connection"]).toBe("close");
      expect(store.rows.size).toBe(0);
      expect(dispatched).toHaveLength(0);

      // (c) Identifiable textless DM payload (#334) -> NOW ACCEPTED (200),
      //     durably enqueued, round-tripped through the payload codec, and
      //     dispatched with the explicit textless fallback hint.
      const textlessDmRes = await postRaw({
        handler: "message",
        handlerSchema: "v6",
        message: "",
        eventId: "textless-dm-262",
        user: { id: "user-iso", name: "Iso User" },
        chat: { id: "CT_iso_dm", type: "single" },
      });
      expect(textlessDmRes.statusCode).toBe(200);
      expect(JSON.parse(textlessDmRes.body)).toEqual({ status: "received" });
      await vi.waitFor(() => expect(store.statusOf("evt:textless-dm-262")).toBe("completed"), {
        timeout: 5_000,
      });

      // (d) Identifiable textless Mention payload (#334) -> NOW ACCEPTED (200),
      //     durably enqueued, drained, and dispatched with the textless hint.
      const textlessMentionRes = await postRaw(
        createMentionDelugePayload({
          handler: "mention",
          handlerSchema: "v6",
          message: "",
          eventId: "textless-mention-262",
          user: { id: "user-iso", name: "Iso User" },
          chat: { id: "CT_iso_group", type: "channel" },
          channel: { unique_name: "general" },
        }),
      );
      expect(textlessMentionRes.statusCode).toBe(200);
      await vi.waitFor(() => expect(store.statusOf("evt:textless-mention-262")).toBe("completed"), {
        timeout: 5_000,
      });

      // (e) Legitimate request reusing the exact eventId that was rejected 401
      //     earlier -> proves the 401 did NOT poison the queue or dedupe slot.
      const legitAfter401Res = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "shared-id-after-401",
          message: "LEGIT_BODY_AFTER_401",
          user: { id: "user-iso", name: "Iso User" },
          chat: { id: "CT_iso_dm", type: "single" },
        }),
      );
      expect(legitAfter401Res.statusCode).toBe(200);
      await vi.waitFor(() => expect(store.statusOf("evt:shared-id-after-401")).toBe("completed"), {
        timeout: 5_000,
      });

      // (f) Unrecognizable empty payloads (missing `message` field, or an
      //     undecodable attachment with empty text) are STILL rejected 400
      //     (`parser_rejected`) and stay isolated from the next valid DM.
      const missingMessageFieldRes = await postRaw({
        handler: "message",
        handlerSchema: "v6",
        eventId: "no-message-field-262",
        user: { id: "user-iso", name: "Iso User" },
        chat: { id: "CT_iso_dm", type: "single" },
      });
      expect(missingMessageFieldRes.statusCode).toBe(400);

      const undecodableAttachmentRes = await postRaw({
        handler: "message",
        handlerSchema: "v6",
        message: "",
        attachments: [{}],
        eventId: "bad-attachment-262",
        user: { id: "user-iso", name: "Iso User" },
        chat: { id: "CT_iso_dm", type: "single" },
      });
      expect(undecodableAttachmentRes.statusCode).toBe(400);
      expect(store.statusOf("evt:no-message-field-262")).toBeUndefined();
      expect(store.statusOf("evt:bad-attachment-262")).toBeUndefined();

      const healthyFinalRes = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "healthy-final-262",
          message: "HEALTHY_AFTER_ALL_FAULTS",
          user: { id: "user-iso", name: "Iso User" },
          chat: { id: "CT_iso_dm", type: "single" },
        }),
      );
      expect(healthyFinalRes.statusCode).toBe(200);
      await vi.waitFor(() => expect(store.statusOf("evt:healthy-final-262")).toBe("completed"), {
        timeout: 5_000,
      });

      expect(dispatched.map((d) => d.messageId)).toEqual([
        "evt:textless-dm-262",
        "evt:textless-mention-262",
        "evt:shared-id-after-401",
        "evt:healthy-final-262",
      ]);
      // Textless payloads must carry the explicit non-empty fallback prompt hint
      // instead of dispatching an empty prompt or guessing from history.
      expect(dispatched[0]!.envelopeBody).toContain("Cliq provided no readable message text");
      expect(dispatched[0]!.rawBody).toContain("Cliq provided no readable message text");
      expect(dispatched[1]!.envelopeBody).toContain("Cliq provided no readable message text");
      expect(dispatched[2]!.envelopeBody).toContain("LEGIT_BODY_AFTER_401");
      expect(dispatched[3]!.envelopeBody).toContain("HEALTHY_AFTER_ALL_FAULTS");

      const parserRejects = logs.filter((l) =>
        l.msg.startsWith("[cliq] inbound skipped: parser_rejected"),
      );
      expect(parserRejects).toHaveLength(2);

      expectNoSecretOrContentLeaks(logs, [
        "SENSITIVE_INVALID_JSON",
        "WRONG_SECRET_262",
        "FORGED_BODY_262",
        "LEGIT_BODY_AFTER_401",
        "HEALTHY_AFTER_ALL_FAULTS",
      ]);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Queue recovery after a failing handler
  // -------------------------------------------------------------------------

  describe("2. queue recovery after a failing handler", () => {
    it("retries a transiently throwing dispatch handler to completion and delivers a same-lane follow-up", async () => {
      const store = createTestIngressQueue();
      let firstEventAttempts = 0;

      const { postRaw, logs, dispatched } = createHarness({
        durableQueue: store,
        onDispatch: async (turn) => {
          if (turn.messageId === "evt:retry-same-lane-1") {
            firstEventAttempts += 1;
            if (firstEventAttempts === 1) {
              throw new Error("transient handler failure on attempt 1");
            }
          }
        },
      });

      expect(await getCliqIngressMonitorRegistry().startAccount("default", {})).toBe("started");

      // Admit two events on the EXACT SAME DM lane.
      const res1 = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "retry-same-lane-1",
          message: "FIRST_RETRY_BODY",
          user: { id: "user-rec", name: "Rec User" },
          chat: { id: "CT_rec_dm", type: "single" },
        }),
      );
      const res2 = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "retry-same-lane-2",
          message: "SECOND_SAME_LANE_BODY",
          user: { id: "user-rec", name: "Rec User" },
          chat: { id: "CT_rec_dm", type: "single" },
        }),
      );
      expect(res1.statusCode).toBe(200);
      expect(res2.statusCode).toBe(200);

      // Wait for attempt 1 to fail and Core's drain retry to complete both rows.
      await vi.waitFor(
        () => {
          expect(store.statusOf("evt:retry-same-lane-1")).toBe("completed");
          expect(store.statusOf("evt:retry-same-lane-2")).toBe("completed");
        },
        { timeout: 10_000 },
      );

      expect(firstEventAttempts).toBe(2);
      expect(store.rows.get("evt:retry-same-lane-1")?.attempts).toBe(1);
      expect(dispatched.map((d) => d.messageId)).toEqual([
        "evt:retry-same-lane-1",
        "evt:retry-same-lane-2",
      ]);

      // HTTP replay of the recovered event is deduplicated with no extra dispatch.
      const replay = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "retry-same-lane-1",
          message: "FIRST_RETRY_BODY",
          user: { id: "user-rec", name: "Rec User" },
          chat: { id: "CT_rec_dm", type: "single" },
        }),
      );
      expect(replay.statusCode).toBe(200);
      expect(dispatched).toHaveLength(2);
      expectNoSecretOrContentLeaks(logs, ["FIRST_RETRY_BODY", "SECOND_SAME_LANE_BODY"]);
    });

    it("retries a session-init conflict in durable mode and completes both the retried turn and next turn", async () => {
      const store = createTestIngressQueue();
      let conflictAttempts = 0;

      const { postRaw, logs, dispatched } = createHarness({
        durableQueue: store,
        onDispatch: async (turn) => {
          if (turn.messageId === "evt:conflict-rec-1") {
            conflictAttempts += 1;
            if (conflictAttempts === 1) {
              throw new Error(
                "reply session initialization conflicted for agent:main:cliq:direct:user-rec",
              );
            }
          }
        },
      });

      expect(await getCliqIngressMonitorRegistry().startAccount("default", {})).toBe("started");

      const res1 = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "conflict-rec-1",
          message: "CONFLICT_BODY_1",
          user: { id: "user-rec", name: "Rec User" },
          chat: { id: "CT_rec_dm", type: "single" },
        }),
      );
      expect(res1.statusCode).toBe(200);

      await vi.waitFor(() => expect(store.statusOf("evt:conflict-rec-1")).toBe("completed"), {
        timeout: 10_000,
      });
      expect(conflictAttempts).toBe(2);
      expect(
        logs.some(
          (l) =>
            l.level === "warn" &&
            l.msg.includes("letting the Core queue retry the claim"),
        ),
      ).toBe(true);

      const res2 = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "conflict-rec-2",
          message: "CONFLICT_BODY_2",
          user: { id: "user-rec", name: "Rec User" },
          chat: { id: "CT_rec_dm", type: "single" },
        }),
      );
      expect(res2.statusCode).toBe(200);
      await vi.waitFor(() => expect(store.statusOf("evt:conflict-rec-2")).toBe("completed"), {
        timeout: 5_000,
      });

      expect(dispatched.map((d) => d.messageId)).toEqual([
        "evt:conflict-rec-1",
        "evt:conflict-rec-2",
      ]);
      expectNoSecretOrContentLeaks(logs, ["CONFLICT_BODY_1", "CONFLICT_BODY_2"]);
    });

    it("dead-letters a non-retryable handler failure through the real webhook seam and immediately serves the next event on the same lane", async () => {
      const store = createTestIngressQueue();
      let poisonAttempts = 0;

      const { postRaw, logs, dispatched } = createHarness({
        durableQueue: store,
        onDispatch: async (turn) => {
          if (turn.messageId === "evt:poison-same-lane-1") {
            poisonAttempts += 1;
            throw new Error("Pending input idempotency key conflicts with the accepted input");
          }
        },
      });

      expect(await getCliqIngressMonitorRegistry().startAccount("default", {})).toBe("started");

      const res1 = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "poison-same-lane-1",
          message: "POISON_BODY_1",
          user: { id: "user-rec", name: "Rec User" },
          chat: { id: "CT_rec_dm", type: "single" },
        }),
      );
      expect(res1.statusCode).toBe(200);

      await vi.waitFor(() => expect(store.statusOf("evt:poison-same-lane-1")).toBe("failed"), {
        timeout: 5_000,
      });
      expect(poisonAttempts).toBe(1);
      expect(store.failedReasonOf("evt:poison-same-lane-1")).toBe("input-idempotency-conflict");

      // Immediately follow on the exact same DM lane.
      const res2 = await postRaw(
        createDmDelugePayload({
          handler: "message",
          handlerSchema: "v6",
          eventId: "healthy-after-poison-2",
          message: "HEALTHY_AFTER_POISON",
          user: { id: "user-rec", name: "Rec User" },
          chat: { id: "CT_rec_dm", type: "single" },
        }),
      );
      expect(res2.statusCode).toBe(200);
      await vi.waitFor(() => expect(store.statusOf("evt:healthy-after-poison-2")).toBe("completed"), {
        timeout: 5_000,
      });

      expect(dispatched.map((d) => d.messageId)).toEqual(["evt:healthy-after-poison-2"]);
      expectNoSecretOrContentLeaks(logs, ["POISON_BODY_1", "HEALTHY_AFTER_POISON"]);
    });

    it("releases dedupe in pre-queue after_dispatch mode when a handler throws so redelivery of the same eventId recovers", async () => {
      let attempts = 0;
      const { postRaw, logs, dispatched } = createHarness({
        ackPolicy: "after_dispatch",
        onDispatch: async (turn) => {
          if (turn.messageId === "evt:prequeue-fail-1") {
            attempts += 1;
            if (attempts === 1) throw new Error("upstream dispatch unavailable");
          }
        },
      });

      const payload = createDmDelugePayload({
        handler: "message",
        handlerSchema: "v6",
        eventId: "prequeue-fail-1",
        message: "REDELIVERED_AFTER_500",
        user: { id: "user-rec", name: "Rec User" },
        chat: { id: "CT_rec_dm", type: "single" },
      });

      // Attempt 1 fails -> HTTP 500 so Cliq redelivers; dedupe claim is released.
      const first = await postRaw(payload);
      expect(first.statusCode).toBe(500);
      expect(first.body).toBe("dispatch failed");
      expect(dispatched).toHaveLength(0);

      // Redelivery of the EXACT SAME eventId succeeds 200 and dispatches once.
      const second = await postRaw(payload);
      expect(second.statusCode).toBe(200);
      expect(JSON.parse(second.body)).toEqual({ status: "received" });
      expect(dispatched.map((d) => d.messageId)).toEqual(["evt:prequeue-fail-1"]);

      // A third delivery (duplicate after commit) is ignored without re-dispatching.
      const third = await postRaw(payload);
      expect(third.statusCode).toBe(200);
      expect(dispatched).toHaveLength(1);
      expectNoSecretOrContentLeaks(logs, ["REDELIVERED_AFTER_500"]);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Generated Deluge handler fallback contract against the real webhook route
  // -------------------------------------------------------------------------

  describe("3. generated Deluge handler fallback contract against real /cliq/webhook", () => {
    const WEBHOOK_URL = "https://agent.example.invalid/cliq/webhook";

    async function invokeWebhook(
      webhook: CliqCapturedRoute,
      body: unknown,
      secret = SECRET_262,
    ): Promise<{ responseCode: number }> {
      const res = createMockServerResponse();
      await webhook.handler(
        createMockIncomingRequest("POST", body, { "x-cliq-webhook-secret": secret }),
        res as unknown as never,
      );
      return { responseCode: res.statusCode };
    }

    it.each([
      { handlerType: "message_handler" as const, branch: "json" as const },
      { handlerType: "message_handler" as const, branch: "multipart" as const },
      { handlerType: "mention_handler" as const, branch: "json" as const },
    ])(
      "$handlerType ($branch): silent on 200/204, visible generic text-only fallback on 400/401/500/503/timeout, and healthy follow-up succeeds after every failure",
      async ({ handlerType, branch }) => {
        let failNextDispatch = false;
        const { webhook, api, logs, dispatched } = createHarness({
          ackPolicy: "after_dispatch",
          onDispatch: async () => {
            if (failNextDispatch) {
              failNextDispatch = false;
              throw new Error("simulated dispatch 500");
            }
          },
        });

        const buildHealthyPayload = (eventId: string, bodyText: string) =>
          handlerType === "mention_handler"
            ? createMentionDelugePayload({
                handler: "mention",
                handlerSchema: "v6",
                eventId,
                message: `@openclaw-bot ${bodyText}`,
                user: { id: "user-fb", name: "Fallback Tester" },
                chat: { id: "CT_fb_chan", type: "channel" },
                channel: { unique_name: "general" },
              })
            : createDmDelugePayload({
                handler: "message",
                handlerSchema: "v6",
                eventId,
                message: bodyText,
                user: { id: "user-fb", name: "Fallback Tester" },
                chat: { id: "CT_fb_dm", type: "single" },
              });

        const assertFallbackResponse = (
          response: Record<string, string>,
          eventId: string,
          forbidden: string[],
        ) => {
          // Exact single key: Zoho silently drops `text` if `eventId` is present.
          expect(Object.keys(response)).toEqual(["text"]);
          expect(response.text).toBe(
            `Your message could not be processed (Ref ${eventId}). Please send it again.`,
          );
          for (const token of [SECRET_262, CLIENT_SECRET_262, WEBHOOK_URL, ...forbidden]) {
            expect(response.text).not.toContain(token);
          }
        };

        const assertHealthyFollowUp = async (label: string) => {
          const okEventId = `ok-after-${label}-${handlerType}-${branch}`;
          const beforeCount = dispatched.length;
          const okResponse = await executeGeneratedHandlerFallbackContract({
            handlerType,
            branch,
            eventId: okEventId,
            webhookUrl: WEBHOOK_URL,
            webhookSecret: SECRET_262,
            send: () => invokeWebhook(webhook, buildHealthyPayload(okEventId, `HEALTHY_${label}`)),
          });
          // 200 -> no visible fallback text, only correlation eventId.
          expect(okResponse).toEqual({ eventId: okEventId });
          expect(okResponse.text).toBeUndefined();
          expect(dispatched).toHaveLength(beforeCount + 1);
          expect(dispatched.at(-1)?.messageId).toBe(`evt:${okEventId}`);
        };

        // Healthy 200 (baseline)
        await assertHealthyFollowUp("baseline-200");

        // Healthy 204 (simulated 2xx) -> no fallback text
        const res204 = await executeGeneratedHandlerFallbackContract({
          handlerType,
          branch,
          eventId: "ok-204",
          webhookUrl: WEBHOOK_URL,
          webhookSecret: SECRET_262,
          send: async () => ({ responseCode: 204 }),
        });
        expect(res204).toEqual({ eventId: "ok-204" });
        expect(res204.text).toBeUndefined();

        // Failure class 1: controlled 400 (corrupt body hitting real /cliq/webhook)
        const ref400 = `20261211-100001-${handlerType}-${branch}`;
        const res400 = await executeGeneratedHandlerFallbackContract({
          handlerType,
          branch,
          eventId: ref400,
          webhookUrl: WEBHOOK_URL,
          webhookSecret: SECRET_262,
          send: () => invokeWebhook(webhook, '{"handler":"message","message":"CORRUPT_BODY_400'),
        });
        assertFallbackResponse(res400, ref400, ["CORRUPT_BODY_400", "400"]);
        await assertHealthyFollowUp("after-bad-request");

        // Failure class 2: controlled 401 (wrong secret hitting real /cliq/webhook)
        const ref401 = `20261211-100002-${handlerType}-${branch}`;
        const res401 = await executeGeneratedHandlerFallbackContract({
          handlerType,
          branch,
          eventId: ref401,
          webhookUrl: WEBHOOK_URL,
          webhookSecret: SECRET_262,
          send: () =>
            invokeWebhook(
              webhook,
              buildHealthyPayload(ref401, "BODY_FOR_401"),
              "WRONG_SECRET_FOR_401",
            ),
        });
        assertFallbackResponse(res401, ref401, ["BODY_FOR_401", "WRONG_SECRET_FOR_401", "401"]);
        await assertHealthyFollowUp("after-unauth");

        // Failure class 3: controlled 503 (channel disabled -> 503 from real /cliq/webhook)
        const ref503 = `20261211-100003-${handlerType}-${branch}`;
        const originalConfig = api.config;
        api.config = createCliqTestConfig({
          clientId: "cliq-client-262",
          clientSecret: CLIENT_SECRET_262,
          botId: "openclaw-bot",
          botName: "openclaw-bot",
          webhookSecret: SECRET_262,
          enabled: false,
        });
        const res503 = await executeGeneratedHandlerFallbackContract({
          handlerType,
          branch,
          eventId: ref503,
          webhookUrl: WEBHOOK_URL,
          webhookSecret: SECRET_262,
          send: () => invokeWebhook(webhook, buildHealthyPayload(ref503, "BODY_FOR_503")),
        });
        api.config = originalConfig;
        assertFallbackResponse(res503, ref503, ["BODY_FOR_503", "503", "disabled"]);
        await assertHealthyFollowUp("after-unavailable");

        // Failure class 4: controlled 500 (failing dispatch handler -> 500 from real /cliq/webhook)
        const ref500 = `20261211-100004-${handlerType}-${branch}`;
        failNextDispatch = true;
        const res500 = await executeGeneratedHandlerFallbackContract({
          handlerType,
          branch,
          eventId: ref500,
          webhookUrl: WEBHOOK_URL,
          webhookSecret: SECRET_262,
          send: () => invokeWebhook(webhook, buildHealthyPayload(ref500, "BODY_FOR_500")),
        });
        assertFallbackResponse(res500, ref500, ["BODY_FOR_500", "500", "dispatch failed"]);
        await assertHealthyFollowUp("after-internal-error");

        // Failure class 5: controlled timeout / transport exception -> catch (e) branch
        const refTimeout = `20261211-100005-${handlerType}-${branch}`;
        const resTimeout = await executeGeneratedHandlerFallbackContract({
          handlerType,
          branch,
          eventId: refTimeout,
          webhookUrl: WEBHOOK_URL,
          webhookSecret: SECRET_262,
          send: async () => {
            throw new Error(`ETIMEDOUT connecting to ${WEBHOOK_URL}`);
          },
        });
        assertFallbackResponse(resTimeout, refTimeout, ["ETIMEDOUT"]);
        await assertHealthyFollowUp("after-timeout");

        expectNoSecretOrContentLeaks(logs, [
          "CORRUPT_BODY_400",
          "BODY_FOR_401",
          "WRONG_SECRET_FOR_401",
          "BODY_FOR_503",
          "BODY_FOR_500",
        ]);
      },
    );

    it("triggers the 503 fallback when durable ingress is not_ready or append fails, and recovers once ready", async () => {
      const store = createTestIngressQueue();
      const { webhook, dispatched } = createHarness({ durableQueue: store });

      // Durable surface is present, but monitor has NOT started yet -> 503 not_ready.
      getCliqIngressMonitorRegistry().setReadyWaitMs(0);

      const refNotReady = "fail-503-not-ready";
      const notReadyRes = await executeGeneratedHandlerFallbackContract({
        handlerType: "message_handler",
        branch: "json",
        eventId: refNotReady,
        webhookUrl: WEBHOOK_URL,
        webhookSecret: SECRET_262,
        send: () =>
          invokeWebhook(
            webhook,
            createDmDelugePayload({
              handler: "message",
              handlerSchema: "v6",
              eventId: refNotReady,
              message: "NOT_READY_BODY",
              user: { id: "user-fb", name: "Fallback Tester" },
              chat: { id: "CT_fb_dm", type: "single" },
            }),
          ),
      });
      expect(notReadyRes).toEqual({
        text: `Your message could not be processed (Ref ${refNotReady}). Please send it again.`,
      });
      expect(store.rows.size).toBe(0);

      // Start the account monitor -> verify append failure ALSO answers 503
      // and triggers the generic fallback, then recovers cleanly once enqueue succeeds.
      expect(await getCliqIngressMonitorRegistry().startAccount("default", {})).toBe("started");

      const originalEnqueue = store.queue.enqueue;
      store.queue.enqueue = async () => {
        throw new Error("sqlite busy during append");
      };
      const refAppendFail = "20261211-100007";
      const appendFailRes = await executeGeneratedHandlerFallbackContract({
        handlerType: "message_handler",
        branch: "json",
        eventId: refAppendFail,
        webhookUrl: WEBHOOK_URL,
        webhookSecret: SECRET_262,
        send: () =>
          invokeWebhook(
            webhook,
            createDmDelugePayload({
              handler: "message",
              handlerSchema: "v6",
              eventId: refAppendFail,
              message: "APPEND_FAIL_BODY",
              user: { id: "user-fb", name: "Fallback Tester" },
              chat: { id: "CT_fb_dm", type: "single" },
            }),
          ),
      });
      store.queue.enqueue = originalEnqueue;
      expect(appendFailRes).toEqual({
        text: `Your message could not be processed (Ref ${refAppendFail}). Please send it again.`,
      });
      expect(store.rows.size).toBe(0);

      // Next healthy message succeeds 200 without fallback.
      const okId = "20261211-100008";
      const okRes = await executeGeneratedHandlerFallbackContract({
        handlerType: "message_handler",
        branch: "json",
        eventId: okId,
        webhookUrl: WEBHOOK_URL,
        webhookSecret: SECRET_262,
        send: () =>
          invokeWebhook(
            webhook,
            createDmDelugePayload({
              handler: "message",
              handlerSchema: "v6",
              eventId: okId,
              message: "READY_NOW_BODY",
              user: { id: "user-fb", name: "Fallback Tester" },
              chat: { id: "CT_fb_dm", type: "single" },
            }),
          ),
      });
      expect(okRes).toEqual({ eventId: okId });
      await vi.waitFor(() => expect(store.statusOf(`evt:${okId}`)).toBe("completed"), {
        timeout: 5_000,
      });
      expect(dispatched.map((d) => d.messageId)).toEqual([`evt:${okId}`]);
    });

    it.each(["welcome_handler", "participation_handler"] as CliqProvisionedHandlerType[])(
      "%s remains fire-and-forget with no user-visible fallback text",
      (handlerType) => {
        const script = buildCliqHandlerScript({
          handlerType,
          webhookUrl: WEBHOOK_URL,
          webhookSecret: SECRET_262,
        });
        expect(script).not.toContain('response.put("text"');
        expect(script).not.toContain("detailed: true");
      },
    );
  });
});
