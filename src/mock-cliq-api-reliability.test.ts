/**
 * Executable reliability matrix against a real loopback HTTP mock Cliq API
 * server (issue #258, repo-doable scope).
 *
 * Drives the real plugin pipeline end-to-end:
 *   POST /cliq/webhook -> index.ts route -> dispatchCliqInbound ->
 *   createLiveEditDeliver -> CliqClient -> real HTTP -> loopback mock Cliq API
 *
 * Covers both DM (`POST /api/v3/bots/:bot/messages` + `PUT /api/v2/chats/:chat/messages/:id`)
 * and group/channel (`POST /api/v2/channelsbyname/:channel/message` + `PUT`),
 * plus durable Core ingress queue mode (`after_receive_record`), across:
 *   1. Health (send 200 -> edits 204 on one messageId, matching live Mara/Franzi)
 *   2. HTTP 400 on send and edit
 *   3. HTTP 503 on send and edit (transient recovery + retry exhaustion)
 *   4. Timeout on send and edit (stalled mock server -> Undici timeout & TimeoutError)
 *
 * Asserts on every fault class:
 *   (a) no silent message loss (either delivered or surfaced with error/500/queue-retry),
 *   (b) a normal final message is sent after an edit failure,
 *   (c) the next inbound message is handled normally without poisoned state,
 *   (d) no secrets or message bodies leak into any log line.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
} from "./test-api.js";
import { createTestIngressQueue } from "./test-ingress-queue.js";

vi.mock("openclaw/plugin-sdk/channel-activity-runtime", () => import("./test-activity.js"));

const MOCK_WEBHOOK_SECRET = "MOCK_WEBHOOK_SECRET_VALUE_258";
const MOCK_CLIENT_SECRET = "MOCK_CLIENT_SECRET_VALUE_258";
const MOCK_REFRESH_TOKEN = "MOCK_REFRESH_TOKEN_VALUE_258";
const MOCK_ACCESS_TOKEN = "MOCK_ACCESS_TOKEN_VALUE_258";

type FaultAction =
  | { kind: "ok" }
  | { kind: "http"; status: 400 | 503; body?: unknown; retryAfter?: string }
  | { kind: "timeout" };

type OpName = "oauth" | "send" | "edit" | "delete" | "list";

interface RecordedCliqRequest {
  op: OpName;
  method: string;
  path: string;
  chatId?: string;
  messageId?: string;
  to?: string;
  channel?: string;
  text?: string;
  status?: number;
  fault: FaultAction["kind"];
}

interface MockCliqMessageState {
  messageId: string;
  chatId: string;
  to?: string;
  channel?: string;
  initialText: string;
  currentText: string;
  editHistory: string[];
  deleted: boolean;
}

interface MockCliqApiServer {
  baseUrl: string;
  requests: RecordedCliqRequest[];
  messages: Map<string, MockCliqMessageState>;
  setSendPlan(actions: FaultAction[], opts?: { repeatLast?: boolean }): void;
  setEditPlan(actions: FaultAction[], opts?: { repeatLast?: boolean }): void;
  setDeleteBehavior(mode: "refuse_400" | "ok_204"): void;
  resetFaults(): void;
  close(): Promise<void>;
}

interface FaultQueue {
  actions: FaultAction[];
  repeatLast: boolean;
}

function nextFault(queue: FaultQueue): FaultAction {
  if (queue.actions.length === 0) return { kind: "ok" };
  if (queue.actions.length === 1 && queue.repeatLast) return queue.actions[0]!;
  return queue.actions.shift()!;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function createMockCliqApiServer(): Promise<MockCliqApiServer> {
  const requests: RecordedCliqRequest[] = [];
  const messages = new Map<string, MockCliqMessageState>();
  const sockets = new Set<Socket>();
  const sendQueue: FaultQueue = { actions: [], repeatLast: false };
  const editQueue: FaultQueue = { actions: [], repeatLast: false };
  let deleteMode: "refuse_400" | "ok_204" = "refuse_400";
  let msgSeq = 0;

  const writeJson = (
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): void => {
    res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
    res.end(JSON.stringify(payload));
  };

  const server: Server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const rawBody = await readBody(req);

    // OAuth token endpoint (client_credentials + refresh_token)
    if (method === "POST" && path === "/oauth/v2/token") {
      requests.push({ op: "oauth", method, path, status: 200, fault: "ok" });
      writeJson(res, 200, {
        access_token: MOCK_ACCESS_TOKEN,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "ZohoCliq.Webhooks.CREATE ZohoCliq.Messages.UPDATE ZohoCliq.Channels.UPDATE",
      });
      return;
    }

    // Bot DM send (v2 or v3) & Channel send (v2 or v3)
    const botMatch = method === "POST" ? /^\/api\/v[23]\/bots\/([^/]+)\/messages?$/.exec(path) : null;
    const chanMatch = method === "POST"
      ? /^\/api\/v[23]\/channelsbyname\/([^/]+)\/messages?$/.exec(path)
      : null;
    if (botMatch || chanMatch) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const to = typeof parsed.userids === "string" ? parsed.userids : undefined;
      const channel = chanMatch ? decodeURIComponent(chanMatch[1]!) : undefined;
      const text = typeof parsed.text === "string" ? parsed.text : "";
      const action = nextFault(sendQueue);

      if (action.kind === "timeout") {
        requests.push({ op: "send", method, path, to, channel, text, fault: "timeout" });
        // Hold the socket open without headers/body so the client times out.
        return;
      }
      if (action.kind === "http") {
        requests.push({
          op: "send",
          method,
          path,
          to,
          channel,
          text,
          status: action.status,
          fault: "http",
        });
        const headers: Record<string, string> = {};
        if (action.retryAfter !== undefined) headers["retry-after"] = action.retryAfter;
        writeJson(
          res,
          action.status,
          action.body ?? {
            code: action.status === 400 ? "invalid_request" : "service_unavailable",
            message: action.status === 400 ? "mock 400 send rejected" : "service unavailable",
          },
          headers,
        );
        return;
      }

      msgSeq += 1;
      const messageId = `mock-msg-${msgSeq}`;
      const chatId = channel ? `CT_chan_${channel}` : `CT_dm_${to ?? "user"}`;
      messages.set(messageId, {
        messageId,
        chatId,
        to,
        channel,
        initialText: text,
        currentText: text,
        editHistory: [],
        deleted: false,
      });
      requests.push({
        op: "send",
        method,
        path,
        chatId,
        messageId,
        to,
        channel,
        text,
        status: 200,
        fault: "ok",
      });
      if (channel) {
        writeJson(res, 200, { id: messageId });
      } else {
        writeJson(res, 200, {
          message_details: {
            [to ?? "_"]: { chat_id: chatId, message_id: messageId },
          },
        });
      }
      return;
    }

    // Message edit (PUT) & delete (DELETE)
    const msgMatch = /^\/api\/v2\/chats\/([^/]+)\/messages\/([^/]+)$/.exec(path);
    if (msgMatch && method === "PUT") {
      const chatId = decodeURIComponent(msgMatch[1]!);
      const messageId = decodeURIComponent(msgMatch[2]!);
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const text = typeof parsed.text === "string" ? parsed.text : "";
      const action = nextFault(editQueue);

      if (action.kind === "timeout") {
        requests.push({ op: "edit", method, path, chatId, messageId, text, fault: "timeout" });
        // Hold the socket open without replying so the client times out.
        return;
      }
      if (action.kind === "http") {
        requests.push({
          op: "edit",
          method,
          path,
          chatId,
          messageId,
          text,
          status: action.status,
          fault: "http",
        });
        const headers: Record<string, string> = {};
        if (action.retryAfter !== undefined) headers["retry-after"] = action.retryAfter;
        writeJson(
          res,
          action.status,
          action.body ?? {
            code: action.status === 400 ? "invalid_request" : "service_unavailable",
            message: action.status === 400 ? "mock 400 edit rejected" : "service unavailable",
          },
          headers,
        );
        return;
      }

      const existing = messages.get(messageId);
      if (existing) {
        existing.currentText = text;
        existing.editHistory.push(text);
      }
      requests.push({
        op: "edit",
        method,
        path,
        chatId,
        messageId,
        text,
        status: 204,
        fault: "ok",
      });
      // Live Zoho Cliq returns 204 No Content on accepted edits.
      res.writeHead(204);
      res.end();
      return;
    }

    if (msgMatch && method === "DELETE") {
      const chatId = decodeURIComponent(msgMatch[1]!);
      const messageId = decodeURIComponent(msgMatch[2]!);
      if (deleteMode === "ok_204") {
        const existing = messages.get(messageId);
        if (existing) existing.deleted = true;
        requests.push({ op: "delete", method, path, chatId, messageId, status: 204, fault: "ok" });
        res.writeHead(204);
        res.end();
      } else {
        // Matches live Zoho Cliq bot-message delete refusal (issue #352).
        requests.push({ op: "delete", method, path, chatId, messageId, status: 400, fault: "http" });
        writeJson(res, 400, { code: "message_delete_failed", message: "cannot delete bot message" });
      }
      return;
    }

    // Chat message list (used by group recoverEdit fallback)
    const listMatch = /^\/api\/v2\/chats\/([^/]+)\/messages$/.exec(path);
    if (listMatch && method === "GET") {
      const chatId = decodeURIComponent(listMatch[1]!);
      requests.push({ op: "list", method, path, chatId, status: 200, fault: "ok" });
      writeJson(res, 200, { data: [] });
      return;
    }

    writeJson(res, 404, { error: `unexpected mock route ${method} ${path}` });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind loopback mock Cliq API server");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    requests,
    messages,
    setSendPlan(actions, opts) {
      sendQueue.actions = [...actions];
      sendQueue.repeatLast = opts?.repeatLast === true;
    },
    setEditPlan(actions, opts) {
      editQueue.actions = [...actions];
      editQueue.repeatLast = opts?.repeatLast === true;
    },
    setDeleteBehavior(mode) {
      deleteMode = mode;
    },
    resetFaults() {
      sendQueue.actions = [];
      sendQueue.repeatLast = false;
      editQueue.actions = [];
      editQueue.repeatLast = false;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Enforce a short per-request deadline against the loopback mock server so
 * stalled mock responses fail fast with a real timeout error instead of
 * waiting for Undici's 300s default headers timeout.
 */
function installMockFetchTimeout(
  mockBaseUrl: string,
  opts: { timeoutMs?: number; errorStyle?: "undici_headers_timeout" | "dom_timeout_error" } = {},
): () => void {
  const originalFetch = globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 60;
  const errorStyle = opts.errorStyle ?? "undici_headers_timeout";

  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const urlStr = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    if (!urlStr.startsWith(mockBaseUrl)) {
      return originalFetch(input, init);
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();

    const mergedSignal = init?.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;

    try {
      return await originalFetch(input, { ...init, signal: mergedSignal });
    } catch (err) {
      if (timedOut) {
        if (errorStyle === "dom_timeout_error") {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        }
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("Headers Timeout Error"), {
            name: "HeadersTimeoutError",
            code: "UND_ERR_HEADERS_TIMEOUT",
          }),
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;

  return () => {
    globalThis.fetch = originalFetch;
  };
}

interface TurnPlan {
  partials?: string[];
  progressTools?: Array<{ toolName: string; text?: string }>;
  progressPreamble?: string;
  progressPlan?: Array<{ step: string; status: "pending" | "in_progress" | "completed" }>;
  finalText: string;
}

interface CapturedLog {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
}

function expectNoSecretOrTextLeaks(logs: CapturedLog[], sensitiveTexts: string[]): void {
  for (const entry of logs) {
    expect(entry.msg).not.toContain(MOCK_WEBHOOK_SECRET);
    expect(entry.msg).not.toContain(MOCK_CLIENT_SECRET);
    expect(entry.msg).not.toContain(MOCK_REFRESH_TOKEN);
    expect(entry.msg).not.toContain(MOCK_ACCESS_TOKEN);
    for (const secretText of sensitiveTexts) {
      expect(entry.msg).not.toContain(secretText);
    }
  }
}

describe("mock Cliq API reliability matrix (issue #258)", () => {
  let mockApi: MockCliqApiServer | null = null;
  let restoreFetch: (() => void) | null = null;
  let randomSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(async () => {
    resetCliqDedupeForTest();
    resetCliqHandlerSchemaWarningsForTest();
    setCliqClientRegistry(null);
    setCliqDefaultLogger(null);
    setCliqIngressGlobalsForTest(null);
    // Keep exponential transport-retry jitter at 0ms so tests stay fast while
    // exercising unmodified CliqClient retry logic.
    randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    mockApi = await createMockCliqApiServer();
    restoreFetch = installMockFetchTimeout(mockApi.baseUrl);
  });

  afterEach(async () => {
    try {
      await getCliqIngressMonitorRegistry().stopAccount("default");
    } catch {
      // No active monitor for non-queue tests.
    }
    setCliqIngressGlobalsForTest(null);
    setCliqClientRegistry(null);
    setCliqDefaultLogger(null);
    restoreFetch?.();
    restoreFetch = null;
    randomSpy?.mockRestore();
    randomSpy = null;
    if (mockApi) {
      await mockApi.close();
      mockApi = null;
    }
  });

  function setupPluginHarness(opts: {
    configExtra?: Record<string, unknown>;
    turnPlans: TurnPlan[];
    durableQueue?: ReturnType<typeof createTestIngressQueue>;
  }) {
    const logs: CapturedLog[] = [];
    const dispatchedTexts: string[] = [];
    const onErrorCalls: Array<{ err: unknown; kind: string }> = [];
    const plans = [...opts.turnPlans];

    const inboundRun = async (params: unknown) => {
      const p = params as {
        raw: { text: string; messageId: string };
        adapter: {
          ingest: (raw: unknown) => unknown;
          resolveTurn: (input: unknown, eventClass: unknown, preflight: unknown) => {
            replyOptions?: {
              onPartialReply?: (payload: { text?: string }) => Promise<void> | void;
              onToolStart?: (payload: { name?: string; phase?: string }) => Promise<void> | void;
              onItemEvent?: (payload: {
                kind: string;
                progressText?: string;
                itemId?: string;
              }) => Promise<void> | void;
              onPlanUpdate?: (payload: {
                phase: string;
                explanation?: string;
                steps: Array<{ step: string; status: "pending" | "in_progress" | "completed" }>;
              }) => Promise<void> | void;
              onAssistantMessageStart?: () => Promise<void> | void;
              turnAdoptionLifecycle?: { markAdopted?: () => Promise<void> | void };
            };
            delivery: {
              deliver: (
                payload: { text?: string },
                info?: { kind?: string; final?: boolean },
              ) => Promise<void>;
              onError: (err: unknown, info: { kind: string }) => void;
            };
          };
        };
      };
      dispatchedTexts.push(p.raw.text);
      const ingested = p.adapter.ingest(p.raw);
      const turn = p.adapter.resolveTurn(ingested, "message", {});
      const plan = plans.shift() ?? { finalText: `reply-for:${p.raw.text}` };

      if (plan.progressTools) {
        for (const tool of plan.progressTools) {
          await turn.replyOptions?.onToolStart?.({ name: tool.toolName, phase: "start" });
        }
      }
      if (plan.progressPreamble) {
        await turn.replyOptions?.onItemEvent?.({
          kind: "preamble",
          progressText: plan.progressPreamble,
          itemId: `pre-${p.raw.messageId}`,
        });
      }
      if (plan.progressPlan) {
        await turn.replyOptions?.onPlanUpdate?.({
          phase: "update",
          explanation: "Working on request",
          steps: plan.progressPlan,
        });
      }
      if (plan.partials) {
        for (const partial of plan.partials) {
          await turn.replyOptions?.onPartialReply?.({ text: partial });
        }
      }

      try {
        await turn.delivery.deliver({ text: plan.finalText }, { kind: "final", final: true });
      } catch (err) {
        onErrorCalls.push({ err, kind: "final" });
        turn.delivery.onError(err, { kind: "final" });
        throw err;
      }

      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        dispatchResult: { counts: { final: 1 } },
      };
    };

    const runtime = createTestRuntimeChannel(inboundRun);
    if (opts.durableQueue) {
      (runtime as Record<string, unknown>).state = {
        openChannelIngressQueue: () => opts.durableQueue!.queue,
      };
    }

    const { webhook, api } = registerCliqPluginForTest({
      config: createCliqTestConfig({
        clientId: "mock-client-id",
        clientSecret: MOCK_CLIENT_SECRET,
        botId: "mockbot",
        botName: "MockBot",
        refreshToken: MOCK_REFRESH_TOKEN,
        webhookSecret: MOCK_WEBHOOK_SECRET,
        apiBase: mockApi!.baseUrl,
        oauthBase: mockApi!.baseUrl,
        dmPolicy: "open",
        ackPolicy: opts.durableQueue ? "after_receive_record" : "after_dispatch",
        thinking: { mode: "placeholder" },
        streaming: { mode: "partial" },
        streamingMinEditIntervalMs: 0,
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

    async function postWebhook(payload: Record<string, unknown>) {
      const res = createMockServerResponse();
      await webhook.handler(
        createMockIncomingRequest("POST", payload, {
          "x-cliq-webhook-secret": MOCK_WEBHOOK_SECRET,
        }),
        res as unknown as never,
      );
      return res;
    }

    return { api, webhook, logs, dispatchedTexts, onErrorCalls, postWebhook };
  }

  function dmPayload(eventId: string, text: string, userId = "user-258"): Record<string, unknown> {
    return createDmDelugePayload({
      eventId,
      handler: "message",
      handlerSchema: "v6",
      message: text,
      user: { id: userId, name: "Test User" },
      chat: { id: `CT_dm_${userId}`, type: "single" },
    });
  }

  function mentionPayload(eventId: string, text: string, channel = "ops"): Record<string, unknown> {
    return createMentionDelugePayload({
      eventId,
      handler: "mention",
      handlerSchema: "v6",
      message: `@MockBot ${text}`,
      user: { id: "user-258", name: "Test User" },
      chat: { id: `CT_chan_${channel}`, type: "channel", channel_unique_name: channel },
      channel: { unique_name: channel, name: channel },
      mentions: [{ id: "mockbot", name: "MockBot", type: "bot" }],
    });
  }

  // -------------------------------------------------------------------------
  // 1. Health — send 200 -> edits 204 on one messageId (live Mara/Franzi path)
  // -------------------------------------------------------------------------

  describe("1. healthy lifecycle (send 200 -> edits 204 on one messageId)", () => {
    it("DM partial streaming updates one messageId via 204 edits and handles the next inbound normally", async () => {
      const answer1 = "Healthy DM final answer one — UNIQUE_BODY_H1";
      const answer2 = "Healthy DM final answer two — UNIQUE_BODY_H2";
      const { postWebhook, logs, dispatchedTexts } = setupPluginHarness({
        turnPlans: [
          { partials: [answer1.slice(0, 18)], finalText: answer1 },
          { partials: [answer2.slice(0, 18)], finalText: answer2 },
        ],
      });

      const res1 = await postWebhook(dmPayload("evt-h1", "FIRST_HEALTH_PROMPT"));
      expect(res1.statusCode).toBe(200);
      expect(JSON.parse(res1.body)).toEqual({ status: "received" });

      // Turn 1: exactly one POST (placeholder -> 200) and 204 edits on that single messageId.
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      const turn1Edits = mockApi!.requests.filter((r) => r.op === "edit");
      expect(turn1Sends).toHaveLength(1);
      expect(turn1Sends[0]!.status).toBe(200);
      expect(turn1Edits.length).toBeGreaterThanOrEqual(2);
      expect(turn1Edits.every((e) => e.status === 204)).toBe(true);
      expect(turn1Edits.every((e) => e.messageId === turn1Sends[0]!.messageId)).toBe(true);
      expect(mockApi!.messages.get(turn1Sends[0]!.messageId!)?.currentText).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:"))).toBe(false);
      expect(logs.filter((l) => l.level === "error")).toHaveLength(0);

      // (c) Next inbound message on the same DM lane is handled normally.
      const res2 = await postWebhook(dmPayload("evt-h2", "SECOND_HEALTH_PROMPT"));
      expect(res2.statusCode).toBe(200);
      expect(dispatchedTexts).toEqual(["FIRST_HEALTH_PROMPT", "SECOND_HEALTH_PROMPT"]);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(2);
      expect(mockApi!.messages.get(allSends[1]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2, "FIRST_HEALTH_PROMPT", "SECOND_HEALTH_PROMPT"]);
    });

    it("DM progress mode carries placeholder -> progress -> final on one messageId via 204 edits", async () => {
      const answer1 = "Progress mode final answer — UNIQUE_BODY_HP1";
      const answer2 = "Follow-up after progress mode — UNIQUE_BODY_HP2";
      const { postWebhook, logs } = setupPluginHarness({
        configExtra: { streaming: { mode: "progress" } },
        turnPlans: [
          {
            progressTools: [{ toolName: "web_search" }],
            progressPreamble: "Checking documentation",
            progressPlan: [{ step: "Read docs", status: "in_progress" }],
            finalText: answer1,
          },
          { finalText: answer2 },
        ],
      });

      const res1 = await postWebhook(dmPayload("evt-hp1", "PROGRESS_PROMPT_1"));
      expect(res1.statusCode).toBe(200);
      const sendsAfter1 = mockApi!.requests.filter((r) => r.op === "send");
      const editsAfter1 = mockApi!.requests.filter((r) => r.op === "edit");
      expect(sendsAfter1).toHaveLength(1);
      // One progress edit + one final edit on the exact same messageId.
      expect(editsAfter1.length).toBeGreaterThanOrEqual(2);
      expect(editsAfter1.every((e) => e.status === 204 && e.messageId === sendsAfter1[0]!.messageId)).toBe(true);
      expect(mockApi!.messages.get(sendsAfter1[0]!.messageId!)?.currentText).toBe(answer1);

      const res2 = await postWebhook(dmPayload("evt-hp2", "PROGRESS_PROMPT_2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(2);
      expect(mockApi!.messages.get(allSends[1]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("group channel mention sends 200 then edits 204 using the inbound chatId and handles the next mention", async () => {
      const answer1 = "Channel healthy reply 1 — UNIQUE_CHAN_1";
      const answer2 = "Channel healthy reply 2 — UNIQUE_CHAN_2";
      const { postWebhook, logs } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(mentionPayload("evt-ch1", "CHANNEL_PROMPT_1"));
      expect(res1.statusCode).toBe(200);
      const res2 = await postWebhook(mentionPayload("evt-ch2", "CHANNEL_PROMPT_2"));
      expect(res2.statusCode).toBe(200);

      const sends = mockApi!.requests.filter((r) => r.op === "send");
      const edits = mockApi!.requests.filter((r) => r.op === "edit");
      expect(sends).toHaveLength(2);
      expect(sends.every((s) => s.channel === "ops" && s.status === 200)).toBe(true);
      expect(edits).toHaveLength(2);
      expect(edits.every((e) => e.status === 204 && e.chatId === "CT_chan_ops")).toBe(true);
      expect(mockApi!.messages.get(sends[0]!.messageId!)?.currentText).toBe(answer1);
      expect(mockApi!.messages.get(sends[1]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });
  });

  // -------------------------------------------------------------------------
  // 2. HTTP 400 on edit & send
  // -------------------------------------------------------------------------

  describe("2. HTTP 400 on edit and send", () => {
    it("HTTP 400 on final edit falls back to a normal final message (DM) and handles the next inbound normally", async () => {
      const answer1 = "Final reply after 400 edit — UNIQUE_400_E1";
      const answer2 = "Next healthy reply after 400 edit — UNIQUE_400_E2";
      mockApi!.setEditPlan([{ kind: "http", status: 400 }]);

      const { postWebhook, logs, dispatchedTexts } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-400-e1", "PROMPT_400_E1"));
      expect(res1.statusCode).toBe(200);

      // (a) No silent loss & (b) normal final message sent after edit 400:
      // 1st send = placeholder, 1st edit = 400 (not retried), delete cleanup attempted,
      // 2nd send = fresh normal final message with answer1.
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      const turn1Edits = mockApi!.requests.filter((r) => r.op === "edit");
      const turn1Deletes = mockApi!.requests.filter((r) => r.op === "delete");
      expect(turn1Edits).toHaveLength(1);
      expect(turn1Edits[0]!.status).toBe(400);
      expect(turn1Deletes).toHaveLength(1);
      expect(turn1Sends).toHaveLength(2);
      expect(turn1Sends[1]!.status).toBe(200);
      expect(turn1Sends[1]!.text).toBe(answer1);

      expect(logs.some((l) => l.msg.includes("[cliq] edit non-2xx: status=400"))).toBe(true);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("reason=edit_failed") && l.msg.includes("code=HTTP_400"))).toBe(true);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("state=accepted"))).toBe(true);

      // (c) Next inbound message is handled normally (placeholder 200 -> edit 204).
      const res2 = await postWebhook(dmPayload("evt-400-e2", "PROMPT_400_E2"));
      expect(res2.statusCode).toBe(200);
      expect(dispatchedTexts).toEqual(["PROMPT_400_E1", "PROMPT_400_E2"]);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      const allEdits = mockApi!.requests.filter((r) => r.op === "edit");
      expect(allSends).toHaveLength(3);
      expect(allEdits).toHaveLength(2);
      expect(allEdits[1]!.status).toBe(204);
      expect(mockApi!.messages.get(allSends[2]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2, "PROMPT_400_E1", "PROMPT_400_E2"]);
    });

    it("HTTP 400 on progress edit and final edit still delivers a normal final message (progress mode)", async () => {
      const answer1 = "Progress mode fallback after 400 edits — UNIQUE_400_PR1";
      const answer2 = "Next healthy progress turn — UNIQUE_400_PR2";
      // All edits during turn 1 fail with 400; restore health before turn 2.
      mockApi!.setEditPlan([{ kind: "http", status: 400 }], { repeatLast: true });

      const { postWebhook, logs } = setupPluginHarness({
        configExtra: { streaming: { mode: "progress" } },
        turnPlans: [
          {
            progressTools: [{ toolName: "web_search" }],
            progressPreamble: "Checking documentation",
            progressPlan: [{ step: "Read docs", status: "in_progress" }],
            finalText: answer1,
          },
          {
            progressTools: [{ toolName: "web_search" }],
            progressPreamble: "Checking follow-up",
            progressPlan: [{ step: "Read follow-up", status: "in_progress" }],
            finalText: answer2,
          },
        ],
      });

      const res1 = await postWebhook(dmPayload("evt-400-pr1", "PROMPT_400_PR1"));
      expect(res1.statusCode).toBe(200);
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      const turn1Edits = mockApi!.requests.filter((r) => r.op === "edit");
      expect(turn1Edits.length).toBeGreaterThanOrEqual(2);
      expect(turn1Edits.every((e) => e.status === 400)).toBe(true);
      expect(turn1Sends).toHaveLength(2);
      expect(turn1Sends[1]!.status).toBe(200);
      expect(turn1Sends[1]!.text).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("state=accepted"))).toBe(true);

      mockApi!.resetFaults();
      const res2 = await postWebhook(dmPayload("evt-400-pr2", "PROMPT_400_PR2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(3);
      expect(mockApi!.messages.get(allSends[2]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("HTTP 400 on channel mention edit falls back to a fresh channel POST and handles the next mention", async () => {
      const answer1 = "Channel fallback answer after 400 — UNIQUE_CH400_1";
      const answer2 = "Channel next healthy answer — UNIQUE_CH400_2";
      mockApi!.setEditPlan([{ kind: "http", status: 400 }]);

      const { postWebhook, logs } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(mentionPayload("evt-ch400-1", "CH400_PROMPT_1"));
      expect(res1.statusCode).toBe(200);
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      expect(turn1Sends).toHaveLength(2);
      expect(turn1Sends[1]!.channel).toBe("ops");
      expect(turn1Sends[1]!.text).toBe(answer1);

      const res2 = await postWebhook(mentionPayload("evt-ch400-2", "CH400_PROMPT_2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(3);
      expect(mockApi!.messages.get(allSends[2]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("HTTP 400 on placeholder send does not lose the turn: final reply sends cleanly and next inbound works", async () => {
      const answer1 = "Final reply after 400 placeholder — UNIQUE_400_P1";
      const answer2 = "Next healthy reply — UNIQUE_400_P2";
      // Only the placeholder POST fails with 400; final reply POST succeeds.
      mockApi!.setSendPlan([{ kind: "http", status: 400 }]);

      const { postWebhook, logs } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-400-p1", "PROMPT_400_P1"));
      expect(res1.statusCode).toBe(200);
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      expect(turn1Sends).toHaveLength(2);
      expect(turn1Sends[0]!.status).toBe(400);
      expect(turn1Sends[1]!.status).toBe(200);
      expect(turn1Sends[1]!.text).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("thinking-placeholder"))).toBe(true);

      const res2 = await postWebhook(dmPayload("evt-400-p2", "PROMPT_400_P2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(3);
      expect(mockApi!.messages.get(allSends[2]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("HTTP 400 on final send never silently succeeds: returns 500, logs error, releases dedupe, and handles next inbound", async () => {
      const answer1 = "Rejected final reply — UNIQUE_400_S1";
      const answer2 = "Healthy reply after 400 send — UNIQUE_400_S2";
      // Disable placeholder so the very first send is the final reply.
      mockApi!.setSendPlan([{ kind: "http", status: 400, body: { message: "invalid userids" } }]);

      const { postWebhook, logs, onErrorCalls, dispatchedTexts } = setupPluginHarness({
        configExtra: { thinking: { mode: "off" } },
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-400-s1", "PROMPT_400_S1"));
      // (a) No silent loss: webhook answers 500 (never silent 200) + error logged.
      expect(res1.statusCode).toBe(500);
      expect(res1.body).toBe("dispatch failed");
      expect(onErrorCalls).toHaveLength(1);
      expect(logs.some((l) => l.level === "error" && l.msg.includes("[cliq] send failed:") && l.msg.includes("status=400"))).toBe(true);
      expect(logs.some((l) => l.level === "error" && l.msg.includes("[cliq] inbound dispatch failed:"))).toBe(true);
      // 400 is non-retryable -> exactly 1 send attempt.
      expect(mockApi!.requests.filter((r) => r.op === "send")).toHaveLength(1);

      // (c) Next inbound message is handled normally once API accepts sends.
      const res2 = await postWebhook(dmPayload("evt-400-s2", "PROMPT_400_S2"));
      expect(res2.statusCode).toBe(200);
      expect(dispatchedTexts).toEqual(["PROMPT_400_S1", "PROMPT_400_S2"]);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(2);
      expect(allSends[1]!.status).toBe(200);
      expect(allSends[1]!.text).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2, "PROMPT_400_S1", "PROMPT_400_S2"]);
    });
  });

  // -------------------------------------------------------------------------
  // 3. HTTP 503 on edit & send
  // -------------------------------------------------------------------------

  describe("3. HTTP 503 on edit and send", () => {
    it("transient HTTP 503 on edit recovers on retry (same messageId, 204) and handles next inbound normally", async () => {
      const answer1 = "Recovered after transient 503 edit — UNIQUE_503_ET1";
      const answer2 = "Next healthy reply — UNIQUE_503_ET2";
      mockApi!.setEditPlan([
        { kind: "http", status: 503, retryAfter: "0" },
        { kind: "ok" },
      ]);

      const { postWebhook, logs } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-503-et1", "PROMPT_503_ET1"));
      expect(res1.statusCode).toBe(200);

      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      const turn1Edits = mockApi!.requests.filter((r) => r.op === "edit");
      expect(turn1Sends).toHaveLength(1);
      expect(turn1Edits.map((e) => e.status)).toEqual([503, 204]);
      expect(mockApi!.messages.get(turn1Sends[0]!.messageId!)?.currentText).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] edit http retry:") && l.msg.includes("code=HTTP_503"))).toBe(true);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:"))).toBe(false);

      const res2 = await postWebhook(dmPayload("evt-503-et2", "PROMPT_503_ET2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(2);
      expect(mockApi!.messages.get(allSends[1]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("sustained HTTP 503 on edit exhausts retries, sends a normal final message, and handles next inbound normally", async () => {
      const answer1 = "Fallback final answer after 503 edit — UNIQUE_503_ES1";
      const answer2 = "Next healthy answer after 503 edit — UNIQUE_503_ES2";
      // All 3 edit attempts on turn 1 return 503; turn 2 edits succeed.
      mockApi!.setEditPlan([
        { kind: "http", status: 503, retryAfter: "0" },
        { kind: "http", status: 503, retryAfter: "0" },
        { kind: "http", status: 503, retryAfter: "0" },
      ]);

      const { postWebhook, logs } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-503-es1", "PROMPT_503_ES1"));
      expect(res1.statusCode).toBe(200);

      // (a) No silent loss & (b) normal final message sent after 3 failed 503 edit attempts.
      const turn1Edits = mockApi!.requests.filter((r) => r.op === "edit");
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      expect(turn1Edits.map((e) => e.status)).toEqual([503, 503, 503]);
      expect(turn1Sends).toHaveLength(2);
      expect(turn1Sends[1]!.status).toBe(200);
      expect(turn1Sends[1]!.text).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] edit http exhausted:") && l.msg.includes("attempt=3/3") && l.msg.includes("code=HTTP_503"))).toBe(true);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("reason=edit_failed") && l.msg.includes("code=HTTP_503"))).toBe(true);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("state=accepted"))).toBe(true);

      // (c) Next inbound message is handled normally.
      const res2 = await postWebhook(dmPayload("evt-503-es2", "PROMPT_503_ES2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      const allEdits = mockApi!.requests.filter((r) => r.op === "edit");
      expect(allSends).toHaveLength(3);
      expect(allEdits.at(-1)?.status).toBe(204);
      expect(mockApi!.messages.get(allSends[2]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("transient HTTP 503 on send recovers on retry with zero loss and handles next inbound normally", async () => {
      const answer1 = "Delivered after transient 503 send — UNIQUE_503_ST1";
      const answer2 = "Next healthy send — UNIQUE_503_ST2";
      mockApi!.setSendPlan([
        { kind: "http", status: 503, retryAfter: "0" },
        { kind: "ok" },
      ]);

      const { postWebhook, logs } = setupPluginHarness({
        configExtra: { thinking: { mode: "off" } },
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-503-st1", "PROMPT_503_ST1"));
      expect(res1.statusCode).toBe(200);
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      expect(turn1Sends.map((s) => s.status)).toEqual([503, 200]);
      expect(turn1Sends[1]!.text).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] send http retry:") && l.msg.includes("attempt=1/3") && l.msg.includes("code=HTTP_503"))).toBe(true);

      const res2 = await postWebhook(dmPayload("evt-503-st2", "PROMPT_503_ST2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(3);
      expect(allSends[2]!.text).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("sustained HTTP 503 on final send exhausts retries without silent loss (500 + dedupe release) and handles next inbound", async () => {
      const answer1 = "Unsent during 503 outage — UNIQUE_503_SS1";
      const answer2 = "Delivered after 503 outage — UNIQUE_503_SS2";
      mockApi!.setSendPlan([
        { kind: "http", status: 503, retryAfter: "0" },
        { kind: "http", status: 503, retryAfter: "0" },
        { kind: "http", status: 503, retryAfter: "0" },
      ]);

      const { postWebhook, logs, onErrorCalls } = setupPluginHarness({
        configExtra: { thinking: { mode: "off" } },
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-503-ss1", "PROMPT_503_SS1"));
      expect(res1.statusCode).toBe(500);
      expect(res1.body).toBe("dispatch failed");
      expect(onErrorCalls).toHaveLength(1);
      expect(mockApi!.requests.filter((r) => r.op === "send").map((s) => s.status)).toEqual([503, 503, 503]);
      expect(logs.some((l) => l.level === "error" && l.msg.includes("[cliq] send http exhausted:") && l.msg.includes("attempt=3/3") && l.msg.includes("code=HTTP_503"))).toBe(true);

      // (c) Next inbound message once Cliq API is healthy again succeeds normally.
      const res2 = await postWebhook(dmPayload("evt-503-ss2", "PROMPT_503_SS2"));
      expect(res2.statusCode).toBe(200);
      const okSends = mockApi!.requests.filter((r) => r.op === "send" && r.status === 200);
      expect(okSends).toHaveLength(1);
      expect(okSends[0]!.text).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Timeout on edit & send (mock server stalls; real loopback request times out)
  // -------------------------------------------------------------------------

  describe("4. timeout on edit and send", () => {
    it("transient timeout on edit recovers on retry (same messageId, 204) and handles next inbound normally", async () => {
      const answer1 = "Recovered after transient edit timeout — UNIQUE_TO_ET1";
      const answer2 = "Next healthy reply after edit timeout — UNIQUE_TO_ET2";
      mockApi!.setEditPlan([{ kind: "timeout" }, { kind: "ok" }]);

      const { postWebhook, logs } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-to-et1", "PROMPT_TO_ET1"));
      expect(res1.statusCode).toBe(200);
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      const turn1Edits = mockApi!.requests.filter((r) => r.op === "edit");
      expect(turn1Sends).toHaveLength(1);
      expect(turn1Edits.map((e) => e.fault)).toEqual(["timeout", "ok"]);
      expect(turn1Edits[1]!.status).toBe(204);
      expect(mockApi!.messages.get(turn1Sends[0]!.messageId!)?.currentText).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] edit transport retry:") && l.msg.includes("code=UND_ERR_HEADERS_TIMEOUT"))).toBe(true);

      const res2 = await postWebhook(dmPayload("evt-to-et2", "PROMPT_TO_ET2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(2);
      expect(mockApi!.messages.get(allSends[1]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("sustained timeout on edit exhausts retries, sends a normal final message, and handles next inbound normally", async () => {
      const answer1 = "Fallback final answer after edit timeout — UNIQUE_TO_ES1";
      const answer2 = "Next healthy answer after edit timeout — UNIQUE_TO_ES2";
      mockApi!.setEditPlan([{ kind: "timeout" }, { kind: "timeout" }, { kind: "timeout" }]);

      const { postWebhook, logs } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-to-es1", "PROMPT_TO_ES1"));
      expect(res1.statusCode).toBe(200);

      // (a) No silent loss & (b) normal final message sent after 3 timed-out edit attempts.
      const turn1Edits = mockApi!.requests.filter((r) => r.op === "edit");
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      expect(turn1Edits.map((e) => e.fault)).toEqual(["timeout", "timeout", "timeout"]);
      expect(turn1Sends).toHaveLength(2);
      expect(turn1Sends[1]!.status).toBe(200);
      expect(turn1Sends[1]!.text).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] edit transport exhausted:") && l.msg.includes("attempt=3/3") && l.msg.includes("code=UND_ERR_HEADERS_TIMEOUT"))).toBe(true);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("reason=edit_failed") && l.msg.includes("code=UND_ERR_HEADERS_TIMEOUT"))).toBe(true);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("state=accepted"))).toBe(true);

      // (c) Next inbound message is handled normally.
      const res2 = await postWebhook(dmPayload("evt-to-es2", "PROMPT_TO_ES2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      const allEdits = mockApi!.requests.filter((r) => r.op === "edit");
      expect(allSends).toHaveLength(3);
      expect(allEdits.at(-1)?.status).toBe(204);
      expect(mockApi!.messages.get(allSends[2]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("DOMException TimeoutError on edit still falls back to a normal final message and handles next inbound", async () => {
      // Switch timeout style to raw AbortSignal TimeoutError (non-retryable transport error).
      restoreFetch?.();
      restoreFetch = installMockFetchTimeout(mockApi!.baseUrl, {
        timeoutMs: 60,
        errorStyle: "dom_timeout_error",
      });

      const answer1 = "Fallback final after DOM TimeoutError — UNIQUE_DOMTO_1";
      const answer2 = "Next healthy after DOM TimeoutError — UNIQUE_DOMTO_2";
      mockApi!.setEditPlan([{ kind: "timeout" }]);

      const { postWebhook, logs } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-domto-1", "PROMPT_DOMTO_1"));
      expect(res1.statusCode).toBe(200);
      const turn1Edits = mockApi!.requests.filter((r) => r.op === "edit");
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      expect(turn1Edits).toHaveLength(1);
      expect(turn1Edits[0]!.fault).toBe("timeout");
      expect(turn1Sends).toHaveLength(2);
      expect(turn1Sends[1]!.text).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("state=accepted"))).toBe(true);

      const res2 = await postWebhook(dmPayload("evt-domto-2", "PROMPT_DOMTO_2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(3);
      expect(mockApi!.messages.get(allSends[2]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("transient timeout on send recovers on retry and handles next inbound normally", async () => {
      const answer1 = "Delivered after transient send timeout — UNIQUE_TO_ST1";
      const answer2 = "Next healthy send after timeout — UNIQUE_TO_ST2";
      mockApi!.setSendPlan([{ kind: "timeout" }, { kind: "ok" }]);

      const { postWebhook, logs } = setupPluginHarness({
        configExtra: { thinking: { mode: "off" } },
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-to-st1", "PROMPT_TO_ST1"));
      expect(res1.statusCode).toBe(200);
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      expect(turn1Sends.map((s) => s.fault)).toEqual(["timeout", "ok"]);
      expect(turn1Sends[1]!.text).toBe(answer1);
      expect(logs.some((l) => l.msg.includes("[cliq] send transport retry:") && l.msg.includes("attempt=1/2") && l.msg.includes("code=UND_ERR_HEADERS_TIMEOUT"))).toBe(true);

      const res2 = await postWebhook(dmPayload("evt-to-st2", "PROMPT_TO_ST2"));
      expect(res2.statusCode).toBe(200);
      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(3);
      expect(allSends[2]!.text).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("sustained timeout on final send exhausts the bounded 2-attempt budget without silent loss and handles next inbound", async () => {
      const answer1 = "Unsent during send timeout — UNIQUE_TO_SS1";
      const answer2 = "Delivered after send timeout — UNIQUE_TO_SS2";
      mockApi!.setSendPlan([{ kind: "timeout" }, { kind: "timeout" }]);

      const { postWebhook, logs, onErrorCalls } = setupPluginHarness({
        configExtra: { thinking: { mode: "off" } },
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-to-ss1", "PROMPT_TO_SS1"));
      // (a) No silent loss: bounded 2 attempts for ambiguous non-idempotent send, HTTP 500 returned.
      expect(res1.statusCode).toBe(500);
      expect(res1.body).toBe("dispatch failed");
      expect(onErrorCalls).toHaveLength(1);
      expect(mockApi!.requests.filter((r) => r.op === "send").map((s) => s.fault)).toEqual([
        "timeout",
        "timeout",
      ]);
      expect(
        logs.some(
          (l) =>
            l.level === "error" &&
            l.msg.includes("[cliq] send transport exhausted:") &&
            l.msg.includes("attempt=2/2") &&
            l.msg.includes("code=UND_ERR_HEADERS_TIMEOUT") &&
            l.msg.includes("delivery=ambiguous"),
        ),
      ).toBe(true);

      // (c) Next inbound message once Cliq API is healthy again is handled normally.
      const res2 = await postWebhook(dmPayload("evt-to-ss2", "PROMPT_TO_SS2"));
      expect(res2.statusCode).toBe(200);
      const okSends = mockApi!.requests.filter((r) => r.op === "send" && r.status === 200);
      expect(okSends).toHaveLength(1);
      expect(okSends[0]!.text).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("surfaces failure without silent loss when edit fails AND fallback final send also fails, then handles next inbound", async () => {
      const answer1 = "Lost-during-full-outage answer — UNIQUE_BOTH_1";
      const answer2 = "Healthy reply after full outage — UNIQUE_BOTH_2";
      // Placeholder POST succeeds (200), then edit times out (3x) AND fallback final POST fails (503 x3).
      mockApi!.setEditPlan([{ kind: "timeout" }, { kind: "timeout" }, { kind: "timeout" }]);
      mockApi!.setSendPlan([
        { kind: "ok" }, // placeholder
        { kind: "http", status: 503, retryAfter: "0" }, // fallback send attempt 1
        { kind: "http", status: 503, retryAfter: "0" }, // fallback send attempt 2
        { kind: "http", status: 503, retryAfter: "0" }, // fallback send attempt 3
      ]);

      const { postWebhook, logs, onErrorCalls } = setupPluginHarness({
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const res1 = await postWebhook(dmPayload("evt-both-1", "PROMPT_BOTH_1"));
      // (a) No silent loss: fallback logs state=failed, onError fires, webhook returns HTTP 500.
      expect(res1.statusCode).toBe(500);
      expect(res1.body).toBe("dispatch failed");
      expect(onErrorCalls).toHaveLength(1);
      expect(logs.some((l) => l.msg.includes("[cliq] fallback:") && l.msg.includes("state=starting") && l.msg.includes("reason=edit_failed"))).toBe(true);
      expect(logs.some((l) => l.level === "error" && l.msg.includes("[cliq] fallback:") && l.msg.includes("state=failed") && l.msg.includes("code=HTTP_503"))).toBe(true);

      // (c) Once Cliq API recovers, the next inbound message is handled normally (200 send + 204 edit).
      mockApi!.resetFaults();
      const res2 = await postWebhook(dmPayload("evt-both-2", "PROMPT_BOTH_2"));
      expect(res2.statusCode).toBe(200);
      const okSends = mockApi!.requests.filter((r) => r.op === "send" && r.status === 200);
      const okEdits = mockApi!.requests.filter((r) => r.op === "edit" && r.status === 204);
      expect(okSends).toHaveLength(2); // turn 1 placeholder + turn 2 placeholder
      expect(okEdits).toHaveLength(1);
      expect(mockApi!.messages.get(okSends[1]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2, "PROMPT_BOTH_1", "PROMPT_BOTH_2"]);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Durable Core ingress queue mode (`after_receive_record`) under mock Cliq faults
  // -------------------------------------------------------------------------

  describe("5. durable Core ingress queue mode under mock Cliq API send/edit faults", () => {
    it("recovers edit 503 exhaustion via fallback send and completes both queued turns", async () => {
      const store = createTestIngressQueue();
      const answer1 = "Queue fallback answer after 503 edit — UNIQUE_Q_E1";
      const answer2 = "Queue next healthy answer — UNIQUE_Q_E2";
      mockApi!.setEditPlan([
        { kind: "http", status: 503, retryAfter: "0" },
        { kind: "http", status: 503, retryAfter: "0" },
        { kind: "http", status: 503, retryAfter: "0" },
      ]);

      const { postWebhook, logs } = setupPluginHarness({
        durableQueue: store,
        turnPlans: [{ finalText: answer1 }, { finalText: answer2 }],
      });

      const started = await getCliqIngressMonitorRegistry().startAccount("default", {});
      expect(started).toBe("started");

      const res1 = await postWebhook(dmPayload("evt-q-e1", "Q_PROMPT_E1"));
      expect(res1.statusCode).toBe(200);
      await vi.waitFor(() => expect(store.statusOf("evt:evt-q-e1")).toBe("completed"), {
        timeout: 5_000,
      });

      // Fallback final message landed after 3 failed 503 edits.
      const turn1Sends = mockApi!.requests.filter((r) => r.op === "send");
      expect(turn1Sends).toHaveLength(2);
      expect(turn1Sends[1]!.text).toBe(answer1);

      // Next inbound event admitted durably and handled normally.
      const res2 = await postWebhook(dmPayload("evt-q-e2", "Q_PROMPT_E2"));
      expect(res2.statusCode).toBe(200);
      await vi.waitFor(() => expect(store.statusOf("evt:evt-q-e2")).toBe("completed"), {
        timeout: 5_000,
      });

      const allSends = mockApi!.requests.filter((r) => r.op === "send");
      expect(allSends).toHaveLength(3);
      expect(mockApi!.messages.get(allSends[2]!.messageId!)?.currentText).toBe(answer2);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });

    it("never marks a queued event completed when final send exhausts timeouts; retries and delivers next inbound", async () => {
      const store = createTestIngressQueue();
      const answer1 = "Queue recovered after send timeout — UNIQUE_Q_S1";
      const answer2 = "Queue next message after recovery — UNIQUE_Q_S2";
      // First claim's 2 send attempts time out -> claim fails & releases for retry ->
      // second claim succeeds and delivers answer1.
      mockApi!.setSendPlan([
        { kind: "timeout" },
        { kind: "timeout" },
        { kind: "ok" },
      ]);

      const { postWebhook, logs } = setupPluginHarness({
        durableQueue: store,
        configExtra: { thinking: { mode: "off" } },
        turnPlans: [
          { finalText: answer1 }, // 1st claim attempt (times out)
          { finalText: answer1 }, // 2nd claim attempt (succeeds)
          { finalText: answer2 }, // next inbound message
        ],
      });

      const started = await getCliqIngressMonitorRegistry().startAccount("default", {});
      expect(started).toBe("started");

      const res1 = await postWebhook(dmPayload("evt-q-s1", "Q_PROMPT_S1"));
      expect(res1.statusCode).toBe(200);

      // Wait for durable retry recovery to complete evt-q-s1.
      await vi.waitFor(() => expect(store.statusOf("evt:evt-q-s1")).toBe("completed"), {
        timeout: 10_000,
      });

      const sendsAfter1 = mockApi!.requests.filter((r) => r.op === "send");
      expect(sendsAfter1.map((s) => s.fault)).toEqual(["timeout", "timeout", "ok"]);
      expect(sendsAfter1[2]!.text).toBe(answer1);
      expect(store.rows.get("evt:evt-q-s1")?.attempts).toBeGreaterThanOrEqual(1);

      // Next inbound message is admitted and delivered normally.
      const res2 = await postWebhook(dmPayload("evt-q-s2", "Q_PROMPT_S2"));
      expect(res2.statusCode).toBe(200);
      await vi.waitFor(() => expect(store.statusOf("evt:evt-q-s2")).toBe("completed"), {
        timeout: 5_000,
      });

      const allOkSends = mockApi!.requests.filter((r) => r.op === "send" && r.status === 200);
      expect(allOkSends.map((s) => s.text)).toEqual([answer1, answer2]);
      expectNoSecretOrTextLeaks(logs, [answer1, answer2]);
    });
  });
});
