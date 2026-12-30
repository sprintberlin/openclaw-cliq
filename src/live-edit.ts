/**
 * Live-edit streaming delivery for the inbound dispatch path.
 *
 * When block streaming is enabled for an account (the default; opt out with
 * `channels.cliq.streaming.mode: "off"`),
 * the SDK's buffered block dispatcher delivers the agent's reply as a sequence of
 * coalesced "block" payloads (one `deliver` call per block). Without live-edit,
 * each block becomes a SEPARATE Cliq message — a long agent reply clutters the
 * chat with many progressive messages.
 *
 * Live-edit-in-place instead keeps a single "draft" message per overflow window:
 *   - the first block SENDS a message and remembers its `{messageId, chatId}` ref;
 *   - each subsequent block EDITS that message in place with the accumulated text;
 *   - when the accumulated text would exceed Cliq's 5000-char limit, the current
 *     draft is "sealed" and a new message is started for the overflow.
 *
 * chatId resolution is the crux:
 *   - DMs: `sendMessage` returns `message_details[<userId>].{chat_id, message_id}` →
 *     a reliable chatId, so live-edit works fully.
 *   - Groups/channel posts: `sendMessage` returns only a top-level `{ id }` (the
 *     message id); the chat id is NOT in the response. We resolve the channel
 *     unique name → chat id (`CT_xxx`) once via `CliqClient.resolveChannelChatId`
 *     (cached per account) and use that as the draft chat id. When an edit with
 *     that chat id still fails, we fall back to listing recent chat messages
 *     (`CliqClient.listChatMessages`) to recover the canonical editable
 *     `{ chat_id, message_id }` for the just-sent message (the bernesto
 *     reference pattern) and retry the edit once. If recovery also fails, we
 *     gracefully degrade to a new message — the draft is simply not reused.
 *
 * When block streaming is OFF (the explicit opt-out), each agent reply is a single `deliver`
 * call with the full text. The legacy path sends it as one message; this module
 * additionally chunks it against the 5000-char limit (a latent gap — the inbound
 * `deliver` previously did not chunk, so a >5000-char reply would be rejected by
 * the Cliq API).
 *
 * ## `initialDraft` — instant-acknowledgement / "thinking" placeholder
 *
 * When `initialDraft` is set (issue #47), the FIRST `deliver` call EDITS that
 * pre-posted placeholder message into the agent reply instead of sending a new
 * message — so the user sees exactly one message morph from `💭 …` into the
 * reply, with no stray duplicate. The placeholder ref `{messageId, chatId?}`
 * comes from a `sendMessage` the inbound path issued right after admission
 * passed; for group posts the chat id is NOT in the send response, so it is
 * resolved here via `resolveChannelChatId` on the first edit (cached). When
 * the edit cannot be performed cleanly (chat id unresolvable, edit API
 * rejects, …), the placeholder is DELETED and the reply is sent as a fresh
 * message — the "no stray `💭 …` left behind" contract. The placeholder
   * flow is used when `thinking.mode` is `"placeholder"` OR `"card"` and a
   * `refreshToken` is configured (editing needs a user-context token). When
   * streaming preview is also on, the placeholder is the same draft the
   * live-edit path then grows in place (issue #175) — one progress surface.
   * The thinking animator may edit that draft only until it is quenched and
   * drained before the first real preview edit (issues #184, #211).
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import {
  chunkMessage,
  loadCliqMediaAttachment,
  type CliqClient,
} from "./client.js";
import { DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES } from "./media-limits.js";
import { formatCliqErrorCauseForLog, type CliqLogger } from "./logger.js";
import { markdownToCliq } from "./markdown.js";
import { isCliqChatId } from "./heartbeat.js";
import { CliqSendError } from "./send-retry.js";
import {
  isCliqCardChannelData,
  type CliqRenderedCard,
} from "./outbound-presentation.js";

const DEFAULT_CHAR_LIMIT = 5000;

function formatCleanupEditErrorForLog(err: unknown): string {
  if (err instanceof CliqSendError) {
    return err.status !== undefined
      ? `status=${err.status},kind=${err.kind}`
      : `kind=${err.kind}`;
  }
  return formatCliqErrorCauseForLog(err) || "error";
}

function isDeleteUnsupportedError(err: unknown): boolean {
  return err instanceof CliqSendError && err.kind === "delete_unsupported";
}

async function cleanupDeleteMessage(
  client: Pick<CliqClient, "deleteMessage"> & Partial<Pick<CliqClient, "deletePlaceholderCleanup">>,
  target: { chatId: string; messageId: string },
): Promise<boolean> {
  return client.deletePlaceholderCleanup
    ? client.deletePlaceholderCleanup(target)
    : client.deleteMessage(target);
}

/**
 * Minimal marker the "thinking" placeholder is edited to when a card reply
 * arrives through the live-edit path with no accompanying body text (e.g. a
 * bare `/models` button menu). A Cliq bot message can't be edited to ADD
 * buttons and Zoho rejects DELETE for bot messages, so the card is sent as a
 * NEW message; the placeholder must then be finalized to something that is
 * neither the lingering `💭 …` nor the stray-placeholder failure notice. A
 * single space keeps the now-redundant placeholder bubble minimal (the card
 * carries the real content right below).
 */
const CLIQ_CARD_PLACEHOLDER_FINAL = " ";
/**
 * Short, quiet non-whitespace closing line used when `streaming.finalDelivery`
 * is `"new"` and deleting the retired draft fails or is unsupported (issue
 * #400). Non-whitespace avoids Cliq rejecting a blank edit as HTTP 400.
 */
const CLIQ_FINAL_NEW_RETIRED_DRAFT_TEXT = "✓";

export interface LiveEditDeliverOptions {
  client: Pick<
    CliqClient,
    | "sendMessage"
    | "editMessage"
    | "resolveChannelChatId"
    | "listChatMessages"
    | "deleteMessage"
    | "sendCard"
    | "sendMediaMessage"
  > & Partial<Pick<CliqClient, "deletePlaceholderCleanup">>;
  /**
   * Reads a local media file for a reply payload that carries `mediaUrl`
   * (issue #237). Defaults to `node:fs/promises` `readFile` — the agent's
   * `MEDIA:` directive names a path on the gateway host. Tests inject their
   * own reader; HTTPS media sources are fetched by
   * {@link loadCliqMediaAttachment} and never reach this callback.
   */
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  /** Raw Cliq id the message is addressed to (user id for DMs, chatid/channel id for groups). */
  to: string;
  /** Whether this is a DM (delivered via `userids`) or a group (via `chatid`). */
  isDm: boolean;
  /** Chat id supplied by the authenticated inbound event for this same group turn. */
  inboundGroupChatId?: string;
  /** When true, edits the draft message in place across blocks; when false, each block is a separate message. */
  enabled: boolean;
  /** Per-message character cap (Cliq enforces 5000). */
  charLimit?: number;
  /**
   * When set, the first `deliver` EDITS this existing message into the agent
   * reply instead of sending a new message (the "thinking" placeholder flow).
   * `chatId` may be omitted for group posts (the send response does not carry
   * it); it is resolved lazily via `resolveChannelChatId` on the first edit.
   */
  initialDraft?: { messageId: string; chatId?: string; text?: string };
  initialDraftEditable?: boolean;
  /** A group placeholder was accepted without an ID, so it cannot be edited. */
  uneditableGroupPlaceholderSent?: boolean;
  /** Permit one additional, non-editable progress update on a directed group turn. */
  allowUneditableGroupProgress?: boolean;
  /**
   * Minimum wall-clock distance between two preview edits of the same draft
   * (issue #175). Intermediate blocks that arrive inside the window are
   * coalesced into the next edit instead of issuing one API call per block,
   * so a chatty agent turn cannot hammer the Cliq edit endpoint. The final
   * block of a turn bypasses the wait so the answer is never delayed.
   * Defaults to {@link DEFAULT_LIVE_EDIT_MIN_INTERVAL_MS}.
   */
  minEditIntervalMs?: number;
  /** Clock source (tests inject a deterministic one). */
  now?: () => number;
  /**
   * How a visible final answer replaces an active progress or placeholder draft
   * (issue #400). `"edit"` (default) edits the draft in place. `"new"` sends
   * the final answer as a new message first (so Cliq notifies and scrolls),
   * then retires the draft (delete first, else edit to a quiet closing line).
   */
  finalDelivery?: "edit" | "new";
  /** Sleep used for throttling + rate-limit backoff (tests inject their own). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Optional abort signal (e.g. account shutdown or aborted turn claim).
   * Aborting cancels pending throttle and 429 backoff timers immediately and
   * stops further edits or fallback sends on this turn.
   */
  signal?: AbortSignal;
  /**
   * Optional per-turn rotation signal set when an overlapping steer or
   * follow-up admission arrives on this lane (issue #432). On the next
   * progress update, any existing draft is retired (delete with edit fallback)
   * and replaced by a new draft message below the user's message.
   */
  progressDraftRotation?: {
    isPending: () => boolean;
    consume: () => boolean;
  };
  logger?: CliqLogger;
}

/** Per-block metadata the inbound dispatch path forwards to the deliver callback. */
export interface LiveEditDeliverInfo {
  /**
   * Whether this payload is the turn's final answer. A final payload is
   * flushed immediately (no throttle wait) so the answer never lags behind
   * the preview window.
   */
  final?: boolean;
  /** The SDK's delivery kind (`"block"` / `"final"` / …), when available. */
  kind?: string;
  snapshot?: boolean;
  progress?: boolean;
  flush?: boolean;
  rendered?: boolean;
  /**
   * True for failure-notice edits routed through `deliver` by
   * `cleanupStrayPlaceholder`. Keeps edit-in-place behavior even when
   * `finalDelivery` is `"new"` (issue #400).
   */
  failureNotice?: boolean;
}

export interface LiveEditDeliverStats {
  sends: number;
  edits: number;
  editFailures: number;
  /** Edits not issued because the rendered draft text was already current. */
  skippedUnchanged: number;
  /** Blocks folded into an in-flight edit instead of issuing their own call. */
  coalesced: number;
  /** Edits retried after a Cliq rate-limit (429) response. */
  rateLimitRetries: number;
  /** Media attachments posted through the v2 multipart path (issue #237). */
  mediaSends: number;
  /** Media payloads that could not be loaded or posted. */
  mediaFailures: number;
}

/**
 * Default minimum distance between two preview edits of one draft. Matches the
 * 1s block-coalesce window the channel publishes to the SDK, so the plugin
 * issues at most roughly one edit per second per in-flight turn.
 */
export const DEFAULT_LIVE_EDIT_MIN_INTERVAL_MS = 1_000;

/** Maximum number of rate-limit (429) retries for a single preview edit. */
const MAX_EDIT_RATE_LIMIT_RETRIES = 2;

/** Fallback backoff when a 429 carries no usable `Retry-After` hint. */
const DEFAULT_EDIT_RATE_LIMIT_BACKOFF_MS = 1_000;

/**
 * Whether an edit rejection is a Cliq rate-limit (HTTP 429). `CliqSendError`
 * exposes `status` + `retryAfterMs`; a plain error is matched on its message
 * so a wrapped/rethrown rejection is still recognized.
 */
function readEditRateLimit(err: unknown): { retryAfterMs?: number } | null {
  if (!err || typeof err !== "object") return null;
  const status = (err as { status?: unknown }).status;
  const message = String((err as { message?: unknown }).message ?? "");
  const isRateLimited = status === 429 || /\bstatus=429\b/.test(message);
  if (!isRateLimited) return null;
  const retryAfterMs = (err as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
    ? { retryAfterMs }
    : {};
}

/**
 * Whether the `initialDraft` placeholder's fate was resolved by a `deliver`
 * call — i.e. it was edited into a reply, deleted after a failed edit, or
 * superseded by a fresh send. `false` means NO deliver touched the
 * placeholder (the dispatcher flushed no blocks, or only empty-text no-ops):
 * the placeholder is still sitting untouched as `💭 …` and the caller should
 * clean it up (edit to a failure message or delete) after the turn ends.
 */
export type LiveEditPlaceholderConsumed = boolean;

/**
 * Build a `deliver` callback for the inbound block-dispatch path. The returned
 * function accumulates block text and either edits the current draft message
 * in place (`enabled`) or sends each block as a separate message (`!enabled`).
 *
 * The callback closes over mutable state (the current draft ref + accumulated
 * plain text), so it is scoped to a SINGLE agent turn / dispatch — do not reuse
 * it across dispatches.
 */
export function createLiveEditDeliver(
  opts: LiveEditDeliverOptions,
): (
  payload: { text?: string; mediaUrl?: string; mediaUrls?: string[]; channelData?: unknown },
  info?: LiveEditDeliverInfo,
) => Promise<void> {
  const limit = opts.charLimit ?? DEFAULT_CHAR_LIMIT;
  const client = opts.client;
  const to = opts.to;
  const isDm = opts.isDm;
  const inboundGroupChatId = !isDm && isCliqChatId(opts.inboundGroupChatId)
    ? opts.inboundGroupChatId?.trim()
    : undefined;
  const minEditIntervalMs = Math.max(0, opts.minEditIntervalMs ?? 0);
  const finalDeliveryNew = opts.finalDelivery === "new";
  const now = opts.now ?? (() => Date.now());
  const signal = opts.signal;
  const waitMsWithAbort = async (
    ms: number,
    extra?: { registerWake?: (wake: () => void) => void },
  ): Promise<"elapsed" | "woken" | "aborted"> => {
    if (signal?.aborted) return "aborted";
    if (opts.sleep) {
      return await new Promise<"elapsed" | "woken" | "aborted">((resolve) => {
        let settled = false;
        const finish = (outcome: "elapsed" | "woken" | "aborted") => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(outcome);
        };
        const onAbort = () => finish("aborted");
        signal?.addEventListener("abort", onAbort, { once: true });
        extra?.registerWake?.(() => finish("woken"));
        void opts.sleep!(ms).then(
          () => finish("elapsed"),
          () => finish("elapsed"),
        );
      });
    }
    return await new Promise<"elapsed" | "woken" | "aborted">((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: "elapsed" | "woken" | "aborted") => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => finish("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
      extra?.registerWake?.(() => finish("woken"));
      timer = setTimeout(() => finish("elapsed"), ms);
      timer.unref?.();
    });
  };

  const stats: LiveEditDeliverStats = {
    sends: 0,
    edits: 0,
    editFailures: 0,
    skippedUnchanged: 0,
    coalesced: 0,
    rateLimitRetries: 0,
    mediaSends: 0,
    mediaFailures: 0,
  };
  const mediaReadFile = opts.mediaReadFile ?? ((filePath: string) => readFile(filePath));
  /**
   * Set to `true` the moment a `deliver` call resolves the placeholder's
   * fate (edited into a reply, deleted after a failed edit, or superseded by
   * a fresh send). When still `false` after the turn the placeholder is
   * untouched → the inbound path cleans it up. See
   * {@link getLiveEditPlaceholderConsumed}.
   */
  let placeholderConsumed = !opts.initialDraft;

  // Live-edit state (per dispatch turn). When `initialDraft` is supplied the
  // first edit targets the pre-posted placeholder instead of a fresh send.
  let draftMessageId: string | undefined = opts.initialDraft?.messageId;
  let draftChatId: string | undefined = opts.initialDraft?.chatId;
  let draftChatIdResolved = Boolean(draftChatId);
  let accumulated = ""; // plain (pre-markdown-conversion) text
  let latestSnapshot = "";
  /**
   * The rendered text last written (or being written) to the current draft.
   * Guards two contracts from issue #175: an unchanged draft is never
   * re-sent, and a slower earlier edit can never overwrite newer content —
   * when this no longer matches the text an in-flight edit was issued for,
   * that edit's result is discarded and the newest text is written instead.
   */
  let appliedDraftText: string | undefined;
  /** Wall-clock time of the last issued edit, for the throttle window. */
  let lastEditAt: number | undefined;
  /**
   * Serializes issued API edits so two PUT calls never race the same draft.
   * A newer block that arrives while an edit is in-flight coalesces onto
   * `pendingDraftText` instead of starting a second PUT.
   */
  let editInFlight: Promise<EditOutcome> | null = null;
  /** Serializes an initial sendNew so overlapping delivers without a placeholder cannot mint two drafts. */
  let sendNewInFlight: Promise<void> | null = null;
  /** Serializes progress-draft rotation triggered by a steer/follow-up admission (issue #432). */
  let rotationInFlight: Promise<void> | null = null;
  let rotatePending = false;
  let rotationTextSent = false;
  let pendingRotationText: string | undefined;
  let pendingRotationFlush = false;
  let finalReplyEntered = false;
  /** Newest rendered text waiting to be written after the in-flight PUT. */
  let pendingDraftText: string | undefined;
  let pendingDraftIsFinal = false;
  let progressDraftActive = false;
  let progressDraftStale = false;
  // A successful 204 placeholder has no message ref and cannot be edited.
  let progressDraftDisabled = opts.uneditableGroupPlaceholderSent === true;
  let uneditableProgressAttempted = false;
  let uneditableProgressInFlight: Promise<void> | undefined;
  let replyStarted = false;
  let wakeThrottle: (() => void) | undefined;
  let wakeRotationWait: (() => void) | undefined;

  const isRotationPending = (): boolean =>
    rotatePending || opts.progressDraftRotation?.isPending() === true;
  const consumeRotation = (): boolean => {
    const local = rotatePending;
    rotatePending = false;
    const external = opts.progressDraftRotation?.consume() === true;
    return local || external;
  };

  type FallbackReason = "edit_failed" | "chat_id_unavailable" | "draft_uneditable";
  type EditFailure = { ok: false; reason: FallbackReason; error?: unknown };
  type EditOutcome =
    | { ok: true }
    | EditFailure
    | { ok: false; reason: "aborted" }
    | { ok: false; reason: "rotated" };
  const targetKind = isDm ? "dm" : "channel";
  const runFallback = async <T>(
    reason: FallbackReason,
    cause: unknown,
    send: () => Promise<T>,
  ): Promise<T> => {
    const logger = opts.logger;
    const id = randomUUID();
    const base = `[cliq] fallback: op=send target=${targetKind} fallbackId=${id}`;
    const causeFields = cause === undefined ? "" : formatCliqErrorCauseForLog(cause);
    logger?.warn?.(
      `${base} state=starting reason=${reason}${causeFields ? ` ${causeFields}` : ""}`,
    );
    try {
      const result = await send();
      logger?.info?.(`${base} state=accepted`);
      return result;
    } catch (err) {
      const failureFields = formatCliqErrorCauseForLog(err);
      logger?.error?.(`${base} state=failed${failureFields ? ` ${failureFields}` : ""}`);
      throw err;
    }
  };

  const attach = <
    F extends (
      payload: { text?: string; mediaUrl?: string; mediaUrls?: string[]; channelData?: unknown },
      info?: LiveEditDeliverInfo,
    ) => Promise<void>,
  >(
    fn: F,
  ): F => {
    (fn as unknown as { __stats: LiveEditDeliverStats }).__stats = stats;
    (fn as unknown as { __placeholderConsumed: () => boolean }).__placeholderConsumed =
      () => placeholderConsumed;
    (fn as unknown as { __clearProgress: () => Promise<void> }).__clearProgress =
      () => clearProgressDraft();
    (fn as unknown as { __deleteProgress: () => Promise<void> }).__deleteProgress =
      () => deleteProgressDraft();
    (fn as unknown as { __progressActive: () => boolean }).__progressActive =
      () => progressDraftActive || progressDraftStale;
    return fn;
  };

  /** Resolve the chat id for a group draft when missing (cached on the client). */
  const resolveDraftChatId = async (): Promise<string | undefined> => {
    if (draftChatId) return draftChatId;
    if (inboundGroupChatId) {
      draftChatId = inboundGroupChatId;
      draftChatIdResolved = true;
      return draftChatId;
    }
    if (draftChatIdResolved) return undefined; // already attempted — no chatId
    if (isDm) {
      draftChatIdResolved = true;
      return undefined;
    }
    draftChatIdResolved = true;
    try {
      draftChatId = (await client.resolveChannelChatId(to)) ?? undefined;
    } catch {
      draftChatId = undefined;
    }
    return draftChatId;
  };

  /** Best-effort delete the current draft (placeholder) so it does not linger. */
  const safeDeleteDraft = async (): Promise<boolean> => {
    if (!draftMessageId) return false;
    const chatId = await resolveDraftChatId();
    if (!chatId) return false;
    try {
      return await cleanupDeleteMessage(client, { chatId, messageId: draftMessageId });
    } catch {
      return false;
    }
  };

  const sealDraft = (): void => {
    draftMessageId = undefined;
    draftChatId = undefined;
    accumulated = "";
    latestSnapshot = "";
    appliedDraftText = undefined;
    pendingDraftText = undefined;
    pendingDraftIsFinal = false;
    progressDraftActive = false;
    progressDraftStale = false;
  };

  const clipRenderedToLimit = (richText: string): string => {
    const first = chunkMessage(richText, limit)[0] ?? "";
    return /[\uD800-\uDBFF]$/.test(first) ? first.slice(0, -1) : first;
  };

  const clearProgressDraft = async (
    text: string = CLIQ_CARD_PLACEHOLDER_FINAL,
    clearOpts?: { anyDraft?: boolean; skipDeleteFallback?: boolean; label?: string },
  ): Promise<void> => {
    if (!clearOpts?.anyDraft && !progressDraftActive && !progressDraftStale) return;
    if (clearOpts?.anyDraft && !draftMessageId) return;
    if (signal?.aborted) return;
    placeholderConsumed = true;
    const label = clearOpts?.label ?? "progress draft";
    const outcome = await editDraft(text, {
      final: true,
      allowShrink: true,
    });
    if (!outcome.ok && (outcome.reason === "aborted" || outcome.reason === "rotated")) return;
    if (outcome.ok) {
      if (clearOpts?.anyDraft) {
        sealDraft();
      } else {
        accumulated = "";
        latestSnapshot = "";
        pendingDraftText = undefined;
        pendingDraftIsFinal = false;
        progressDraftActive = false;
        progressDraftStale = false;
      }
      return;
    }
    const deleted = clearOpts?.skipDeleteFallback ? false : await safeDeleteDraft();
    if (!deleted) {
      const editDetail = outcome.error
        ? formatCleanupEditErrorForLog(outcome.error)
        : outcome.reason;
      opts.logger?.warn?.(
        `[cliq] ${label} unretired: target=${targetKind} messageId=${draftMessageId ?? "unknown"} delete=failed edit=${editDetail}`,
      );
    }
    sealDraft();
  };

  /**
   * Retire an active progress draft when a turn ends in benign silence
   * (e.g. an unmentioned always-on `NO_REPLY` after work already started,
   * issue #382), or retire any active draft after sending the final answer as
   * a new message (issue #400). Attempts delete first (via
   * `deletePlaceholderCleanup`, so #352's per-chat refusal cache is honored)
   * to leave zero stray messages; falls back to {@link clearProgressDraft}
   * with `fallbackText` when delete is unsupported or refused.
   */
  const deleteProgressDraft = async (
    fallbackText: string = CLIQ_CARD_PLACEHOLDER_FINAL,
    retireOpts?: { anyDraft?: boolean; allowEditFallback?: boolean; label?: string },
  ): Promise<void> => {
    if (!retireOpts?.anyDraft && !progressDraftActive && !progressDraftStale) return;
    if (retireOpts?.anyDraft && !draftMessageId) return;
    if (signal?.aborted) return;
    placeholderConsumed = true;
    const label = retireOpts?.label ?? "progress draft";
    const deleted = await safeDeleteDraft();
    if (deleted) {
      sealDraft();
      return;
    }
    if (retireOpts?.allowEditFallback === false) {
      opts.logger?.warn?.(
        `[cliq] ${label} unretired: target=${targetKind} messageId=${draftMessageId ?? "unknown"} delete=failed edit=skipped_uneditable`,
      );
      sealDraft();
      return;
    }
    await clearProgressDraft(fallbackText, {
      anyDraft: retireOpts?.anyDraft,
      skipDeleteFallback: true,
      label,
    });
  };

  /**
   * Retire the active draft after a visible final answer was already sent as
   * a new message (`streaming.finalDelivery: "new"`, issue #400).
   */
  const retireDraftAfterNewSend = async (): Promise<void> => {
    if (!draftMessageId) return;
    const isProgressDraft = progressDraftActive || progressDraftStale;
    await deleteProgressDraft(CLIQ_FINAL_NEW_RETIRED_DRAFT_TEXT, {
      anyDraft: true,
      allowEditFallback: opts.initialDraftEditable !== false,
      label: isProgressDraft ? "progress draft" : "thinking placeholder",
    });
  };

  /**
   * Deliver a visible final reply as a new message FIRST, then retire the
   * active draft (`streaming.finalDelivery: "new"`, issue #400). If sending
   * the first chunk fails, the draft is kept (never deleted) and we fall back
   * to editing it in place so the answer is not lost.
   */
  const sendFinalAsNewOrFallback = async (
    chunks: string[],
    fallbackOpts: { canEditFallback: boolean; allowShrink: boolean },
  ): Promise<void> => {
    const firstChunk = chunks[0];
    if (!firstChunk) return;
    placeholderConsumed = true;
    try {
      await client.sendMessage({ to, text: firstChunk, isDm });
      stats.sends++;
    } catch (sendErr) {
      if (fallbackOpts.canEditFallback && draftMessageId) {
        const chatId = await resolveDraftChatId();
        const edited = chatId
          ? await editDraft(firstChunk, {
              final: true,
              allowShrink: fallbackOpts.allowShrink,
            })
          : { ok: false as const, reason: "chat_id_unavailable" as const };
        if (edited.ok) {
          opts.logger?.warn?.(
            `[cliq] final new-message send failed; fell back to draft edit: target=${targetKind} ${formatCliqErrorCauseForLog(sendErr)}`,
          );
          for (let i = 1; i < chunks.length; i++) {
            await client.sendMessage({ to, text: chunks[i], isDm });
            stats.sends++;
          }
          sealDraft();
          return;
        }
        if (edited.reason === "aborted") return;
        stats.editFailures++;
      }
      throw sendErr;
    }

    let overflowErr: unknown;
    let hasOverflowErr = false;
    for (let i = 1; i < chunks.length; i++) {
      try {
        await client.sendMessage({ to, text: chunks[i], isDm });
        stats.sends++;
      } catch (err) {
        overflowErr = err;
        hasOverflowErr = true;
        break;
      }
    }

    await retireDraftAfterNewSend();
    if (hasOverflowErr) throw overflowErr;
  };

  /** Send a fresh message and make it the current draft. */
  const sendNew = async (
    text: string,
    sendOpts: { rendered?: boolean; progress?: boolean; retryRateLimit?: boolean } = {},
  ): Promise<void> => {
    const sendWithRateLimit = async (messageText: string) => {
      if (!sendOpts.retryRateLimit) {
        return await client.sendMessage({ to, text: messageText, isDm });
      }
      for (let attempt = 0; ; attempt++) {
        if (signal?.aborted) return undefined;
        try {
          return await client.sendMessage({ to, text: messageText, isDm });
        } catch (err) {
          const rateLimited = readEditRateLimit(err);
          if (rateLimited && attempt < MAX_EDIT_RATE_LIMIT_RETRIES) {
            if (signal?.aborted) return undefined;
            stats.rateLimitRetries++;
            const waited = await waitMsWithAbort(
              rateLimited.retryAfterMs ?? DEFAULT_EDIT_RATE_LIMIT_BACKOFF_MS,
            );
            if (waited === "aborted" || signal?.aborted) return undefined;
            continue;
          }
          throw err;
        }
      }
    };
    const run = (async () => {
    const rich = sendOpts.rendered === true ? text : markdownToCliq(text);
    const chunks = chunkMessage(rich, limit);
    if (chunks.length === 1) {
      // Fits in one message → becomes the editable draft.
      const result = await sendWithRateLimit(chunks[0]);
      if (!result) return;
      stats.sends++;
      if (!isDm && !result.messageId) {
        // This specific message has no editable ref. Do not create repeated
        // uneditable progress drafts in the same turn.
        progressDraftDisabled = true;
      }
      draftMessageId = result.messageId;
      // For DMs the send response carries chat_id in message_details; for
      // group/channel posts it is absent, so we resolve the channel unique
      // name → chat id once (cached) via `resolveChannelChatId`. That id is
      // what the chat-message edit API expects (NOT the channel unique name).
      // When resolution fails (channel not found / no refresh token / API
      // error) we leave draftChatId undefined → edits fall back to a new send.
      if (result.chatId) {
        draftChatId = result.chatId;
      } else if (!isDm && result.messageId) {
        // Inbound chat id first (authenticated, zero-cost); per-send lookup
        // retry preserved — a missing channel may become resolvable later.
        draftChatId = inboundGroupChatId
          ? inboundGroupChatId
          : ((await client.resolveChannelChatId(to)) ?? undefined);
      } else {
        draftChatId = undefined;
      }
      draftChatIdResolved = true;
      accumulated = text;
      appliedDraftText = chunks[0];
      lastEditAt = now();
      if (sendOpts.progress === true) {
        if (draftMessageId && draftChatId) {
          progressDraftActive = true;
          progressDraftStale = false;
          placeholderConsumed = true;
        } else {
          progressDraftDisabled = true;
        }
      }
      return;
    }
    // The block itself exceeds the message cap → deliver as separate
    // (non-editable) messages. No draft is retained because an editable
    // draft can only hold one message's worth of content.
    for (const chunk of chunks) {
      await client.sendMessage({ to, text: chunk, isDm });
      stats.sends++;
    }
    draftMessageId = undefined;
    draftChatId = undefined;
    accumulated = "";
    appliedDraftText = undefined;
    })();
    sendNewInFlight = run;
    try {
      await run;
    } finally {
      if (sendNewInFlight === run) sendNewInFlight = null;
    }
  };

  /**
   * Edit the current draft (`draftMessageId` + `draftChatId`) with `richText`.
   * On a group-edit failure, attempt a one-shot recovery via
   * `listChatMessages` (the canonical chat id may differ). Returns `true` on
   * success, `false` on failure (caller decides whether to fall back to a
   * new send or delete a stray placeholder).
   */
  const editDraft = async (
    richText: string,
    editOpts: {
      throttle?: boolean;
      final?: boolean;
      allowShrink?: boolean;
      abortOnRotation?: boolean;
    } = {},
  ): Promise<EditOutcome> => {
    if (signal?.aborted) return { ok: false, reason: "aborted" };
    if (!draftMessageId || !draftChatId) return { ok: false, reason: "chat_id_unavailable" };
    if (appliedDraftText === richText) {
      stats.skippedUnchanged++;
      return { ok: true };
    }
    if (
      editOpts.allowShrink !== true &&
      appliedDraftText !== undefined &&
      richText.length < appliedDraftText.length
    ) {
      stats.skippedUnchanged++;
      return { ok: true };
    }
    if (!editOpts.throttle) {
      return performEdit(richText, { abortOnRotation: editOpts.abortOnRotation });
    }
    // An older, shorter draft arriving after a newer one is already applied
    // (or pending) must never overwrite it.
    const newestKnown = pendingDraftText ?? appliedDraftText;
    if (
      editOpts.allowShrink !== true &&
      newestKnown !== undefined &&
      newestKnown.length > richText.length &&
      newestKnown.startsWith(richText)
    ) {
      stats.coalesced++;
      return { ok: true };
    }
    if (editInFlight) {
      // Fold this block into the in-flight PUT: when that PUT settles the
      // waiter writes the newest pending text (or skips it if unchanged).
      stats.coalesced++;
      pendingDraftText = richText;
      pendingDraftIsFinal = pendingDraftIsFinal || Boolean(editOpts.final);
      if (editOpts.final) {
        wakeThrottle?.();
        wakeThrottle = undefined;
      }
      return editInFlight;
    }
    const run = (async (): Promise<EditOutcome> => {
      let target = richText;
      let isFinal = Boolean(editOpts.final);
      for (;;) {
        if (signal?.aborted) return { ok: false, reason: "aborted" };
        if (!isFinal && minEditIntervalMs > 0 && lastEditAt !== undefined) {
          const waitMs = lastEditAt + minEditIntervalMs - now();
          if (waitMs > 0) {
            const waited = await waitMsWithAbort(waitMs, {
              registerWake: (wake) => {
                wakeThrottle = wake;
              },
            });
            wakeThrottle = undefined;
            if (waited === "aborted" || signal?.aborted) {
              return { ok: false, reason: "aborted" };
            }
            if (editOpts.abortOnRotation && !isFinal && !pendingDraftIsFinal && isRotationPending()) {
              pendingDraftText = undefined;
              pendingDraftIsFinal = false;
              return { ok: false, reason: "rotated" };
            }
            if (pendingDraftText !== undefined) {
              target = pendingDraftText;
              isFinal = pendingDraftIsFinal;
              pendingDraftText = undefined;
              pendingDraftIsFinal = false;
            }
          }
        }
        if (signal?.aborted) return { ok: false, reason: "aborted" };
        if (editOpts.abortOnRotation && !isFinal && !pendingDraftIsFinal && isRotationPending()) {
          pendingDraftText = undefined;
          pendingDraftIsFinal = false;
          return { ok: false, reason: "rotated" };
        }
        if (appliedDraftText === target) {
          stats.skippedUnchanged++;
          return { ok: true };
        }
        const outcome = await performEdit(target, {
          abortOnRotation: editOpts.abortOnRotation && !isFinal,
        });
        if (!outcome.ok) return outcome;
        if (signal?.aborted) return { ok: false, reason: "aborted" };
        if (editOpts.abortOnRotation && !isFinal && !pendingDraftIsFinal && isRotationPending()) {
          pendingDraftText = undefined;
          pendingDraftIsFinal = false;
          return { ok: false, reason: "rotated" };
        }
        if (pendingDraftText === undefined) return { ok: true };
        target = pendingDraftText;
        isFinal = pendingDraftIsFinal;
        pendingDraftText = undefined;
        pendingDraftIsFinal = false;
      }
    })();
    editInFlight = run;
    try {
      return await run;
    } finally {
      if (editInFlight === run) editInFlight = null;
    }
  };

  /** Issue one edit call, honoring a Cliq 429 with a bounded backoff retry. */
  const performEdit = async (
    richText: string,
    performOpts?: {
      abortOnRotation?: boolean;
      target?: { messageId: string; chatId: string };
    },
  ): Promise<EditOutcome> => {
    const targetRef = performOpts?.target;
    const messageId = targetRef?.messageId ?? draftMessageId;
    const chatId = targetRef?.chatId ?? draftChatId;
    if (signal?.aborted) return { ok: false, reason: "aborted" };
    if (!messageId || !chatId) return { ok: false, reason: "chat_id_unavailable" };
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      if (performOpts?.abortOnRotation && isRotationPending()) {
        pendingDraftText = undefined;
        pendingDraftIsFinal = false;
        return { ok: false, reason: "rotated" };
      }
      try {
        await client.editMessage({
          chatId,
          messageId,
          text: richText,
        });
        stats.edits++;
        if (!targetRef) {
          appliedDraftText = richText;
          lastEditAt = now();
        }
        return { ok: true };
      } catch (err) {
        const rateLimited = readEditRateLimit(err);
        if (rateLimited && attempt < MAX_EDIT_RATE_LIMIT_RETRIES) {
          if (signal?.aborted) return { ok: false, reason: "aborted" };
          if (performOpts?.abortOnRotation && isRotationPending()) {
            pendingDraftText = undefined;
            pendingDraftIsFinal = false;
            return { ok: false, reason: "rotated" };
          }
          stats.rateLimitRetries++;
          const waited = await waitMsWithAbort(
            rateLimited.retryAfterMs ?? DEFAULT_EDIT_RATE_LIMIT_BACKOFF_MS,
          );
          if (waited === "aborted" || signal?.aborted) {
            return { ok: false, reason: "aborted" };
          }
          continue;
        }
        if (signal?.aborted) return { ok: false, reason: "aborted" };
        if (performOpts?.abortOnRotation && isRotationPending()) {
          pendingDraftText = undefined;
          pendingDraftIsFinal = false;
          return { ok: false, reason: "rotated" };
        }
        return await recoverEdit(richText, err, targetRef);
      }
    }
  };

  /**
   * One-shot group recovery for a failed edit: the canonical chat id may
   * differ from the resolved one (see `listChatMessages` in the module docs).
   */
  const recoverEdit = async (
    richText: string,
    cause: unknown,
    targetRef?: { messageId: string; chatId: string },
  ): Promise<EditOutcome> => {
    const messageId = targetRef?.messageId ?? draftMessageId;
    const chatId = targetRef?.chatId ?? draftChatId;
    if (!isDm && chatId && messageId) {
      try {
        const recent = await client.listChatMessages(chatId, { limit: 50 });
        const match = recent.find((m) => m.messageId === messageId);
        if (match && match.chatId && match.chatId !== chatId) {
          await client.editMessage({
            chatId: match.chatId,
            messageId,
            text: richText,
          });
          stats.edits++;
          if (!targetRef) {
            draftChatId = match.chatId;
            appliedDraftText = richText;
            lastEditAt = now();
          }
          return { ok: true };
        }
      } catch {
        // recovery failed — fall through
      }
    }
    return { ok: false, reason: "edit_failed", error: cause };
  };

  /**
   * Deliver a card reply (`payload.channelData.cliqCard`) through the
   * live-edit path. Cliq bot messages can't be edited to ADD buttons and
   * Zoho rejects DELETE for bot messages, so the card is sent as a NEW
   * message via `client.sendCard`; when a "thinking" placeholder is active
   * (`initialDraft`), it is then edited to the card's body text (or a minimal
   * marker) so it isn't left as `💭 …` and does NOT trigger the
   * stray-placeholder failure notice. `placeholderConsumed` is set true so the
   * inbound cleanup skips the placeholder. The draft is sealed (no further
   * in-place edits this turn) — a Cliq bot message either carries buttons OR
   * is editable text, not both, so the card is never an editable draft.
   *
   * Mirrors the card branch of `outbound-presentation.sendCliqPayload` (the
   * non-placeholder path) so the two delivery routes render identically: the
   * first text chunk rides with the card, any overflow chunks go as plain
   * messages.
   */
  /**
   * Deliver a reply payload that carries a media attachment (issue #237).
   *
   * Core hands final-block media to the dispatcher's `deliver` as
   * `mediaUrl` / `mediaUrls` on the reply payload; before this the field was
   * declared but never read, so an agent's `MEDIA:` directive was rendered
   * away and the user got text with no file. A Cliq attachment cannot be
   * edited into an existing message (the v2 multipart post always creates a
   * new message), so the placeholder/draft is reconciled the same way
   * {@link deliverCard} does: edited to the caption, or deleted.
   *
   * Returns `true` when the payload was handled here (the text path must not
   * run again for it), `false` when there is no media to send. A media
   * failure is counted and reported as `false` so the caller still delivers
   * the text — a lost attachment must never swallow the answer too.
   */
  const deliverMedia = async (
    payload: { text?: string; mediaUrl?: string; mediaUrls?: string[] },
  ): Promise<boolean> => {
    const sources = [
      ...(payload.mediaUrl ? [payload.mediaUrl] : []),
      ...(Array.isArray(payload.mediaUrls) ? payload.mediaUrls : []),
    ]
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter((entry) => entry.length > 0);
    const unique = [...new Set(sources)];
    if (unique.length === 0) return false;

    const rawText = payload.text ?? "";
    const richText = rawText ? markdownToCliq(rawText) : "";
    const chunks = richText ? chunkMessage(richText, limit) : [];
    // The caption rides along with the FIRST attachment; any overflow text
    // follows as plain messages.
    const caption = chunks[0] || undefined;

    // When an editable placeholder/draft is live it already occupies a
    // message slot ABOVE the attachment, and it is reconciled below by being
    // edited to the reply text. Passing the same text as the upload caption
    // as well would show the sentence twice (observed live 2026-09-08: the
    // draft edit and the `send media` caption both carried the identical
    // 32-character text). In that case the draft carries the text and the
    // file is posted without a caption.
    const draftCarriesText =
      !finalDeliveryNew &&
      Boolean(
        (opts.initialDraft || progressDraftActive || progressDraftStale) &&
          draftMessageId &&
          opts.initialDraftEditable !== false,
      ) && Boolean(caption);
    const uploadCaption = draftCarriesText ? undefined : caption;

    let delivered = 0;
    for (const [index, mediaUrl] of unique.entries()) {
      try {
        const attachment = await loadCliqMediaAttachment({
          mediaUrl,
          maxBytes: DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES,
          mediaReadFile,
        });
        await client.sendMediaMessage({
          to,
          isDm,
          ...(index === 0 && uploadCaption ? { text: uploadCaption } : {}),
          attachment,
        });
        stats.mediaSends++;
        delivered++;
      } catch {
        stats.mediaFailures++;
      }
    }
    if (delivered === 0) return false; // fall back to the text path

    for (let i = 1; i < chunks.length; i++) {
      await client.sendMessage({ to, text: chunks[i], isDm });
      stats.sends++;
    }

    // Reconcile the placeholder/draft: a media post is always a NEW message,
    // so the draft must not linger as `💭 …` nor trip the stray-placeholder
    // failure notice (issue #240 covers the same contract for tool sends).
    if ((opts.initialDraft || progressDraftActive || progressDraftStale || finalDeliveryNew) && draftMessageId) {
      placeholderConsumed = true;
      if (finalDeliveryNew) {
        await retireDraftAfterNewSend();
        return true;
      }
      const chatId = await resolveDraftChatId();
      if (chatId && opts.initialDraftEditable !== false) {
        const finalText = caption ?? CLIQ_CARD_PLACEHOLDER_FINAL;
        try {
          await client.editMessage({
            chatId,
            messageId: draftMessageId,
            text: finalText,
          });
          stats.edits++;
        } catch {
          await safeDeleteDraft();
        }
      } else if (chatId) {
        await safeDeleteDraft();
      }
      sealDraft();
    }
    return true;
  };

  const deliverCard = async (
    payload: { text?: string; channelData?: unknown },
  ): Promise<boolean> => {
    const card = isCliqCardChannelData(payload.channelData)
      ? (payload.channelData["cliqCard"] as CliqRenderedCard)
      : null;
    const buttons = card?.buttons;
    const theme = card?.theme;
    const pollOptions = card?.pollOptions;
    const hasCard =
      (buttons && buttons.length > 0) ||
      (theme === "poll" && pollOptions && pollOptions.length > 0);
    if (!hasCard) return false; // not a card — fall through to the text path

    // The card body text lives on `payload.text` for agent-presentation
    // cards (rendered there by `renderCliqPresentation`) and may live on
    // `card.text` for command cards that set a title/body directly. Prefer
    // the payload text (the runtime-combined reply text) and fall back to
    // the card's own body so a title-only card still ships its text.
    const rawText = payload.text ?? card?.text ?? "";
    const richText = rawText ? markdownToCliq(rawText) : "";
    const chunks = richText ? chunkMessage(richText, limit) : [];
    const firstText = chunks[0] || undefined;

    await client.sendCard({
      to,
      isDm,
      ...(firstText ? { text: firstText } : {}),
      ...(buttons && buttons.length > 0 ? { buttons } : {}),
      ...(theme ? { theme } : {}),
      ...(pollOptions && pollOptions.length > 0 ? { pollOptions } : {}),
    });
    stats.sends++;
    // Overflow chunks (text beyond the 5000-char cap) go as plain messages.
    for (let i = 1; i < chunks.length; i++) {
      await client.sendMessage({ to, text: chunks[i], isDm });
      stats.sends++;
    }

    // Reconcile the placeholder (if any): edit it to the card's body text or
    // a minimal marker so it doesn't linger as `💭 …` nor trigger the
    // stray-placeholder → failure-notice cleanup.
    if ((opts.initialDraft || progressDraftActive || progressDraftStale || finalDeliveryNew) && draftMessageId) {
      placeholderConsumed = true;
      if (finalDeliveryNew) {
        await retireDraftAfterNewSend();
        return true;
      }
      const chatId = await resolveDraftChatId();
      if (chatId && opts.initialDraftEditable !== false) {
        const finalText = firstText ?? CLIQ_CARD_PLACEHOLDER_FINAL;
        try {
          await client.editMessage({
            chatId,
            messageId: draftMessageId,
            text: finalText,
          });
          stats.edits++;
        } catch {
          await safeDeleteDraft();
        }
      } else if (chatId) {
        await safeDeleteDraft();
      }
      sealDraft();
    }
    return true;
  };

  if (!opts.enabled) {
    // Legacy: each block (or the single final reply) is its own message.
    // Chunk against the limit so a long single reply isn't rejected by Cliq.
    // When `initialDraft` is set, the FIRST deliver edits the placeholder
    // into the final reply instead of sending a new message (no stray
    // placeholder); subsequent delivers (rare in legacy mode) send fresh.
    let firstDeliverDone = false;
    return attach(async (payload, info) => {
      if (signal?.aborted) return;
      // A card reply (channelData.cliqCard) bypasses the text path — Cliq
      // cards carry buttons and must be sent via sendCard, not edited in
      // place. Without this a command menu (/model, /models) with little/no
      // top-level text would be dropped (empty-text no-op) and the
      // placeholder would then be turned into the failure notice.
      if (await deliverCard(payload)) return;
      // A media payload posts the attachment (with the text as caption) and
      // reconciles the draft itself — issue #237.
      if (await deliverMedia(payload)) return;
      const text = payload.text;
      if (!text) return;
      const rich = markdownToCliq(text);
      const chunks = chunkMessage(rich, limit);

      if (opts.initialDraft && draftMessageId && !firstDeliverDone) {
        firstDeliverDone = true;
        placeholderConsumed = true;
        if (finalDeliveryNew && !info?.failureNotice) {
          await sendFinalAsNewOrFallback(chunks, {
            canEditFallback: opts.initialDraftEditable !== false,
            allowShrink: false,
          });
          return;
        }
        if (opts.initialDraftEditable === false) {
          await safeDeleteDraft();
          await runFallback("draft_uneditable", undefined, async () => {
            sealDraft();
            for (const chunk of chunks) {
              await client.sendMessage({ to, text: chunk, isDm });
              stats.sends++;
            }
          });
        } else {
          const chatId = await resolveDraftChatId();
          const edited = chatId
            ? await editDraft(chunks[0])
            : { ok: false as const, reason: "chat_id_unavailable" as const };
          if (edited.ok) {
            for (let i = 1; i < chunks.length; i++) {
              await client.sendMessage({ to, text: chunks[i], isDm });
              stats.sends++;
            }
            sealDraft();
            return;
          }
          if (edited.reason === "aborted" || edited.reason === "rotated") return;
          stats.editFailures++;
          await safeDeleteDraft();
          await runFallback(edited.reason, edited.error, async () => {
            sealDraft();
            for (const chunk of chunks) {
              await client.sendMessage({ to, text: chunk, isDm });
              stats.sends++;
            }
          });
        }
      } else {
        for (const chunk of chunks) {
          await client.sendMessage({ to, text: chunk, isDm });
          stats.sends++;
        }
      }
    });
  }

  /**
   * Retire a superseded draft reference without touching the newly active
   * draft state (mirrors deferred retirement in Core/Telegram/Slack while
   * keeping Zoho Cliq's edit fallback and redacted unretired warning).
   */
  const retireDraftRef = async (
    ref: { messageId: string; chatId?: string; label: string },
    retireOpts?: { fallbackText?: string; allowEditFallback?: boolean },
  ): Promise<void> => {
    let deleted = false;
    if (ref.chatId) {
      try {
        deleted = await cleanupDeleteMessage(client, {
          chatId: ref.chatId,
          messageId: ref.messageId,
        });
      } catch {
        deleted = false;
      }
    }
    if (deleted) return;
    if (retireOpts?.allowEditFallback === false) {
      opts.logger?.warn?.(
        `[cliq] ${ref.label} unretired: target=${targetKind} messageId=${ref.messageId} delete=failed edit=skipped_uneditable`,
      );
      return;
    }
    const outcome: EditOutcome = ref.chatId
      ? await performEdit(retireOpts?.fallbackText ?? CLIQ_CARD_PLACEHOLDER_FINAL, {
          target: { messageId: ref.messageId, chatId: ref.chatId },
        })
      : { ok: false, reason: "chat_id_unavailable" };
    if (outcome.ok || outcome.reason === "aborted" || outcome.reason === "rotated") return;
    const editDetail = outcome.error
      ? formatCleanupEditErrorForLog(outcome.error)
      : outcome.reason;
    opts.logger?.warn?.(
      `[cliq] ${ref.label} unretired: target=${targetKind} messageId=${ref.messageId} delete=failed edit=${editDetail}`,
    );
  };

  /**
   * Freeze the active progress (or placeholder) draft after a steer or
   * follow-up admission on this lane (issue #432), wait out the throttle
   * window (`resetMessage("keep")` semantics from Slack), send the replacement
   * draft FIRST (deferred retirement from Telegram
   * `rotateToNewMessageDeferringDelete`, Slack `lifecycle.retire(..., { defer: true })`,
   * and Cliq learning 185), and only then retire the previous draft so a
   * failed send or arriving final reply never deletes the active bubble early.
   */
  const rotateProgressDraft = async (
    initialText: string,
    rotateOpts: { flush: boolean },
  ): Promise<void> => {
    pendingRotationText = initialText;
    pendingRotationFlush = pendingRotationFlush || rotateOpts.flush;
    rotationTextSent = false;
    const run = (async () => {
      if (signal?.aborted || finalReplyEntered) return;
      if (!pendingRotationFlush && minEditIntervalMs > 0 && lastEditAt !== undefined) {
        const waitMs = lastEditAt + minEditIntervalMs - now();
        if (waitMs > 0) {
          const waited = await waitMsWithAbort(waitMs, {
            registerWake: (wake) => {
              wakeRotationWait = wake;
            },
          });
          wakeRotationWait = undefined;
          if (waited === "aborted" || signal?.aborted || finalReplyEntered) return;
        }
      }
      const superseded = draftMessageId
        ? {
            messageId: draftMessageId,
            chatId: draftChatId ?? (await resolveDraftChatId()),
            label:
              progressDraftActive || progressDraftStale
                ? "progress draft"
                : "thinking placeholder",
          }
        : undefined;
      if (!isDm) {
        let nextChatId: string | undefined;
        if (inboundGroupChatId) {
          nextChatId = inboundGroupChatId;
        } else {
          try {
            nextChatId = (await client.resolveChannelChatId(to)) ?? undefined;
          } catch {
            nextChatId = undefined;
          }
        }
        if (!nextChatId) {
          progressDraftDisabled = true;
          return;
        }
        draftChatId = nextChatId;
        draftChatIdResolved = true;
      }
      consumeRotation();
      const targetText = pendingRotationText ?? initialText;
      pendingRotationText = undefined;
      pendingRotationFlush = false;
      rotationTextSent = true;
      try {
        await sendNew(targetText, {
          rendered: true,
          progress: true,
          retryRateLimit: true,
        });
      } catch (err) {
        // Keep the superseded draft intact and leave rotation armed so the
        // next progress update retries a new send instead of editing above the steer.
        rotatePending = true;
        throw err;
      }
      if (signal?.aborted) return;
      if (superseded && superseded.messageId !== draftMessageId) {
        placeholderConsumed = true;
        await retireDraftRef(superseded, {
          fallbackText: CLIQ_CARD_PLACEHOLDER_FINAL,
          allowEditFallback: opts.initialDraftEditable !== false,
        });
      }
    })();
    rotationInFlight = run;
    try {
      await run;
    } finally {
      wakeRotationWait = undefined;
      if (rotationInFlight === run) {
        rotationInFlight = null;
        rotationTextSent = false;
        pendingRotationText = undefined;
        pendingRotationFlush = false;
      }
    }
  };

  const returned = async (
    payload: {
      text?: string;
      mediaUrl?: string;
      mediaUrls?: string[];
      channelData?: unknown;
    },
    info?: LiveEditDeliverInfo,
  ) => {
    if (signal?.aborted) return;
    const isFinalBlock = info?.final === true || info?.kind === "final";
    const isSnapshot = info?.snapshot === true;
    const isProgress = info?.progress === true;
    const shouldDeliverFinalAsNew =
      finalDeliveryNew &&
      !isProgress &&
      !isSnapshot &&
      info?.failureNotice !== true &&
      isFinalBlock;
    const hasReplyContent = Boolean(
      payload.text || payload.mediaUrl || payload.mediaUrls?.length || payload.channelData,
    );
    if (!isProgress && !isSnapshot && hasReplyContent) {
      finalReplyEntered = true;
      wakeRotationWait?.();
      wakeRotationWait = undefined;
    }
    if (opts.uneditableGroupPlaceholderSent && !isProgress && !isSnapshot && hasReplyContent) {
      // Close the progress lane before waiting: later events must not post
      // after the answer, including card-only and media-only replies.
      replyStarted = true;
      if (uneditableProgressInFlight) await uneditableProgressInFlight.catch(() => {});
    }
    if (rotationInFlight) {
      if (isProgress && !rotationTextSent && payload.text) {
        const rich = info?.rendered === true ? payload.text : markdownToCliq(payload.text);
        const clipped = clipRenderedToLimit(rich);
        if (clipped) {
          pendingRotationText = clipped;
          pendingRotationFlush = pendingRotationFlush || info?.flush === true;
          if (info?.flush === true) {
            wakeRotationWait?.();
            wakeRotationWait = undefined;
          }
          await rotationInFlight.catch(() => {});
          return;
        }
      }
      await rotationInFlight.catch(() => {});
      if (signal?.aborted) return;
    }
    if (sendNewInFlight) {
      await sendNewInFlight.catch(() => {});
      if (signal?.aborted) return;
    }
    const hadProgressDraft = progressDraftActive || progressDraftStale;
    const allowShrink = isProgress || hadProgressDraft;
    if (await deliverCard(payload)) return;
    // Media rides the multipart path, never a live edit: a Cliq attachment
    // cannot be edited into an existing message. A progress draft keeps its
    // own preview lifecycle, so media is only posted for real reply blocks.
    if (!isProgress && (await deliverMedia(payload))) return;
    const text = payload.text;
    if (!text) return;

    if (!isProgress && opts.initialDraftEditable === false && draftMessageId) {
      if (shouldDeliverFinalAsNew) {
        const chunks = chunkMessage(markdownToCliq(text), limit);
        await sendFinalAsNewOrFallback(chunks, {
          canEditFallback: false,
          allowShrink: false,
        });
        return;
      }
      placeholderConsumed = true;
      await safeDeleteDraft();
      await runFallback("draft_uneditable", undefined, async () => {
        sealDraft();
        await sendNew(text);
      });
      return;
    }

    if (isProgress) {
      if (opts.uneditableGroupPlaceholderSent && replyStarted) return;
      const rich = info?.rendered === true ? text : markdownToCliq(text);
      const clipped = clipRenderedToLimit(rich);
      if (!clipped) return;
      if (progressDraftDisabled) {
        // Zoho sometimes accepts a bot placeholder with HTTP 204 and returns
        // no message id. Never guess another message's id from history. On a
        // directed group turn, allow one bounded progress update as a new
        // message, but never send updates for silent/unmentioned turns.
        if (
          isDm ||
          !opts.uneditableGroupPlaceholderSent ||
          !opts.allowUneditableGroupProgress ||
          uneditableProgressAttempted
        ) return;
        uneditableProgressAttempted = true;
        uneditableProgressInFlight = (async () => {
          await client.sendMessage({ to, text: clipped, isDm: false });
          stats.sends++;
        })();
        await uneditableProgressInFlight;
        return;
      }
      if (opts.initialDraft && opts.initialDraftEditable === false) {
        progressDraftDisabled = true;
        return;
      }
      if (!draftMessageId) {
        // Consume any pending rotation signal before posting the first draft so
        // it cannot spuriously rotate a message that is already below the steer.
        consumeRotation();
        if (!isDm) {
          if (inboundGroupChatId) {
            draftChatId = inboundGroupChatId;
            draftChatIdResolved = true;
          } else {
            try {
              draftChatId = (await client.resolveChannelChatId(to)) ?? undefined;
            } catch {
              draftChatId = undefined;
            }
            draftChatIdResolved = true;
          }
          if (!draftChatId) {
            progressDraftDisabled = true;
            return;
          }
        }
        await sendNew(clipped, { rendered: true, progress: true });
        return;
      }
      if (isRotationPending()) {
        if (editInFlight) {
          rotatePending = true;
          pendingRotationText = clipped;
          pendingRotationFlush = pendingRotationFlush || info?.flush === true;
          wakeThrottle?.();
          wakeThrottle = undefined;
          await editInFlight.catch(() => {});
          if (signal?.aborted || finalReplyEntered) return;
          if (rotationInFlight) {
            await rotationInFlight.catch(() => {});
            return;
          }
          if (isRotationPending()) {
            await rotateProgressDraft(pendingRotationText ?? clipped, {
              flush: pendingRotationFlush || info?.flush === true,
            });
          }
          return;
        }
        await rotateProgressDraft(clipped, { flush: info?.flush === true });
        return;
      }
      if (!draftChatId) {
        const chatId = await resolveDraftChatId();
        if (!chatId) {
          stats.editFailures++;
          progressDraftDisabled = true;
          return;
        }
      }
      const progressOutcome = await editDraft(clipped, {
        throttle: info?.flush !== true,
        final: info?.flush === true,
        allowShrink: true,
        abortOnRotation: true,
      });
      if (progressOutcome.ok) {
        progressDraftActive = true;
        placeholderConsumed = true;
        return;
      }
      if (progressOutcome.reason === "aborted") return;
      if (progressOutcome.reason === "rotated") {
        if (rotationInFlight) {
          await rotationInFlight.catch(() => {});
          return;
        }
        if (pendingRotationText !== undefined) return;
        await rotateProgressDraft(clipped, { flush: info?.flush === true });
        return;
      }
      if (pendingRotationText !== undefined || isRotationPending()) {
        if (rotationInFlight) {
          await rotationInFlight.catch(() => {});
        } else if (pendingRotationText === undefined) {
          await rotateProgressDraft(clipped, { flush: info?.flush === true });
        }
        return;
      }
      stats.editFailures++;
      progressDraftActive = false;
      progressDraftStale = Boolean(draftMessageId);
      progressDraftDisabled = true;
      return;
    }

    if (isSnapshot) {
      const placeholderLength = opts.initialDraft?.text?.trim().length ?? 0;
      if (
        opts.initialDraft &&
        !placeholderConsumed &&
        text.trim().length <= placeholderLength
      ) {
        stats.skippedUnchanged++;
        return;
      }
      if (
        latestSnapshot &&
        text.length <= latestSnapshot.length &&
        latestSnapshot.startsWith(text)
      ) {
        stats.skippedUnchanged++;
        return;
      }
      latestSnapshot = text;
    } else if (accumulated && !(shouldDeliverFinalAsNew && draftMessageId)) {
      const lastBlock = accumulated.includes("\n\n")
        ? accumulated.slice(accumulated.lastIndexOf("\n\n") + 2)
        : accumulated;
      if (text === lastBlock) {
        stats.skippedUnchanged++;
        return;
      }
    }

    if (!draftMessageId) {
      if (isSnapshot) return;
      await sendNew(text);
      return;
    }

    const base =
      hadProgressDraft || (shouldDeliverFinalAsNew && draftMessageId && !accumulated)
        ? ""
        : (accumulated || latestSnapshot);
    const candidate = isSnapshot
      ? text
      : hadProgressDraft
        ? text
        : base && text.startsWith(base)
          ? text
          : base && base.startsWith(text) && text.length < base.length
            ? base
            : base
              ? `${base}\n\n${text}`
              : text;
    if (
      !isSnapshot &&
      !hadProgressDraft &&
      !(shouldDeliverFinalAsNew && draftMessageId) &&
      base &&
      candidate === base &&
      text.length < base.length
    ) {
      stats.skippedUnchanged++;
      return;
    }
    const richCandidate = markdownToCliq(candidate);
    if (isSnapshot && richCandidate.length > limit) return;

    if (shouldDeliverFinalAsNew && draftMessageId) {
      const chunks = chunkMessage(richCandidate, limit);
      await sendFinalAsNewOrFallback(chunks, {
        canEditFallback: opts.initialDraftEditable !== false,
        allowShrink: allowShrink || (!accumulated && Boolean(latestSnapshot)),
      });
      return;
    }

    if (richCandidate.length > limit) {
      // Accumulated text would overflow the current draft's cap.
      if ((opts.initialDraft && !accumulated) || hadProgressDraft) {
        // The placeholder is still the draft (nothing accumulated yet) and
        // the FIRST block alone overflows: edit the placeholder with the
        // first chunk and send the rest as fresh messages, then seal.
        placeholderConsumed = true;
        const chunks = chunkMessage(richCandidate, limit);
        const chatId = await resolveDraftChatId();
        const edited = chatId
          ? await editDraft(chunks[0], {
              final: isFinalBlock || hadProgressDraft,
              allowShrink: hadProgressDraft,
            })
          : { ok: false as const, reason: "chat_id_unavailable" as const };
        if (edited.ok) {
          for (let i = 1; i < chunks.length; i++) {
            await client.sendMessage({ to, text: chunks[i], isDm });
            stats.sends++;
          }
          sealDraft();
          return;
        }
        if (edited.reason === "aborted" || edited.reason === "rotated") return;
        stats.editFailures++;
        await safeDeleteDraft();
        await runFallback(edited.reason, edited.error, async () => {
          sealDraft();
          for (const chunk of chunks) {
            await client.sendMessage({ to, text: chunk, isDm });
            stats.sends++;
          }
        });
        return;
      }
      // Normal overflow: seal the current draft and start a fresh message
      // with just this block.
      await sendNew(text);
      return;
    }

    if (!draftChatId) {
      // No chatId to edit with. When an `initialDraft` is present we resolve
      // it lazily; if still missing, delete the placeholder and send fresh
      // (no stray `💭 …`). Otherwise (a DM send that didn't return one) fall
      // back to sending the accumulated text as a new message.
      if (opts.initialDraft) {
        const chatId = await resolveDraftChatId();
        if (!chatId) {
          stats.editFailures++;
          placeholderConsumed = true;
          await safeDeleteDraft();
          await runFallback("chat_id_unavailable", undefined, async () => {
            draftMessageId = undefined;
            draftChatId = undefined;
            appliedDraftText = undefined;
            await sendNew(candidate);
          });
          return;
        }
      } else {
        await sendNew(candidate);
        return;
      }
    }

    // Record the newest accumulated text BEFORE awaiting the (possibly
    // throttled) edit: a later block must build on this content even while
    // this edit is still waiting for its throttle window.
    const hadPlaceholderPending = Boolean(opts.initialDraft) && !placeholderConsumed;
    if (!isSnapshot) accumulated = candidate;
    const edited = await editDraft(richCandidate, {
      throttle: true,
      final: isFinalBlock,
      allowShrink,
    });
    if (edited.ok) {
      if (hadPlaceholderPending) placeholderConsumed = true;
      progressDraftActive = false;
      progressDraftStale = false;
      return;
    }
    if (edited.reason === "aborted") return;
    if (edited.reason === "rotated") {
      placeholderConsumed = true;
      await deleteProgressDraft(CLIQ_CARD_PLACEHOLDER_FINAL, {
        anyDraft: true,
        allowEditFallback: opts.initialDraftEditable !== false,
        label: hadProgressDraft ? "progress draft" : "thinking placeholder",
      });
      if (signal?.aborted) return;
      await sendNew(candidate);
      return;
    }
    if (!isSnapshot) accumulated = candidate;
    stats.editFailures++;
    if (hadPlaceholderPending || hadProgressDraft) {
      placeholderConsumed = true;
      await safeDeleteDraft();
    }
    await runFallback(
      edited.reason,
      edited.error,
      async () => {
        sealDraft();
        await sendNew(candidate);
      },
    );
  };

  return attach(returned);
}

/** Expose the per-turn send/edit/failure counts (mainly for tests + diagnostics). */
export function getLiveEditDeliverStats(
  deliver: ReturnType<typeof createLiveEditDeliver>,
): LiveEditDeliverStats | undefined {
  return (deliver as unknown as { __stats?: LiveEditDeliverStats }).__stats;
}

export async function deletePlaceholderDraft(opts: {
  client: Pick<CliqClient, "resolveChannelChatId" | "deleteMessage" | "editMessage"> &
    Partial<Pick<CliqClient, "deletePlaceholderCleanup">>;
  draft: { messageId: string; chatId?: string };
  to: string;
  isDm: boolean;
  onError?: (err: unknown, info: { kind: string }) => void;
  logger?: CliqLogger;
}): Promise<void> {
  const { client, draft, to, isDm, onError, logger } = opts;
  let chatId = draft.chatId;
  if (!chatId && !isDm) {
    try {
      chatId = (await client.resolveChannelChatId(to)) ?? undefined;
    } catch (err) {
      onError?.(err, { kind: "thinking-placeholder-cleanup-resolve" });
      return;
    }
  }
  if (!chatId) return;
  let deleted = false;
  let deleteOutcome: "unsupported" | "skipped_or_false" | "failed" = "skipped_or_false";
  try {
    deleted = await cleanupDeleteMessage(client, { chatId, messageId: draft.messageId });
  } catch (err) {
    if (isDeleteUnsupportedError(err)) {
      deleteOutcome = "unsupported";
    } else {
      deleteOutcome = "failed";
      onError?.(err, { kind: "thinking-placeholder-cleanup" });
    }
  }
  if (deleted) return;
  try {
    await client.editMessage({
      chatId,
      messageId: draft.messageId,
      text: CLIQ_CARD_PLACEHOLDER_FINAL,
    });
  } catch (err) {
    logger?.warn?.(
      `[cliq] thinking placeholder unretired: chatId=${chatId} messageId=${draft.messageId} delete=${deleteOutcome} edit=${formatCleanupEditErrorForLog(err)}`,
    );
    onError?.(err, { kind: "thinking-placeholder-cleanup" });
  }
}

/**
 * Edit the status card's title text in place to advance it to the next phase
 * (e.g. `💭 thinking…` → `⚙️ generating…`). Used by the inbound path's
 * `thinking.mode === "card"` flow to transition the status card through
 * explicit phases as the turn progresses (the card is posted with the
 * "thinking" phase title, then edited to the "generating" phase title right
 * before the agent turn dispatches; the final reply is the "done" phase,
 * handled by the live-edit deliver's edit-into-reply). Best-effort: a failed
 * edit (or an unresolvable chat id for a group post) is swallowed + reported
 * via `onError` so a phase transition never breaks or delays the turn. Resolves
 * the chat id lazily for group posts (the card send response carries no
 * chatId) — the resolution is cached on the client, so the live-edit
 * deliver's later edit reuses it.
 */
export async function editStatusCardPhase(opts: {
  client: Pick<CliqClient, "editMessage" | "resolveChannelChatId">;
  draft: { messageId: string; chatId?: string };
  /** Raw Cliq id the card was addressed to (channel unique name for groups). */
  to: string;
  /** Whether the card was a DM (carries a chatId in the send response) or a group post. */
  isDm: boolean;
  /** The next phase's title text to edit the card into. */
  text: string;
  onError?: (err: unknown, info: { kind: string }) => void;
}): Promise<void> {
  const { client, draft, to, isDm, text, onError } = opts;
  if (!text) return;
  let chatId = draft.chatId;
  if (!chatId && !isDm) {
    try {
      chatId = (await client.resolveChannelChatId(to)) ?? undefined;
    } catch (err) {
      onError?.(err, { kind: "thinking-card-phase-resolve" });
      return;
    }
  }
  if (!chatId) return;
  try {
    await client.editMessage({ chatId, messageId: draft.messageId, text });
  } catch (err) {
    onError?.(err, { kind: "thinking-card-phase" });
  }
}

/**
 * Whether the `initialDraft` placeholder's fate was resolved by a `deliver`
 * call (`true`), or whether it is still sitting untouched as `💭 …` waiting
 * for the caller to clean it up (`false`). Returns `true` when no
 * `initialDraft` was supplied (nothing to clean up).
 */
export function getLiveEditPlaceholderConsumed(
  deliver: ReturnType<typeof createLiveEditDeliver>,
): boolean {
  return (
    (deliver as unknown as { __placeholderConsumed?: () => boolean }).__placeholderConsumed?.() ??
    true
  );
}

export function getLiveEditProgressDraftActive(
  deliver: ReturnType<typeof createLiveEditDeliver>,
): boolean {
  return (
    (deliver as unknown as { __progressActive?: () => boolean }).__progressActive?.() ??
    false
  );
}

export async function clearLiveEditProgressDraft(
  deliver: ReturnType<typeof createLiveEditDeliver>,
): Promise<void> {
  await (deliver as unknown as { __clearProgress?: () => Promise<void> }).__clearProgress?.();
}

export async function deleteLiveEditProgressDraft(
  deliver: ReturnType<typeof createLiveEditDeliver>,
): Promise<void> {
  await (deliver as unknown as { __deleteProgress?: () => Promise<void> }).__deleteProgress?.();
}
