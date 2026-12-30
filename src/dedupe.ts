/**
 * Inbound message idempotency / de-duplication for the Cliq webhook.
 *
 * Cliq (via the Deluge bot handler) can redeliver a message: a slow agent
 * round-trip, a gateway restart between ack and dispatch, or a network blip
 * can all cause the same `messageId` to arrive more than once. Without dedupe
 * the agent would answer twice and side effects (tools, writes) would rerun.
 *
 * We use the SDK's `createClaimableDedupe` guard (the same primitive the
 * bundled Zalo and Nextcloud Talk channels use) in **memory-only** mode: no
 * `pluginId`/`stateMaxEntries` are passed, so it falls back to an in-process
 * TTL/LRU cache rather than the SQLite-backed plugin-state store. This covers
 * the common case — redelivery within the same gateway process — which is the
 * case that matters in practice (Cliq's redelivery window is short, and the
 * durable-before-ack policy already makes a crash mid-dispatch retryable by
 * returning 5xx before the slot is recorded).
 *
 * Semantics:
 *   - `claimCliqMessage` → `"claimed"` (yours to process), `"duplicate"`
 *     (already handled, ack and stop), or `"inflight"` (another request is
 *     processing the same id right now, ack and stop).
 *   - On successful dispatch → `commitCliqMessage` so future redeliveries
 *     within the TTL are dropped.
 *   - On retryable failure → `releaseCliqMessage` so the next redelivery can
 *     re-enter the pipeline (the slot is not recorded).
 *
 * The dedupe key prefers a native Cliq `message.id`, then a Deluge-minted
 * `evt:` transport identity (issue #196). Content-derived fallback identities
 * (`syn:` / composite) are retained only for Cliq's short practical
 * redelivery window, while real message ids and `evt:` ids use the longer
 * replay-protection TTL.
 */

import { createHash } from "node:crypto";
import { createClaimableDedupe } from "openclaw/plugin-sdk/persistent-dedupe";
import type { ClaimableDedupe } from "openclaw/plugin-sdk/persistent-dedupe";
import type { ParsedCliqInbound } from "./inbound.js";

/** TTL for real Cliq message ids and plugin-owned event ids. */
const CLIQ_DEDUPE_TTL_MS = 30 * 60 * 1000;
const CLIQ_CONTENT_DEDUPE_TTL_MS = 60 * 1000;
/** Max entries retained across each in-memory dedupe cache. */
const CLIQ_DEDUPE_MEMORY_MAX_SIZE = 5000;

let longLivedDedupe: ClaimableDedupe | null = null;
let contentDedupe: ClaimableDedupe | null = null;

function getLongLivedCliqDedupe(): ClaimableDedupe {
  if (!longLivedDedupe) {
    longLivedDedupe = createClaimableDedupe({
      ttlMs: CLIQ_DEDUPE_TTL_MS,
      memoryMaxSize: CLIQ_DEDUPE_MEMORY_MAX_SIZE,
    });
  }
  return longLivedDedupe;
}

function getContentCliqDedupe(): ClaimableDedupe {
  if (!contentDedupe) {
    contentDedupe = createClaimableDedupe({
      ttlMs: CLIQ_CONTENT_DEDUPE_TTL_MS,
      memoryMaxSize: CLIQ_DEDUPE_MEMORY_MAX_SIZE,
    });
  }
  return contentDedupe;
}

/**
 * Build the dedupe key for an inbound Cliq message.
 *
 * Prefers the Cliq `messageId` (stable across redeliveries). When absent,
 * falls back to a `sender:chat:text` composite so the same payload replayed
 * by Cliq is still caught. Returns `null` only when there is nothing stable
 * to key on (no message id AND no sender/chat AND no text AND no attachment
 * names), in which case dedupe is skipped for that message.
 *
 * A caption-less file message (bot Message handler delivers `attachments` as
 * bare file-name strings — issue #84) has an empty `messageId` and empty
 * text, so the text composite would be `null`. We extend the fallback to
 * incorporate the attachment names (`sender:chat:file:<names>`) so Cliq's
 * ~20 s retries of the same upload are deduped as `duplicate`/`inflight`
 * rather than re-dispatched (which would otherwise trip a
 * "reply session initialization conflicted" loop).
 *
 * A composite key (and the `syn:` synthetic id built from the same material)
 * identifies message *content*, not a message: two deliberate `/status`
 * commands share one key. Such keys are therefore claimed against the
 * short-TTL guard, so only a redelivery is suppressed (issue #114).
 */
export function buildCliqDedupeKey(
  parsed: ParsedCliqInbound,
  account: { accountId: string | null },
): string | null {
  const ns = account.accountId ?? "default";
  if (parsed.messageId) return `cliq:${ns}:mid:${parsed.messageId}`;
  const sender = parsed.senderId || "";
  const chat = parsed.chatId || "";
  if (!sender || !chat) return null;
  const text = parsed.text || "";
  if (text) return `cliq:${ns}:cmp:${sender}:${chat}:${text}`;
  const names = parsed.attachments
    .map((a) => a.fileName?.trim())
    .filter((v): v is string => Boolean(v))
    .join(",");
  if (names) return `cliq:${ns}:cmp:${sender}:${chat}:file:${names}`;
  return null;
}

export type CliqDedupeClaimKind = "claimed" | "duplicate" | "inflight";

const CLIQ_SYNTHETIC_ID_PREFIX = "syn:";
const CLIQ_EVENT_ID_PREFIX = "evt:";

function usesContentDedupe(parsed: ParsedCliqInbound): boolean {
  if (parsed.messageId.startsWith(CLIQ_EVENT_ID_PREFIX)) return false;
  return (
    !parsed.messageId || parsed.messageId.startsWith(CLIQ_SYNTHETIC_ID_PREFIX)
  );
}

function resolveCliqDedupe(parsed: ParsedCliqInbound): ClaimableDedupe {
  return usesContentDedupe(parsed)
    ? getContentCliqDedupe()
    : getLongLivedCliqDedupe();
}

/**
 * Claim a Cliq message for processing. Returns `null` when there is no stable
 * key to dedupe on (caller should proceed without dedupe). The returned
 * `key` must be passed to `commitCliqMessage`/`releaseCliqMessage` so the
 * caller does not have to recompute it.
 */
export async function claimCliqMessage(
  parsed: ParsedCliqInbound,
  account: { accountId: string | null },
): Promise<{ kind: CliqDedupeClaimKind; key: string | null } | null> {
  const key = buildCliqDedupeKey(parsed, account);
  if (!key) return null;
  const result = await resolveCliqDedupe(parsed).claim(key);
  return { kind: result.kind, key };
}

/** Record a claimed message as processed so future redeliveries are dropped. */
export async function commitCliqMessage(key: string | null): Promise<void> {
  if (!key) return;
  await resolveCliqDedupeForKey(key).commit(key);
}

/**
 * Release a claimed message without recording it, so the next redelivery can
 * re-enter the pipeline. Use on retryable dispatch failures.
 */
export function releaseCliqMessage(key: string | null, error?: unknown): void {
  if (!key) return;
  resolveCliqDedupeForKey(key).release(
    key,
    error !== undefined ? { error } : undefined,
  );
}

function resolveCliqDedupeForKey(key: string): ClaimableDedupe {
  const isEventId = key.includes(`:mid:${CLIQ_EVENT_ID_PREFIX}`);
  const isContentDerived =
    !isEventId &&
    (key.includes(":cmp:") || key.includes(`:mid:${CLIQ_SYNTHETIC_ID_PREFIX}`));
  return isContentDerived ? getContentCliqDedupe() : getLongLivedCliqDedupe();
}

/** Test helper: clear the in-memory dedupe caches between cases. */
export function resetCliqDedupeForTest(): void {
  longLivedDedupe?.clearMemory();
  longLivedDedupe = null;
  contentDedupe?.clearMemory();
  contentDedupe = null;
  contentTurnsInFlight.clear();
  inFlightEventTurns.clear();
  activeConversationTurns.clear();
}

export interface CliqInFlightEventTurn {
  duplicateOfInFlight: boolean;
  activeMessageId: string;
  finish: () => void;
}

const inFlightEventTurns = new Map<string, string>();

function canonicalizeFormValues(values: Record<string, unknown>): string {
  const sortedKeys = Object.keys(values).sort();
  return JSON.stringify(
    Object.fromEntries(sortedKeys.map((key) => [key, values[key]])),
  );
}

function buildCliqInFlightEventKey(
  parsed: ParsedCliqInbound,
  account: { accountId: string | null },
  options?: { cleanText?: string },
): string | null {
  if (!parsed.messageId.startsWith(CLIQ_EVENT_ID_PREFIX)) return null;
  const sender = parsed.senderId?.trim() || "";
  const conversation = (
    parsed.isGroup
      ? (parsed.channelUniqueName ?? parsed.channelId ?? parsed.chatId)
      : parsed.chatId
  )?.trim() || "";
  if (!sender || !conversation) return null;

  const text = (options?.cleanText ?? parsed.text ?? "").trim();
  const attachmentParts = parsed.attachments.map((attachment) => {
    const byteHash = attachment.bytes
      ? createHash("sha256").update(attachment.bytes).digest("hex").slice(0, 16)
      : "";
    return [
      attachment.fileId ?? "",
      attachment.fileName ?? "",
      attachment.downloadUrl ?? "",
      attachment.mimeType ?? "",
      byteHash,
    ].join("\x1f");
  });
  const formPart = parsed.formValues
    ? `${parsed.formName ?? ""}\x1f${canonicalizeFormValues(parsed.formValues)}`
    : "";
  const forwardPart = parsed.forward?.text?.trim() ?? "";
  const replyToPart = parsed.replyTo?.messageId?.trim() ?? "";
  const confirmPart = parsed.confirmAction ?? "";

  if (
    !text &&
    attachmentParts.length === 0 &&
    !formPart &&
    !forwardPart &&
    !replyToPart &&
    !confirmPart
  ) {
    return null;
  }

  const fingerprint = createHash("sha256")
    .update(
      [
        text,
        attachmentParts.join("\x1e"),
        formPart,
        forwardPart,
        replyToPart,
        confirmPart,
      ].join("\0"),
    )
    .digest("hex");
  const ns = account.accountId ?? "default";
  const kind = parsed.isGroup ? "group" : "dm";
  return `cliq:${ns}:evt-inflight:${kind}:${conversation}:${sender}:${fingerprint}`;
}

/**
 * Guard against a concurrent Deluge handler re-execution minting a second
 * `evt:` id for the same inbound message while the original turn is still in
 * flight (issue #363).
 *
 * Deluge's Message/Mention handlers have no native Cliq message id, so each
 * execution mints a fresh `eventId` (`evt:...`). Under slow turns or a
 * handler/proxy retry, Zoho can re-execute the handler ~19s later while turn 1
 * is still running, bypassing `eventId`-keyed dedupe and causing a second
 * placeholder (`textLen=4`) and second agent run.
 *
 * Strictly in-flight only: once turn 1 settles (success or error), `finish()`
 * clears the slot so sequential identical messages (e.g. `/new` → `/new`,
 * issues #196 / #204) remain independent turns. Native Cliq message ids are
 * platform-unique and are never tracked here.
 */
export function beginCliqInFlightEventTurn(
  parsed: ParsedCliqInbound,
  account: { accountId: string | null },
  options?: { cleanText?: string },
): CliqInFlightEventTurn | null {
  const key = buildCliqInFlightEventKey(parsed, account, options);
  if (!key) return null;
  const activeMessageId = inFlightEventTurns.get(key);
  if (activeMessageId !== undefined) {
    return {
      duplicateOfInFlight: true,
      activeMessageId,
      finish: () => {},
    };
  }
  inFlightEventTurns.set(key, parsed.messageId);
  let finished = false;
  return {
    duplicateOfInFlight: false,
    activeMessageId: parsed.messageId,
    finish: () => {
      if (finished) return;
      finished = true;
      if (inFlightEventTurns.get(key) === parsed.messageId) {
        inFlightEventTurns.delete(key);
      }
    },
  };
}

export interface CliqContentTurn {
  hadInFlightTurn: boolean;
  finish: () => void;
}

export interface CliqActiveConversationTurn {
  hadActiveTurn: boolean;
  /**
   * Whether an overlapping steer or follow-up admission signaled this turn to
   * rotate its progress draft before the next progress update (issue #432).
   * Does not consume the signal.
   */
  hasProgressDraftRotation: () => boolean;
  /**
   * Consume a pending progress-draft rotation signal for this turn (issue
   * #432). Returns `true` at most once per signal, and `false` after
   * `finish()`.
   */
  consumeProgressDraftRotation: () => boolean;
  /**
   * Signal all *other* currently active turns on this same conversation lane
   * to rotate their progress draft before their next progress update (issue
   * #432). Returns the number of active peer turns signaled.
   */
  requestPeerProgressDraftRotation: () => number;
  finish: () => void;
}

interface ActiveConversationTurnSlot {
  rotationRequested: boolean;
  finished: boolean;
}

const activeConversationTurns = new Map<string, Set<ActiveConversationTurnSlot>>();

/**
 * Track active in-flight DM and channel turns per `(accountId, sessionKey,
 * target)` so a second message arriving while turn 1 is still active does not
 * post an eager thinking placeholder that Core will immediately strand when
 * accepting the message as a steer or deferred follow-up (issues #385, #411),
 * and so a steer/follow-up admission can signal the active peer turn to rotate
 * its progress draft to a new message below the user's message (issue #432).
 *
 * Distinct from {@link beginCliqInFlightEventTurn} (#363), which suppresses
 * identical-content `evt:` retries from dispatching a second agent run: this
 * helper never suppresses dispatch — it only reports whether an earlier turn
 * is already active on the same conversation lane and carries per-turn
 * rotation signals scoped strictly to active peers on that lane.
 *
 * Strictly in-flight only: `finish()` removes this turn's slot and clears the
 * lane entry when the last overlapping turn settles, so sequential turns
 * always get a fresh placeholder and never inherit a stale rotation signal.
 */
export function beginCliqActiveConversationTurn(params: {
  accountId: string | null | undefined;
  sessionKey: string | undefined;
  target: string | undefined;
}): CliqActiveConversationTurn | null {
  const session = params.sessionKey?.trim() ?? "";
  const target = params.target?.trim() ?? "";
  if (!session || !target) return null;
  const ns = params.accountId ?? "default";
  const key = `cliq:${ns}:active:${session}:${target}`;
  let slots = activeConversationTurns.get(key);
  const hadActiveTurn = (slots?.size ?? 0) > 0;
  if (!slots) {
    slots = new Set();
    activeConversationTurns.set(key, slots);
  }
  const slot: ActiveConversationTurnSlot = {
    rotationRequested: false,
    finished: false,
  };
  slots.add(slot);
  return {
    hadActiveTurn,
    hasProgressDraftRotation: () => !slot.finished && slot.rotationRequested,
    consumeProgressDraftRotation: () => {
      if (slot.finished || !slot.rotationRequested) return false;
      slot.rotationRequested = false;
      return true;
    },
    requestPeerProgressDraftRotation: () => {
      const current = activeConversationTurns.get(key);
      if (!current) return 0;
      let signaled = 0;
      for (const other of current) {
        if (other === slot || other.finished) continue;
        other.rotationRequested = true;
        signaled++;
      }
      return signaled;
    },
    finish: () => {
      if (slot.finished) return;
      slot.finished = true;
      slot.rotationRequested = false;
      const current = activeConversationTurns.get(key);
      if (!current) return;
      current.delete(slot);
      if (current.size === 0) activeConversationTurns.delete(key);
    },
  };
}

const contentTurnsInFlight = new Map<string, number>();

export function beginCliqContentTurn(
  parsed: ParsedCliqInbound,
  account: { accountId: string | null },
): CliqContentTurn | null {
  if (!usesContentDedupe(parsed)) return null;
  const key = buildCliqDedupeKey(parsed, account);
  if (!key) return null;
  const active = contentTurnsInFlight.get(key) ?? 0;
  contentTurnsInFlight.set(key, active + 1);
  let finished = false;
  return {
    hadInFlightTurn: active > 0,
    finish: () => {
      if (finished) return;
      finished = true;
      const current = contentTurnsInFlight.get(key) ?? 0;
      if (current <= 1) contentTurnsInFlight.delete(key);
      else contentTurnsInFlight.set(key, current - 1);
    },
  };
}
