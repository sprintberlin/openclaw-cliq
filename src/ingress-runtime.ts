/**
 * Durable Core ingress for the Cliq webhook channel (issue #261).
 *
 * Adopts OpenClaw Core's public channel-ingress queue + monitor so an
 * inbound Cliq event is durably recorded BEFORE the webhook HTTP 200 is
 * written, and dispatch happens through `createChannelIngressMonitor`
 * with the turn-adoption lifecycle threaded into the existing reply
 * options.
 *
 * Module boundaries:
 *   - This file owns the monitor registry, the versioned secret-free
 *     payload codec, and the account lifecycle (create/start/stop).
 *   - `index.ts` (the HTTP route) only calls `admitCliqEvent` after the
 *     accept gates; before monitor readiness with a durable surface it
 *     answers `503`, never an unsafe ack-first dispatch.
 *   - `src/gateway.ts` owns monitor start/stop through the account
 *     lifecycle (`startAccount` / `stopAccount`).
 *   - `src/inbound.ts` receives the lifecycle through its optional
 *     `turnAdoptionLifecycle` parameter, so the reply pipeline is unchanged.
 *
 * SDK import policy: `createChannelIngressMonitor`,
 * `bindIngressLifecycleToReplyOptions` and `createChannelIngressError` are
 * static named imports from `openclaw/plugin-sdk/channel-outbound` — the
 * only public subpath that exports all three on EVERY supported OpenClaw
 * version (2026.8.2 / 2026.9.3 / 2026.9.8 / 2026.10.2). 2026.10.2 dropped
 * the `openclaw/plugin-sdk/channel-message` alias the issue text named
 * (CHANGELOG #302), so importing there would fail `check:sdk-compat`.
 *
 * Fallback contract: when the runtime exposes no
 * `runtime.state.openChannelIngressQueue` (unauthorized/path install), the
 * webhook keeps the pre-queue behaviour and this registry logs ONE
 * actionable diagnostic per process. There is no Cliq-local queue, no
 * retry loop, and no startup crash on that path.
 */

import { existsSync, writeFileSync } from "node:fs";
import {
  bindIngressLifecycleToReplyOptions,
  createChannelIngressError,
  createChannelIngressMonitor,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
  type ChannelIngressQueueClaim,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  CLIQ_DEFAULT_ACCOUNT_ID,
  resolveCliqConfig,
  type ResolvedCliqAccount,
} from "./client.js";
import {
  createCliqInboundDebouncer,
  resolveCliqInboundDebounceMs,
  shouldDebounceCliqInbound,
  type CliqInboundDebouncer,
} from "./inbound-debounce.js";
import { formatCliqInboundSkip } from "./inbound-outcome.js";
import type { CliqLogger } from "./logger.js";
import type { CliqRuntime, ParsedCliqInbound } from "./inbound.js";

const CLIQ_INGRESS_PAYLOAD_VERSION = 1;

/**
 * Inert unless `OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE` is set (only the
 * isolated gateway smoke sets it, issue #262). While set, a claimed event
 * writes `<file>.holding` and waits for `<file>` to appear BEFORE the turn
 * is dispatched, i.e. before durable adoption — the deterministic latch the
 * kill-restart proof needs. There is no endpoint and no behaviour change
 * without the variable.
 */
async function holdDispatchForSmoke(
  messageId: string,
  signal?: AbortSignal,
): Promise<void> {
  const holdFile = process.env.OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE?.trim();
  if (!holdFile) return;
  writeFileSync(`${holdFile}.holding`, `${process.pid} ${messageId}\n`);
  while (!existsSync(holdFile)) {
    if (signal?.aborted) throw new Error("cliq ingress dispatch hold aborted");
    await new Promise((resolveWait) => {
      const timer = setTimeout(resolveWait, 50);
      timer.unref?.();
    });
  }
}

/**
 * Stable identity extracted from a parsed Cliq inbound by the monitor's
 * `inspect` callback (`eventId` = parsed `messageId`, `laneKey` =
 * conversation).
 */
export interface CliqIngressFacts {
  eventId: string;
  laneKey: string;
}

/** Build the lane key from the conversation context. */
export function resolveCliqIngressLaneKey(parsed: ParsedCliqInbound): string {
  if (parsed.isGroup) {
    return `cliq:group:${parsed.channelUniqueName ?? parsed.channelId ?? parsed.chatId}`;
  }
  // DMs lane on a stable (sender, chat) tuple so parallel conversations
  // serialize per conversation instead of globally.
  return `cliq:dm:${parsed.chatId || "chat"}:${parsed.senderId || "anon"}`;
}

const CLIQ_SYNTHETIC_ID_PREFIX = "syn:";

export function hasStableCliqIngressIdentity(parsed: ParsedCliqInbound): boolean {
  const eventId = parsed.messageId?.trim() || "";
  return eventId.length > 0 && !eventId.startsWith(CLIQ_SYNTHETIC_ID_PREFIX);
}

/**
 * Extract the queue identity for one parsed Cliq inbound. Returns `null`
 * when there is nothing stable to key on — the monitor then reports the
 * admission as "ignored" and the route falls back to the pre-queue path.
 */
export function resolveCliqIngressFacts(
  parsed: ParsedCliqInbound,
): CliqIngressFacts | null {
  if (!hasStableCliqIngressIdentity(parsed)) return null;
  return { eventId: parsed.messageId.trim(), laneKey: resolveCliqIngressLaneKey(parsed) };
}

/** Stored payload shape for `storage: "raw-event"` (Core wraps the body). */
export interface CliqIngressStoredPayload {
  version: number;
  rawEvent: string;
}

/**
 * Versioned, secret-free codec for {@link ParsedCliqInbound}.
 *
 * - `version` is the durable-record discriminator; a row written by a
 *   future/foreign schema is rejected through `createClaimError`
 *   ("invalid-version") and dead-letters as non-retryable instead of
 *   looping.
 * - The body is the parsed inbound deep-cloned through JSON with
 *   `Uint8Array` attachment bytes encoded as base64 (multipart deliveries
 *   forward raw file bytes; the agent turn needs them after a restart
 *   re-dispatch). `undefined` fields drop out naturally — every remaining
 *   field is protocol metadata or user text, no secrets: the webhook
 *   secret, OAuth tokens, and client credentials live on the account
 *   config, never on the parsed inbound.
 * - `identity-mismatch` is produced by the Core monitor itself when
 *   `inspect` on the claim path disagrees with the recorded id/lane; our
 *   `createClaimError` supplies the error for both kinds.
 */
const CliqIngressPayloadError = createChannelIngressError(
  "CliqIngressPayloadError",
  { withReason: true },
);

const BYTES_MARKER = "__cliqB64";

function bytesReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { [BYTES_MARKER]: Buffer.from(value).toString("base64") };
  }
  return value;
}

function bytesReviver(_key: string, value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)[BYTES_MARKER] === "string"
  ) {
    const base64 = (value as Record<string, string>)[BYTES_MARKER]!;
    return new Uint8Array(Buffer.from(base64, "base64"));
  }
  return value;
}

/** Serialize the parsed inbound into the durable queue body. */
export function serializeCliqIngressEvent(parsed: ParsedCliqInbound): string {
  return JSON.stringify(parsed, bytesReplacer);
}

/** Parse + revive a durable queue body. Throws the codec claim error on corruption. */
export function deserializeCliqIngressEvent(
  body: string,
  claim: ChannelIngressQueueClaim<CliqIngressStoredPayload, unknown>,
  createClaimError: CliqIngressCodec["createClaimError"],
): ParsedCliqInbound {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body, bytesReviver);
  } catch {
    throw createClaimError("invalid-version", claim);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof (parsed as ParsedCliqInbound).messageId !== "string" ||
    typeof (parsed as ParsedCliqInbound).text !== "string" ||
    typeof (parsed as ParsedCliqInbound).chatId !== "string"
  ) {
    throw createClaimError("invalid-version", claim);
  }
  const candidate = parsed as ParsedCliqInbound;
  if (candidate.messageId !== claim.id) {
    throw createClaimError("identity-mismatch", claim);
  }
  return {
    ...candidate,
    attachments: Array.isArray(candidate.attachments) ? candidate.attachments : [],
    mentionIds: Array.isArray(candidate.mentionIds) ? candidate.mentionIds : [],
  };
}

/**
 * Core reports that a replayed turn's stable idempotency key belongs to an
 * accepted pending input whose request hash or run identity differs, and
 * raises it as a plain `Error` without a class or code. The classification is
 * anchored to the complete message because Core can change the surrounding
 * text, while the two sibling `Pending input …` custody errors remain
 * retryable. Dead-lettering this conflict stops an unrecoverable retry loop,
 * but it does not deliver the rejected replay; stable staging identity is
 * tracked separately in the roadmap.
 */
const INPUT_IDEMPOTENCY_CONFLICT =
  "pending input idempotency key conflicts with the accepted input";

function isInputIdempotencyConflict(error: Error): boolean {
  return error.message.trim().toLowerCase() === INPUT_IDEMPOTENCY_CONFLICT;
}

const CONSUMER_CLOSED_PATTERN = /\bconsumer is closed\b/i;

/**
 * True when an error (or any error in its `cause` chain) reports OpenClaw's
 * closed plugin consumer (`Plugin cliq consumer is closed`, issue #351).
 */
export function isCliqConsumerClosedError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const message =
      current instanceof Error
        ? current.message
        : typeof current === "string"
          ? current
          : "";
    if (message && CONSUMER_CLOSED_PATTERN.test(message)) return true;
    current = current instanceof Error ? current.cause : null;
  }
  return false;
}

/**
 * Non-retryable claim error factory used by the codec. Core's drain only
 * dead-letters these when the monitor passes
 * {@link resolveCliqIngressNonRetryableFailure} as `drain.resolveNonRetryableFailure`.
 */
export function resolveCliqIngressNonRetryableFailure(
  error: unknown,
): { reason: string; message: string } | null {
  const seen = new Set<unknown>();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof CliqIngressPayloadError) {
      return { reason: current.reason, message: current.message };
    }
    if (current instanceof Error && isInputIdempotencyConflict(current)) {
      return { reason: "input-idempotency-conflict", message: current.message };
    }
    current = current instanceof Error ? current.cause : null;
  }
  return null;
}

export function createCliqIngressClaimError(
  kind: "invalid-version" | "identity-mismatch",
  claim: ChannelIngressQueueClaim<CliqIngressStoredPayload, unknown>,
): Error {
  if (kind === "invalid-version") {
    return new CliqIngressPayloadError(
      kind,
      `cliq ingress payload at ${claim.id} is corrupt or has an unsupported payload version (expected ${CLIQ_INGRESS_PAYLOAD_VERSION}).`,
    );
  }
  return new CliqIngressPayloadError(
    kind,
    `cliq ingress identity changed after durable admission for ${claim.id}.`,
  );
}

export interface CliqIngressCodec {
  version: number;
  storage: "raw-event";
  serialize: (raw: CliqIngressRawEvent) => string;
  deserialize: (
    body: string,
    context: { claim: ChannelIngressQueueClaim<CliqIngressStoredPayload, unknown> },
  ) => CliqIngressRawEvent;
  createClaimError: (
    kind: "invalid-version" | "identity-mismatch",
    claim: ChannelIngressQueueClaim<CliqIngressStoredPayload, unknown>,
  ) => Error;
}

/** Build the monitor's versioned payload codec. */
export function createCliqIngressPayloadCodec(): CliqIngressCodec {
  return {
    version: CLIQ_INGRESS_PAYLOAD_VERSION,
    storage: "raw-event",
    serialize: (raw) => serializeCliqIngressEvent(raw.parsed),
    deserialize: (body, context) => ({
      parsed: deserializeCliqIngressEvent(
        body,
        context.claim,
        createCliqIngressClaimError,
      ),
      // Account + admission timestamp come from the durable record so a
      // post-restart re-dispatch keeps its original identity/ordering
      // instead of pretending to be a fresh request.
      accountId: context.claim.accountId,
      receivedAt: context.claim.receivedAt,
    }),
    createClaimError: createCliqIngressClaimError,
  };
}

/**
 * Raw event admitted through the monitor. `receivedAt` is the admission
 * timestamp so replays keep their original ordering.
 */
export interface CliqIngressRawEvent {
  parsed: ParsedCliqInbound;
  accountId: string;
  receivedAt: number;
}

/** Subset of the Core monitor's `admit` outcome the route reasons about. */
export type CliqIngressAdmitOutcome =
  | { kind: "ignored" }
  | {
      kind: "durable";
      queueResult:
        | { kind: "accepted"; duplicate: false; record: { id: string } }
        | { kind: "pending"; duplicate: true; record: { id: string } }
        | { kind: "claimed"; duplicate: true; record: { id: string } }
        | { kind: "completed"; duplicate: true; record: { id: string } }
        | {
            kind: "failed";
            duplicate: true;
            record: { id: string; message?: string };
          };
    };

/** Structural view of the Core monitor this plugin uses. */
export interface CliqIngressMonitor {
  admit: (raw: CliqIngressRawEvent) => Promise<CliqIngressAdmitOutcome>;
  start: () => void;
  stop: () => Promise<void>;
  waitForIdle: () => Promise<void>;
  isRunning: () => boolean;
  isStopped: () => boolean;
}

/** Turn-adoption lifecycle handed to `dispatchCliqInbound` via replyOptions. */
export type CliqTurnAdoptionLifecycle = ReturnType<
  typeof bindIngressLifecycleToReplyOptions
>["turnAdoptionLifecycle"];

/** Outcome the dispatch seam reports back to the Core drain. */
export type CliqDeliverOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: unknown };

/** Delivery seam: dispatch one admitted event with its adoption lifecycle. */
export type CliqIngressDeliverFn = (
  raw: CliqIngressRawEvent,
  turnAdoptionLifecycle: CliqTurnAdoptionLifecycle,
  accountAbortSignal?: AbortSignal,
) => Promise<CliqDeliverOutcome>;

/**
 * Process-wide delivery callback. Installed once from `registerFull` so
 * the monitor's drain seam dispatches through the plugin's existing
 * `dispatchCliqInbound` pipeline. The registry reads it when a monitor is
 * created; tests can override it per case.
 */
let deliveryCallback: CliqIngressDeliverFn | null = null;

/** Install the process-wide deliver callback (called once from registerFull). */
export function setCliqIngressDeliveryCallback(fn: CliqIngressDeliverFn): void {
  deliveryCallback = fn;
}

/** Test hook: clear the deliver callback. */
export function resetCliqIngressDeliveryCallbackForTest(): void {
  deliveryCallback = null;
}

function resolveDeliveryCallback(): CliqIngressDeliverFn {
  return (
    deliveryCallback ??
    (async () => ({
      kind: "failed",
      error: new Error(
        "cliq ingress delivery callback is not installed (registerFull has not run).",
      ),
    }))
  );
}

/**
 * Runtime surface for opening account-scoped ingress queues. Built from
 * `runtime.state.openChannelIngressQueue` — the real PluginRuntime field —
 * without `unknown` casts: {@link createCliqIngressRuntimeSurface} takes
 * the plugin's typed {@link CliqRuntime} slice.
 */
export interface CliqIngressRuntimeSurface {
  isAvailable(): boolean;
  openQueue(
    accountId: string,
  ):
    | ChannelIngressQueue<CliqIngressStoredPayload, unknown>
    | undefined;
}

/** Build the surface from the plugin runtime slice. */
export function createCliqIngressRuntimeSurface(
  runtime: CliqRuntime,
): CliqIngressRuntimeSurface {
  const opener = runtime.state?.openChannelIngressQueue;
  if (typeof opener !== "function") {
    return { isAvailable: () => false, openQueue: () => undefined };
  }
  return {
    isAvailable: () => true,
    openQueue: (accountId: string) => {
      try {
        return opener({ accountId });
      } catch {
        return undefined;
      }
    },
  };
}

/** Start result reported to the account lifecycle. */
export type CliqIngressStartResult =
  | "started"
  | "already-running"
  | "superseded"
  | "blocked"
  | "unavailable";

interface CliqIngressStartOptions {
  /** Overrides the process-wide deliver callback (tests). */
  deliver?: CliqIngressDeliverFn;
  abortSignal?: AbortSignal;
}

interface CliqIngressStopOptions {
  abortSignal?: AbortSignal;
}

type CliqIngressPhase =
  | "starting"
  | "active"
  | "unavailable"
  | "stopping"
  | "stopped"
  | "blocked";

interface CliqIngressAccountGeneration {
  lifecycleSignal: AbortSignal | undefined;
  controller: AbortController;
  phase: CliqIngressPhase;
  detach: () => void;
  closedConsumerFailures: number;
  startTask?: Promise<CliqIngressStartResult>;
  pendingOptions?: CliqIngressStartOptions;
  resume?: {
    promise: Promise<CliqIngressStartResult>;
    resolve: (result: Promise<CliqIngressStartResult>) => void;
  };
}

interface CliqIngressStopState {
  controller: AbortController;
  done: Promise<boolean>;
  attempts: number;
}

interface CliqIngressMonitorSlot {
  owner: CliqIngressAccountGeneration;
  monitor: CliqIngressMonitor;
  stop?: CliqIngressStopState;
}

type CliqIngressStopOutcome = "stopped" | "rejected" | "pending" | "cancelled";

/**
 * Account-keyed monitor registry shared by the gateway lifecycle and the
 * HTTP route.
 *
 * - The lifecycle calls `startAccount` (create + start + register) and
 *   `stopAccount` (stop + unregister).
 * - The route calls `admitEvent` only after `startAccount` succeeded; a
 *   request that arrives while a durable surface exists but no monitor is
 *   running gets `not_ready` and is answered `503`.
 * - A runtime without the durable queue surface gets `unavailable` and the
 *   route keeps the pre-queue behaviour (one diagnostic, no crash loop).
 * - A monitor stays registered until its `stop()` has resolved or it is
 *   proven stopped and idle; a replacement is never created before that.
 */
export class CliqIngressMonitorRegistry {
  private readonly monitors = new Map<string, CliqIngressMonitorSlot>();
  private readonly generations = new Map<string, CliqIngressAccountGeneration>();
  private readonly transitions = new Map<string, Promise<void>>();
  private loggedFallback = false;
  /** Bounded wait for a still-starting monitor before answering not_ready. */
  private readyWaitMs = 5000;
  private stopWaitMs = 3000;
  private stopRetryBaseMs = 200;
  private stopRetryMaxMs = 5000;
  /**
   * Exponential backoff + circuit breaker for repeated `consumer is closed`
   * failures on ingress drain (issue #351). Strictly slower than a tight
   * 500 ms loop and aborts a wedged generation after a bounded number of
   * consecutive closed-consumer failures while leaving queued rows intact
   * for the next healthy generation.
   */
  private consumerClosedBackoffBaseMs = 1_000;
  private consumerClosedBackoffMaxMs = 30_000;
  private consumerClosedMaxAttempts = 5;

  /** Override the readiness wait (tests; 0 disables waiting). */
  setReadyWaitMs(ms: number): void {
    this.readyWaitMs = Math.max(0, ms);
  }

  setStopWaitMs(ms: number): void {
    this.stopWaitMs = Math.max(1, ms);
  }

  setStopRetryScheduleForTest(baseMs: number, maxMs: number): void {
    this.stopRetryBaseMs = Math.max(1, baseMs);
    this.stopRetryMaxMs = Math.max(this.stopRetryBaseMs, maxMs);
  }

  setConsumerClosedBackoffForTest(
    baseMs: number,
    maxMs: number,
    maxAttempts: number,
  ): void {
    this.consumerClosedBackoffBaseMs = Math.max(1, baseMs);
    this.consumerClosedBackoffMaxMs = Math.max(this.consumerClosedBackoffBaseMs, maxMs);
    this.consumerClosedMaxAttempts = Math.max(1, maxAttempts);
  }

  constructor(
    private readonly surface: CliqIngressRuntimeSurface | null,
    private readonly configProvider?: () => OpenClawConfig,
    private readonly logger?: CliqLogger | null,
  ) {}

  private readonly debounceHandlers = new Map<
    string,
    {
      deliver: CliqIngressDeliverFn;
      handleFailure: (err: unknown) => Promise<unknown>;
      accountSignal: AbortSignal;
      receivedAtFallback: () => number;
    }
  >();

  private readonly debouncer: CliqInboundDebouncer = createCliqInboundDebouncer({
    resolveDebounceMs: () => {
      if (!this.configProvider) return 0;
      try {
        return resolveCliqInboundDebounceMs(this.configProvider());
      } catch {
        return 0;
      }
    },
    dispatchBatch: async ({ accountId, merged, lifecycle }) => {
      const handler = this.debounceHandlers.get(accountId);
      if (!handler) {
        throw new Error(`cliq ingress debounce handler missing for account ${accountId}`);
      }
      const boundLifecycle = lifecycle
        ? bindIngressLifecycleToReplyOptions({
            abortSignal: lifecycle.abortSignal,
            onAdopted: lifecycle.onAdopted,
            onDeferred: lifecycle.onDeferred,
            onDeferredHeartbeat: lifecycle.onDeferredHeartbeat,
            onAdoptionFinalizing: lifecycle.onAdoptionFinalizing ?? (() => {}),
            onFailed: lifecycle.onFailed,
            onCancelled: lifecycle.onCancelled,
            onAbandoned: lifecycle.onAbandoned,
          }).turnAdoptionLifecycle
        : (undefined as unknown as CliqTurnAdoptionLifecycle);
      const outcome = await handler.deliver(
        {
          parsed: merged,
          accountId,
          receivedAt: handler.receivedAtFallback(),
        },
        boundLifecycle,
        handler.accountSignal,
      );
      if (outcome.kind === "failed") {
        throw outcome.error;
      }
    },
    onDuplicateSkipped: (item) => {
      this.logger?.warn?.(
        formatCliqInboundSkip({
          reason: "duplicate",
          messageId: item.parsed.messageId,
          senderId: item.parsed.senderId,
          detail: "already_dispatched",
        }),
      );
    },
    onFlushError: (err, items) => {
      const accountId = items[0]?.accountId;
      if (!accountId) return;
      const handler = this.debounceHandlers.get(accountId);
      if (!handler || !isCliqConsumerClosedError(err)) return;
      void handler.handleFailure(err).catch(() => {});
    },
  });

  private resolveDebounceAccount(accountId: string): ResolvedCliqAccount {
    if (this.configProvider) {
      try {
        return resolveCliqConfig(
          this.configProvider(),
          accountId === CLIQ_DEFAULT_ACCOUNT_ID ? null : accountId,
        );
      } catch {
        // Minimal fallback for tests or partially configured accounts.
      }
    }
    return {
      accountId: accountId === CLIQ_DEFAULT_ACCOUNT_ID ? null : accountId,
      botId: "",
      selfSenderIds: [],
    } as unknown as ResolvedCliqAccount;
  }

  /** Wait for any active debounced flushes to settle (tests / shutdown). */
  async drainDebouncer(): Promise<void> {
    await this.debouncer.drain();
  }

  /** True when the runtime offers the durable queue surface at all. */
  hasDurableSurface(): boolean {
    return this.surface?.isAvailable() === true;
  }

  /** True when an account's monitor is created and running. */
  isReady(accountId: string): boolean {
    return this.readyMonitor(accountId) !== undefined;
  }

  canReportReady(accountId: string, abortSignal: AbortSignal | undefined): boolean {
    const generation = this.generations.get(accountId);
    if (
      !generation ||
      generation.lifecycleSignal !== abortSignal ||
      generation.controller.signal.aborted
    ) return false;
    return generation.phase === "unavailable" || this.isReady(accountId);
  }

  isAccountStopping(accountId: string): boolean {
    const generation = this.generations.get(accountId);
    const slot = this.monitors.get(accountId);
    return this.isShuttingDown(generation) || Boolean(slot && slot.owner !== generation);
  }

  hasRegisteredMonitor(accountId: string): boolean {
    return this.monitors.has(accountId);
  }

  stopAttemptsForTest(accountId: string): number {
    return this.monitors.get(accountId)?.stop?.attempts ?? 0;
  }

  closedConsumerFailuresForTest(accountId: string): number {
    return this.generations.get(accountId)?.closedConsumerFailures ?? 0;
  }

  getAccountAbortSignal(accountId: string): AbortSignal | undefined {
    return this.generations.get(accountId)?.controller.signal;
  }

  private readyMonitor(accountId: string): CliqIngressMonitor | undefined {
    const generation = this.generations.get(accountId);
    const slot = this.monitors.get(accountId);
    if (
      !generation ||
      generation.phase !== "active" ||
      generation.controller.signal.aborted ||
      !slot ||
      slot.owner !== generation ||
      slot.stop !== undefined ||
      !slot.monitor.isRunning() ||
      slot.monitor.isStopped()
    ) {
      return undefined;
    }
    return slot.monitor;
  }

  private isShuttingDown(
    generation: CliqIngressAccountGeneration | undefined,
  ): boolean {
    return Boolean(
      generation &&
        (generation.controller.signal.aborted ||
          generation.phase === "stopping" ||
          generation.phase === "stopped" ||
          generation.phase === "blocked"),
    );
  }

  private retireGeneration(generation: CliqIngressAccountGeneration): void {
    generation.pendingOptions = undefined;
    generation.detach();
    generation.controller.abort();
  }

  private installGeneration(
    accountId: string,
    abortSignal: AbortSignal | undefined,
  ): CliqIngressAccountGeneration {
    const previous = this.generations.get(accountId);
    const generation: CliqIngressAccountGeneration = {
      lifecycleSignal: abortSignal,
      controller: new AbortController(),
      phase: "starting",
      detach: () => {},
      closedConsumerFailures: 0,
    };
    this.generations.set(accountId, generation);
    if (previous) this.retireGeneration(previous);
    if (abortSignal) {
      const onAbort = () => {
        generation.pendingOptions = undefined;
        if (generation.phase !== "stopped") generation.phase = "stopping";
        generation.controller.abort();
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
      generation.detach = () => abortSignal.removeEventListener("abort", onAbort);
      if (abortSignal.aborted) onAbort();
    }
    return generation;
  }

  private runExclusive<T>(accountId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.transitions.get(accountId) ?? Promise.resolve();
    const run = previous.then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.transitions.set(accountId, settled);
    void settled.then(() => {
      if (this.transitions.get(accountId) === settled) {
        this.transitions.delete(accountId);
      }
    });
    return run;
  }

  private async within<T>(
    task: Promise<T>,
    ms: number,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task.then(
          (value) => ({ ok: true as const, value }),
          () => ({ ok: false as const }),
        ),
        new Promise<{ ok: false }>((resolve) => {
          timer = setTimeout(() => resolve({ ok: false }), Math.max(1, ms));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private watchAbort(signal: AbortSignal): {
    settled: Promise<void>;
    dispose: () => void;
  } {
    if (signal.aborted) {
      return { settled: Promise.resolve(), dispose: () => {} };
    }
    let onAbort: () => void = () => {};
    const settled = new Promise<void>((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return {
      settled,
      dispose: () => signal.removeEventListener("abort", onAbort),
    };
  }

  private armResume(generation: CliqIngressAccountGeneration): void {
    if (generation.resume) return;
    let resolve: (result: Promise<CliqIngressStartResult>) => void = () => {};
    const promise = new Promise<CliqIngressStartResult>((res) => {
      resolve = res;
    });
    promise.catch(() => {});
    generation.resume = { promise, resolve };
  }

  private stopRetryDelayMs(attempt: number): number {
    const exponent = Math.min(10, Math.max(0, attempt - 1));
    const base = this.stopRetryBaseMs * 2 ** exponent;
    const jitter = Math.floor(Math.random() * Math.min(25, this.stopRetryBaseMs));
    return Math.min(this.stopRetryMaxMs, base + jitter);
  }

  private consumerClosedDelayMs(attempt: number): number {
    const exponent = Math.min(10, Math.max(0, attempt - 1));
    return Math.min(
      this.consumerClosedBackoffMaxMs,
      this.consumerClosedBackoffBaseMs * 2 ** exponent,
    );
  }

  private async provenStoppedAndIdle(slot: CliqIngressMonitorSlot): Promise<boolean> {
    try {
      if (slot.monitor.isRunning() || !slot.monitor.isStopped()) return false;
      const idle = await this.within(
        Promise.resolve().then(() => slot.monitor.waitForIdle()),
        this.stopWaitMs,
      );
      if (!idle.ok) return false;
      return !slot.monitor.isRunning() && slot.monitor.isStopped();
    } catch {
      return false;
    }
  }

  private async awaitStopCall(
    call: Promise<boolean>,
    signal: AbortSignal,
  ): Promise<CliqIngressStopOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const bounded = new Promise<CliqIngressStopOutcome>((resolve) => {
      if (signal.aborted) {
        resolve("cancelled");
        return;
      }
      timer = setTimeout(() => resolve("pending"), this.stopWaitMs);
      timer.unref?.();
      onAbort = () => resolve("cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([
        call.then((ok): CliqIngressStopOutcome => (ok ? "stopped" : "rejected")),
        bounded,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  private beginStop(
    accountId: string,
    slot: CliqIngressMonitorSlot,
  ): CliqIngressStopState {
    if (slot.stop) return slot.stop;
    let resolveDone: (stopped: boolean) => void = () => {};
    const done = new Promise<boolean>((resolve) => {
      resolveDone = resolve;
    });
    const state: CliqIngressStopState = {
      controller: new AbortController(),
      done,
      attempts: 0,
    };
    slot.stop = state;
    void this.runStopLoop(accountId, slot, state, resolveDone);
    return state;
  }

  private async runStopLoop(
    accountId: string,
    slot: CliqIngressMonitorSlot,
    state: CliqIngressStopState,
    resolveDone: (stopped: boolean) => void,
  ): Promise<void> {
    const signal = state.controller.signal;
    let stopped = false;
    try {
      let call: Promise<boolean> | undefined;
      while (!signal.aborted && this.monitors.get(accountId) === slot) {
        if (!call) {
          state.attempts += 1;
          call = Promise.resolve()
            .then(() => slot.monitor.stop())
            .then(
              () => true,
              () => false,
            );
        }
        const outcome = await this.awaitStopCall(call, signal);
        if (outcome === "cancelled") break;
        if (outcome === "pending") {
          if (await this.provenStoppedAndIdle(slot)) {
            stopped = true;
            break;
          }
          continue;
        }
        if (outcome === "stopped") {
          stopped = true;
          break;
        }
        call = undefined;
        if (await this.provenStoppedAndIdle(slot)) {
          stopped = true;
          break;
        }
        await this.sleepUnlessAborted(this.stopRetryDelayMs(state.attempts), signal);
      }
    } catch {
      stopped = false;
    } finally {
      if (stopped && !signal.aborted && this.monitors.get(accountId) === slot) {
        this.completeStop(accountId, slot);
      } else {
        stopped = false;
      }
      resolveDone(stopped);
    }
  }

  private completeStop(accountId: string, slot: CliqIngressMonitorSlot): void {
    if (this.monitors.get(accountId) === slot) this.monitors.delete(accountId);
    const live = this.generations.get(accountId);
    if (live && live.phase === "stopping" && live.controller.signal.aborted) {
      live.phase = "stopped";
      live.detach();
    }
    this.resumePendingStart(accountId);
  }

  private cancelSlotStop(slot: CliqIngressMonitorSlot): void {
    slot.stop?.controller.abort();
  }

  private resumePendingStart(accountId: string): void {
    const generation = this.generations.get(accountId);
    if (!generation || generation.phase !== "blocked") return;
    const options = generation.pendingOptions;
    if (!options || generation.controller.signal.aborted) return;
    generation.pendingOptions = undefined;
    generation.phase = "starting";
    const task = this.runExclusive(accountId, () =>
      this.runStart(accountId, generation, options),
    );
    generation.startTask = task;
    void task.catch(() => {});
    const resume = generation.resume;
    generation.resume = undefined;
    resume?.resolve(task);
  }

  async awaitStart(
    accountId: string,
    abortSignal: AbortSignal | undefined,
  ): Promise<CliqIngressStartResult> {
    for (;;) {
      const generation = this.generations.get(accountId);
      if (
        !generation ||
        generation.lifecycleSignal !== abortSignal ||
        generation.controller.signal.aborted
      ) {
        return "superseded";
      }
      if (generation.phase === "active") return "already-running";
      if (generation.phase === "unavailable") return "unavailable";
      const pending = generation.phase === "blocked" ? generation.resume?.promise : undefined;
      const task = generation.startTask;
      const pendingTask = pending ?? task;
      if (!pendingTask) return "superseded";
      const abort = this.watchAbort(generation.controller.signal);
      try {
        const result = await Promise.race([
          pendingTask,
          abort.settled.then((): CliqIngressStartResult => "superseded"),
        ]);
        if (result !== "blocked" || pending !== undefined) return result;
      } finally {
        abort.dispose();
      }
    }
  }

  /**
   * Create + start + register the account's monitor. Called by the account
   * lifecycle only; the route never spawns monitors. A repeated call with
   * the same lifecycle signal joins the in-flight start instead of
   * replacing it.
   */
  async startAccount(
    accountId: string,
    options: CliqIngressStartOptions,
  ): Promise<CliqIngressStartResult> {
    const existing = this.generations.get(accountId);
    if (options.abortSignal?.aborted) {
      if (!existing) this.installGeneration(accountId, options.abortSignal);
      return "superseded";
    }
    if (
      existing &&
      options.abortSignal !== undefined &&
      existing.lifecycleSignal === options.abortSignal &&
      !existing.controller.signal.aborted
    ) {
      if (existing.phase === "active") return "already-running";
      if (existing.phase === "blocked") {
        if (existing.pendingOptions) return "blocked";
        if (existing.startTask) return existing.startTask;
      }
      if (existing.phase === "starting" && existing.startTask) {
        return existing.startTask;
      }
    }
    const generation = this.installGeneration(accountId, options.abortSignal);
    const task = this.runExclusive(accountId, () =>
      this.runStart(accountId, generation, options),
    );
    generation.startTask = task;
    return task;
  }

  private async runStart(
    accountId: string,
    generation: CliqIngressAccountGeneration,
    options: CliqIngressStartOptions,
  ): Promise<CliqIngressStartResult> {
    const current = () => this.generations.get(accountId) === generation;
    const accountSignal = generation.controller.signal;
    if (!current() || accountSignal.aborted) return "superseded";
    const stale = this.monitors.get(accountId);
    if (stale) {
      generation.phase = "blocked";
      const state = this.beginStop(accountId, stale);
      const abort = this.watchAbort(accountSignal);
      try {
        await this.within(
          Promise.race([state.done, abort.settled]),
          this.stopWaitMs,
        );
      } finally {
        abort.dispose();
      }
      if (!current() || accountSignal.aborted) return "superseded";
      if (this.monitors.get(accountId) === stale) {
        generation.pendingOptions = options;
        this.armResume(generation);
        return "blocked";
      }
      generation.pendingOptions = undefined;
      generation.phase = "starting";
    }
    if (!current() || accountSignal.aborted) return "superseded";
    if (!this.surface || !this.surface.isAvailable()) {
      generation.phase = "unavailable";
      this.logFallbackOnce(
        "runtime.state.openChannelIngressQueue is not available on this OpenClaw install",
      );
      return "unavailable";
    }
    const queue = this.surface.openQueue(accountId);
    if (!current() || accountSignal.aborted) return "superseded";
    if (!queue) {
      generation.phase = "unavailable";
      this.logFallbackOnce(
        `openChannelIngressQueue returned no queue for account ${accountId}`,
      );
      return "unavailable";
    }
    const codec = createCliqIngressPayloadCodec();
    const deliver = options.deliver ?? resolveDeliveryCallback();
    const handleFailure = async (
      err: unknown,
    ): Promise<ChannelIngressMonitorDeliveryResult> => {
      if (isCliqConsumerClosedError(err)) {
        generation.closedConsumerFailures += 1;
        const attempts = generation.closedConsumerFailures;
        if (attempts >= this.consumerClosedMaxAttempts) {
          console.warn(
            `[cliq] consumer is closed persisted across ${attempts} ingress attempts for account ${accountId}; aborting wedged monitor generation instead of retrying.`,
          );
          generation.pendingOptions = undefined;
          if (generation.phase !== "stopped") generation.phase = "stopping";
          generation.controller.abort();
          const liveSlot = this.monitors.get(accountId);
          if (liveSlot && liveSlot.owner === generation) {
            this.beginStop(accountId, liveSlot);
          }
          return { kind: "failed-retryable", error: err };
        }
        const delayMs = this.consumerClosedDelayMs(attempts);
        await this.sleepUnlessAborted(delayMs, accountSignal);
        return { kind: "failed-retryable", error: err };
      }
      generation.closedConsumerFailures = 0;
      return { kind: "failed-retryable", error: err };
    };
    const onAccountAbortCancelDebounce = (): void => {
      this.debouncer.cancelAccount(accountId);
    };
    accountSignal.addEventListener("abort", onAccountAbortCancelDebounce, { once: true });
    this.debounceHandlers.set(accountId, {
      deliver,
      handleFailure,
      accountSignal,
      receivedAtFallback: () => Date.now(),
    });
    const monitor = createChannelIngressMonitor<
      CliqIngressRawEvent,
      string,
      CliqIngressStoredPayload
    >({
      queue,
      inspect: (raw): CliqIngressFacts | null =>
        resolveCliqIngressFacts(raw.parsed),
      payload: codec,
      deliver: async (
        raw,
        lifecycle: ChannelIngressMonitorLifecycle,
      ): Promise<ChannelIngressMonitorDeliveryResult | void> => {
        await holdDispatchForSmoke(raw.parsed.messageId, accountSignal);
        if (this.debouncer.isAlreadyDispatched(accountId, raw.parsed)) {
          this.logger?.warn?.(
            formatCliqInboundSkip({
              reason: "duplicate",
              messageId: raw.parsed.messageId,
              senderId: raw.parsed.senderId,
              detail: "already_dispatched",
            }),
          );
          await lifecycle.onAdopted();
          return { kind: "completed" };
        }
        const debounceMs = this.debouncer.getDebounceMs();
        const hasPendingBurst = this.debouncer.hasPendingForKey(accountId, raw.parsed);
        const liveAccount =
          debounceMs > 0 || hasPendingBurst
            ? this.resolveDebounceAccount(accountId)
            : null;
        if (
          liveAccount &&
          ((debounceMs > 0 && shouldDebounceCliqInbound(raw.parsed, liveAccount)) ||
            hasPendingBurst)
        ) {
          const enqueueOutcome = await this.debouncer.enqueue({
            accountId,
            parsed: raw.parsed,
            account: liveAccount,
            ingressLifecycle: lifecycle,
          });
          if (enqueueOutcome === "deferred") {
            return { kind: "deferred" };
          }
          generation.closedConsumerFailures = 0;
          return { kind: "completed" };
        }
        const bound = bindIngressLifecycleToReplyOptions(
          lifecycle,
        ).turnAdoptionLifecycle;
        try {
          const outcome = await deliver(raw, bound, accountSignal);
          if (outcome.kind === "failed") {
            return await handleFailure(outcome.error);
          }
          this.debouncer.markDispatched(accountId, [raw.parsed]);
          generation.closedConsumerFailures = 0;
          return { kind: "completed" };
        } catch (err) {
          return await handleFailure(err);
        }
      },
      pollIntervalMs: 250,
      retention: "standard",
      deferredClaims: "settle-on-abort",
      drain: {
        deferredLaneOccupancy: "release",
        resolveNonRetryableFailure: resolveCliqIngressNonRetryableFailure,
      },
      admissionMode: "while-running",
      abortSignal: accountSignal,
      createStoppedError: () =>
        new Error("cliq ingress monitor is stopped (account not ready)."),
    });
    if (!current() || accountSignal.aborted) return "superseded";
    const slot: CliqIngressMonitorSlot = {
      owner: generation,
      monitor: monitor as CliqIngressMonitor,
    };
    this.monitors.set(accountId, slot);
    try {
      monitor.start();
    } catch (err) {
      this.monitors.delete(accountId);
      generation.phase = "unavailable";
      this.logFallbackOnce(
        `monitor start failed for account ${accountId}: ${String(err)}`,
      );
      return "unavailable";
    }
    if (!current() || accountSignal.aborted) {
      this.beginStop(accountId, slot);
      return "superseded";
    }
    generation.startTask = undefined;
    generation.phase = "active";
    return "started";
  }

  /**
   * Stop + unregister the account's monitor. Idempotent; unknown accounts
   * resolve without error so lifecycle teardown stays crash-free. The wait
   * is bounded; an unresolved stop keeps retrying in the background and
   * keeps the monitor registered and unready. A stop carrying a lifecycle
   * signal that is not the live generation's is ignored.
   */
  async stopAccount(
    accountId: string,
    options?: CliqIngressStopOptions,
  ): Promise<boolean> {
    const generation = this.generations.get(accountId);
    if (!generation) return true;
    if (
      options?.abortSignal !== undefined &&
      generation.lifecycleSignal !== options.abortSignal
    ) {
      return false;
    }
    if (generation.phase !== "stopped") generation.phase = "stopping";
    generation.pendingOptions = undefined;
    generation.controller.abort();
    await this.runExclusive(accountId, () =>
      this.stopGeneration(accountId, generation),
    );
    return (
      this.generations.get(accountId) === generation &&
      !this.monitors.has(accountId)
    );
  }

  private async stopGeneration(
    accountId: string,
    generation: CliqIngressAccountGeneration,
  ): Promise<void> {
    if (this.generations.get(accountId) !== generation) return;
    const slot = this.monitors.get(accountId);
    if (slot) {
      const state = this.beginStop(accountId, slot);
      await this.within(state.done, this.stopWaitMs);
    }
    if (this.generations.get(accountId) !== generation) return;
    if (this.monitors.get(accountId) !== undefined) return;
    generation.phase = "stopped";
    generation.detach();
  }

  /** Stop every monitor (process shutdown / tests). */
  async stopAll(): Promise<void> {
    const ids = new Set([...this.monitors.keys(), ...this.generations.keys()]);
    await Promise.all([...ids].map((id) => this.stopAccount(id)));
  }

  /**
   * Admit one parsed event. Only meaningful after {@link startAccount};
   * returns `not_ready` when a durable surface exists but no monitor is
   * running, and `unavailable` when the install has no durable surface
   * (the caller then uses the pre-queue path).
   */
  async admitEvent(
    accountId: string,
    parsed: ParsedCliqInbound,
    options?: { waitReadyMs?: number },
  ): Promise<
    | { kind: "admitted"; outcome: CliqIngressAdmitOutcome }
    | { kind: "duplicate"; queueKind: string }
    | { kind: "ignored" }
    | { kind: "not_ready" }
    | { kind: "unavailable" }
  > {
    if (!this.surface || !this.surface.isAvailable()) {
      this.logFallbackOnce(
        "runtime.state.openChannelIngressQueue is not available on this OpenClaw install",
      );
      return { kind: "unavailable" };
    }
    if (this.isAccountStopping(accountId)) return { kind: "not_ready" };
    if (this.generations.get(accountId)?.phase === "unavailable") {
      return { kind: "unavailable" };
    }
    let monitor = this.readyMonitor(accountId);
    if (!monitor) {
      // The HTTP route can serve before the account lifecycle finishes
      // `startAccount` (the gateway reports ready as soon as the port
      // answers). Cliq's own webhook timeout is far larger, so wait a
      // bounded window for the monitor instead of bouncing the delivery
      // with a 503 that costs a redelivery.
      const deadline = Date.now() + (options?.waitReadyMs ?? this.readyWaitMs);
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (this.isAccountStopping(accountId)) return { kind: "not_ready" };
        if (this.generations.get(accountId)?.phase === "unavailable") {
          return { kind: "unavailable" };
        }
        monitor = this.readyMonitor(accountId);
        if (monitor) break;
      }
      if (!monitor) return { kind: "not_ready" };
    }
    const raw: CliqIngressRawEvent = {
      parsed,
      accountId,
      receivedAt: Date.now(),
    };
    let outcome: Awaited<ReturnType<CliqIngressMonitor["admit"]>>;
    try {
      outcome = await monitor.admit(raw);
    } catch (err) {
      if (this.isAccountStopping(accountId) || !this.readyMonitor(accountId)) {
        return { kind: "not_ready" };
      }
      throw err;
    }
    if (outcome.kind === "ignored") return { kind: "ignored" };
    if (outcome.queueResult.duplicate) {
      return { kind: "duplicate", queueKind: outcome.queueResult.kind };
    }
    return { kind: "admitted", outcome };
  }

  /** Test hook: inject a fake monitor for an account. */
  setForAccount(
    accountId: string,
    monitor: CliqIngressMonitor | null,
    _deliver?: CliqIngressDeliverFn,
  ): void {
    if (monitor === null) {
      const existing = this.generations.get(accountId);
      const slot = this.monitors.get(accountId);
      this.monitors.delete(accountId);
      this.generations.delete(accountId);
      if (slot) this.cancelSlotStop(slot);
      if (existing) this.retireGeneration(existing);
      return;
    }
    const generation = this.installGeneration(accountId, undefined);
    generation.phase = "active";
    this.monitors.set(accountId, { owner: generation, monitor });
  }

  /** Test hook: reset registry state between cases. */
  resetForTest(): void {
    for (const slot of this.monitors.values()) {
      this.cancelSlotStop(slot);
    }
    for (const generation of this.generations.values()) {
      this.retireGeneration(generation);
    }
    this.debouncer.resetForTest();
    this.debounceHandlers.clear();
    this.monitors.clear();
    this.generations.clear();
    this.transitions.clear();
    this.loggedFallback = false;
  }

  private logFallbackOnce(reason: string): void {
    if (this.loggedFallback) return;
    this.loggedFallback = true;
    console.warn(
      `[cliq] durable ingress queue unavailable (${reason}); keeping the pre-queue webhook behaviour. Install/upgrade OpenClaw to a build exposing runtime.state.openChannelIngressQueue to enable durable-before-ack ingestion (issue #261).`,
    );
  }
}

/** Process-wide registry instance + dispatch context. */
interface CliqIngressGlobals {
  registry: CliqIngressMonitorRegistry;
  runtime: CliqRuntime | null;
  config: (() => OpenClawConfig) | null;
  logger: CliqLogger | null;
}

let globals: CliqIngressGlobals | null = null;

/**
 * Install the runtime surface + dispatch context. Called once from
 * `registerFull(api)` in `index.ts` (both the route and the gateway
 * lifecycle resolve through this instance).
 */
export function configureCliqIngress(params: {
  runtime: CliqRuntime;
  config: () => OpenClawConfig;
  logger?: CliqLogger;
}): CliqIngressMonitorRegistry {
  globals = {
    registry: new CliqIngressMonitorRegistry(
      createCliqIngressRuntimeSurface(params.runtime),
      params.config,
      params.logger ?? null,
    ),
    runtime: params.runtime,
    config: params.config,
    logger: params.logger ?? null,
  };
  return globals.registry;
}

/**
 * The shared registry. Lazily created with no durable surface so tests
 * (and a process where `registerFull` has not run) see the fallback path
 * rather than a crash.
 */
export function getCliqIngressMonitorRegistry(): CliqIngressMonitorRegistry {
  if (!globals) {
    globals = {
      registry: new CliqIngressMonitorRegistry(null),
      runtime: null,
      config: null,
      logger: null,
    };
  }
  return globals.registry;
}

/** Dispatch context for the monitor's deliver seam (gateway lifecycle). */
export function getCliqIngressDispatchContext(): {
  runtime: CliqRuntime;
  config: OpenClawConfig;
  logger: CliqLogger | null;
} | null {
  if (!globals || !globals.runtime || !globals.config) return null;
  return {
    runtime: globals.runtime,
    config: globals.config(),
    logger: globals.logger,
  };
}

/** Test hook: replace or clear the globals (null restores lazy default). */
export function setCliqIngressGlobalsForTest(
  next: {
    registry: CliqIngressMonitorRegistry;
    runtime?: CliqRuntime | null;
    config?: (() => OpenClawConfig) | null;
    logger?: CliqLogger | null;
  } | null,
): void {
  if (next === null) {
    globals = null;
    return;
  }
  globals = {
    registry: next.registry,
    runtime: next.runtime ?? null,
    config: next.config ?? null,
    logger: next.logger ?? null,
  };
}

/**
 * Webhook-route admission helper. Distinguishes the three outcomes the
 * route must handle differently:
 *   - `unavailable` → pre-queue fallback (legacy ack-policy path);
 *   - `not_ready`   → durable surface exists but the monitor is not
 *     running yet → `503` (never an unsafe ack-first dispatch);
 *   - `admitted` / `duplicate` / `ignored` → ack `200` (the queue or the
 *     no-identity branch already decided replay safety).
 * Append failures throw — the route maps them to `503`.
 */
export async function admitCliqEvent(
  accountId: string,
  parsed: ParsedCliqInbound,
): Promise<
  | { kind: "admitted" }
  | { kind: "duplicate"; queueKind: string }
  | { kind: "ignored" }
  | { kind: "not_ready" }
  | { kind: "unavailable" }
> {
  const registry = getCliqIngressMonitorRegistry();
  const result = await registry.admitEvent(accountId, parsed);
  if (result.kind === "admitted") return { kind: "admitted" };
  if (result.kind === "duplicate") return result;
  return { kind: result.kind };
}
