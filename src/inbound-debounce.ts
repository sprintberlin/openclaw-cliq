/**
 * DM inbound debounce for multi-attachment bursts (issue #388).
 *
 * Zoho Cliq can invoke the bot Message Handler once per file when a user sends
 * a single DM containing text and multiple attachments, with the text only on
 * the first webhook event. Without debouncing, each webhook becomes its own
 * agent turn and the bot replies once per file.
 *
 * This module wraps the SDK's `createInboundDebouncer` +
 * `resolveInboundDebounceMs` (the same primitives bundled channels such as
 * Telegram use) so `messages.inbound.byChannel.cliq` (and the global
 * `messages.inbound.debounceMs` fallback) are honored for DMs:
 *   - Consecutive DM events from the same `(account, chat, sender)` are held
 *     for the configured window (0 ms / disabled when unset).
 *   - On flush, non-empty texts are joined with `"\n"` and attachments are
 *     merged in arrival order into a single `ParsedCliqInbound` turn.
 *   - Slash commands (`/new`, `/stop`, …), abort intents, group messages,
 *     form submissions, confirm/pairing actions, and history catch-up turns
 *     bypass the window immediately.
 *   - Stable event IDs (`evt:` and native Cliq message IDs; never content-
 *     derived `syn:` IDs) already dispatched in a previous turn are skipped so
 *     replays cannot produce duplicate turns. Failed flushes never mark IDs
 *     as dispatched, preserving retry / delivery-failure fallback semantics.
 */

import {
  createInboundDebouncer,
  resolveInboundDebounceMs,
} from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { isCliqAbortIntent } from "./abort.js";
import type { CliqInboundAttachment } from "./attachment-normalization.js";
import type { ResolvedCliqAccount } from "./client.js";
import type { ParsedCliqInbound } from "./inbound.js";
import { stripCliqMentions } from "./mentions.js";

const CLIQ_SYNTHETIC_ID_PREFIX = "syn:";
/** TTL for remembering already-dispatched stable event IDs (matches dedupe.ts). */
const CLIQ_DISPATCHED_TTL_MS = 30 * 60 * 1000;
/** Bounded capacity for the in-memory dispatched-event cache. */
const CLIQ_DISPATCHED_MAX_ENTRIES = 5000;
/** Max distinct keys tracked by the debouncer. */
const CLIQ_DEBOUNCE_MAX_TRACKED_KEYS = 2048;

/**
 * Subset of Core's `ChannelIngressMonitorLifecycle` used when debouncing
 * durable-ingress deliveries. Matches the full lifecycle handed to
 * `createChannelIngressMonitor`'s `deliver` callback (including `onFailed`
 * and `onCancelled`, which `bindIngressLifecycleToReplyOptions` omits).
 */
export interface CliqIngressMonitorLifecycleLike {
  admission?: "exclusive";
  abortSignal: AbortSignal;
  onAdopted: () => void | Promise<void>;
  onDeferred: () => void;
  onDeferredHeartbeat?: () => void;
  onAdoptionFinalizing?: () => void;
  onFailed?: (error: unknown) => void | Promise<void>;
  onCancelled?: () => void | Promise<void>;
  onAbandoned: () => void | Promise<void>;
}

/** One buffered inbound item submitted to {@link CliqInboundDebouncer}. */
export interface CliqDebouncedItem {
  accountId: string;
  parsed: ParsedCliqInbound;
  account: ResolvedCliqAccount;
  /** Present on the durable Core ingress path. */
  ingressLifecycle?: CliqIngressMonitorLifecycleLike;
  /** Optional hook invoked when a batch is adopted or completes without error. */
  onCommitted?: () => void;
  /** Optional hook invoked if a batch fails or is cancelled before adoption. */
  onFailed?: (error: unknown) => void;
  /** Present when a blocking caller (`after_dispatch`) awaits flush outcome. */
  waiter?: {
    resolve: () => void;
    reject: (error: unknown) => void;
  };
}

/** Resolve the effective inbound debounce window (ms) for `cliq`. */
export function resolveCliqInboundDebounceMs(cfg: OpenClawConfig): number {
  return resolveInboundDebounceMs({ cfg, channel: "cliq" });
}

/** True when `messageId` is a non-empty, non-synthetic (`syn:`) event identity. */
export function hasStableDebounceEventId(parsed: ParsedCliqInbound): boolean {
  const id = parsed.messageId?.trim() || "";
  return id.length > 0 && !id.startsWith(CLIQ_SYNTHETIC_ID_PREFIX);
}

/**
 * Build the per-DM debounce key `(account, chat, sender)`. Returns `null` for
 * groups or payloads missing sender/chat identity.
 */
export function buildCliqInboundDebounceKey(
  accountId: string | null | undefined,
  parsed: ParsedCliqInbound,
): string | null {
  if (parsed.isGroup) return null;
  const senderId = parsed.senderId?.trim() || "";
  const chatId = parsed.chatId?.trim() || "";
  if (!senderId || !chatId) return null;
  const ns = accountId?.trim() || "default";
  return `cliq:${ns}:dm:${chatId}:${senderId}`;
}

/**
 * Whether an inbound Cliq message is eligible for DM debouncing.
 *
 * Groups, history catch-up turns, control actions (confirm/pairing/form),
 * abort intents (`/stop`, `stop`, …), slash commands (`/new`, `/model`, …),
 * and completely empty events (no text and no attachments) bypass the window.
 */
export function shouldDebounceCliqInbound(
  parsed: ParsedCliqInbound,
  account: Pick<ResolvedCliqAccount, "botName" | "botId" | "selfSenderIds">,
): boolean {
  if (parsed.isGroup) return false;
  if (!parsed.chatId?.trim() || !parsed.senderId?.trim()) return false;
  if (parsed.handler === "catchup") return false;
  if (parsed.confirmAction || parsed.pairingAction || parsed.formValues) return false;

  const cleanText = stripCliqMentions(parsed.text, account).trim();
  if (isCliqAbortIntent(cleanText, account.botName)) return false;
  if (cleanText.startsWith("/")) return false;
  if (!cleanText && parsed.attachments.length === 0) return false;
  return true;
}

function mergeAttachments(items: readonly ParsedCliqInbound[]): CliqInboundAttachment[] {
  const merged: CliqInboundAttachment[] = [];
  const seenFileIds = new Set<string>();
  for (const item of items) {
    for (const attachment of item.attachments) {
      const fileId = attachment.fileId?.trim();
      if (fileId) {
        if (seenFileIds.has(fileId)) continue;
        seenFileIds.add(fileId);
      }
      merged.push(attachment);
    }
  }
  return merged;
}

/**
 * Merge a burst of consecutive DM events from the same sender and chat into
 * one `ParsedCliqInbound` turn. A single-item batch is returned untouched.
 */
export function mergeCliqInboundBatch(
  items: readonly ParsedCliqInbound[],
): ParsedCliqInbound {
  if (items.length === 0) {
    throw new Error("mergeCliqInboundBatch requires at least one item");
  }
  if (items.length === 1) return items[0]!;

  const first = items[0]!;
  const textParts = items
    .map((item) => item.text)
    .filter((text) => text.trim().length > 0);
  const combinedText = textParts.join("\n");
  const combinedAttachments = mergeAttachments(items);
  const mentionIds = [...new Set(items.flatMap((item) => item.mentionIds))];
  const withNativeId = items.find((item) => Boolean(item.nativeMessageId));
  const withReplyTo = items.find((item) => Boolean(item.replyTo));
  const withForward = items.find((item) => Boolean(item.forward));
  const withTimestamp = items.find((item) => Boolean(item.timestamp));
  const withMessageDetailsDiag = items.find((item) => Boolean(item.messageDetailsDiag));
  const withMessageType = items.find((item) => Boolean(item.messageType));
  const withRevision = items.find((item) => Boolean(item.revision));

  return {
    ...first,
    text: combinedText,
    attachments: combinedAttachments,
    mentionIds,
    timestamp: first.timestamp ?? withTimestamp?.timestamp,
    messageDetailsTimeMs: undefined,
    nativeMessageId: first.nativeMessageId ?? withNativeId?.nativeMessageId,
    nativeMessageIdSource:
      first.nativeMessageIdSource ?? withNativeId?.nativeMessageIdSource,
    replyTo: first.replyTo ?? withReplyTo?.replyTo,
    forward: first.forward ?? withForward?.forward,
    messageDetailsDiag:
      first.messageDetailsDiag ?? withMessageDetailsDiag?.messageDetailsDiag,
    messageType: first.messageType ?? withMessageType?.messageType,
    revision: first.revision ?? withRevision?.revision,
    richText: items.some((item) => item.richText === true) || first.richText,
    isEdited: items.some((item) => item.isEdited === true) || first.isEdited,
  };
}

/**
 * Bounded TTL cache of already-dispatched stable event IDs per account so a
 * replayed event (even after merging into a burst) never runs a second turn.
 */
class DispatchedEventTracker {
  private readonly entries = new Map<string, number>();

  constructor(
    private readonly ttlMs = CLIQ_DISPATCHED_TTL_MS,
    private readonly maxEntries = CLIQ_DISPATCHED_MAX_ENTRIES,
  ) {}

  private key(accountId: string, messageId: string): string {
    return `${accountId || "default"}\x1f${messageId}`;
  }

  private prune(now: number): void {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  has(accountId: string, parsed: ParsedCliqInbound, now = Date.now()): boolean {
    if (!hasStableDebounceEventId(parsed)) return false;
    const key = this.key(accountId, parsed.messageId.trim());
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  markAll(
    accountId: string,
    items: readonly ParsedCliqInbound[],
    now = Date.now(),
  ): void {
    const expiresAt = now + this.ttlMs;
    for (const parsed of items) {
      if (!hasStableDebounceEventId(parsed)) continue;
      const key = this.key(accountId, parsed.messageId.trim());
      this.entries.delete(key);
      this.entries.set(key, expiresAt);
    }
    this.prune(now);
  }

  clear(): void {
    this.entries.clear();
  }
}

async function settleAllAndRethrow(
  tasks: Array<() => void | Promise<void>>,
): Promise<void> {
  const results = await Promise.allSettled(
    tasks.map((task) => Promise.resolve().then(task)),
  );
  const firstRejected = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (firstRejected) throw firstRejected.reason;
}

function combineAbortSignals(
  signals: readonly AbortSignal[],
): AbortSignal | undefined {
  const unique = [...new Set(signals)];
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  return AbortSignal.any(unique);
}

/**
 * Fan out one turn-adoption lifecycle across every item in a debounced batch.
 * Calls `onBatchAdopted` once Core adopts the merged turn (so all event IDs in
 * the burst are marked dispatched only after adoption succeeds).
 */
export function createBatchTurnAdoptionLifecycle(params: {
  items: readonly CliqDebouncedItem[];
  onBatchAdopted: () => void;
}): CliqIngressMonitorLifecycleLike | undefined {
  const lifecycles = params.items
    .map((item) => item.ingressLifecycle)
    .filter((lc): lc is CliqIngressMonitorLifecycleLike => lc !== undefined);
  if (lifecycles.length === 0) return undefined;

  const combinedAbortSignal =
    combineAbortSignals(lifecycles.map((lc) => lc.abortSignal)) ??
    new AbortController().signal;

  return {
    admission: "exclusive",
    abortSignal: combinedAbortSignal,
    onAdopted: async () => {
      params.onBatchAdopted();
      await settleAllAndRethrow(lifecycles.map((lc) => () => lc.onAdopted()));
    },
    onDeferred: () => {
      for (const lc of lifecycles) lc.onDeferred();
    },
    onDeferredHeartbeat: () => {
      for (const lc of lifecycles) lc.onDeferredHeartbeat?.();
    },
    onAdoptionFinalizing: () => {
      for (const lc of lifecycles) lc.onAdoptionFinalizing?.();
    },
    onFailed: async (error: unknown) => {
      await settleAllAndRethrow(
        lifecycles.map((lc) => () => lc.onFailed?.(error)),
      );
    },
    onCancelled: async () => {
      await settleAllAndRethrow(
        lifecycles.map((lc) => () => lc.onCancelled?.()),
      );
    },
    onAbandoned: async () => {
      await settleAllAndRethrow(
        lifecycles.map((lc) => () => lc.onAbandoned()),
      );
    },
  };
}

export interface CliqDebouncedBatchDispatchParams {
  accountId: string;
  account: ResolvedCliqAccount;
  items: readonly CliqDebouncedItem[];
  merged: ParsedCliqInbound;
  lifecycle?: CliqIngressMonitorLifecycleLike;
}

export interface CliqInboundDebouncerOptions {
  /** Read the current debounce window (ms) dynamically from live config. */
  resolveDebounceMs: () => number;
  /** Dispatch one merged (or single-item) turn. */
  dispatchBatch: (params: CliqDebouncedBatchDispatchParams) => Promise<void>;
  /** Optional callback for already-dispatched duplicate events. */
  onDuplicateSkipped?: (item: CliqDebouncedItem) => void;
  /** Optional callback when a debounced flush throws (after per-item hooks). */
  onFlushError?: (error: unknown, items: readonly CliqDebouncedItem[]) => void;
}

export interface CliqInboundDebouncer {
  /** Returns true when `item` is eligible to be buffered by the active window. */
  shouldDebounce(item: CliqDebouncedItem): boolean;
  /** Returns true when a pending buffer already exists for this item's key. */
  hasPendingForKey(accountId: string, parsed: ParsedCliqInbound): boolean;
  /** Resolve the effective debounce window in ms for the live config. */
  getDebounceMs(): number;
  /** True when `parsed.messageId` has already been dispatched for `accountId`. */
  isAlreadyDispatched(accountId: string, parsed: ParsedCliqInbound): boolean;
  /** Mark event IDs as dispatched (used for non-debounced direct dispatches). */
  markDispatched(accountId: string, items: readonly ParsedCliqInbound[]): void;
  /**
   * Enqueue one item. For durable-ingress callers, returns `"deferred"` when
   * held in a buffer or `"flushed"` when dispatched/skipped immediately.
   */
  enqueue(item: CliqDebouncedItem): Promise<"deferred" | "flushed" | "duplicate">;
  /** Enqueue one item and wait until its batch flush settles (blocking path). */
  enqueueAndWait(item: CliqDebouncedItem): Promise<void>;
  /** Cancel all pending buffers for one account (shutdown / restart). */
  cancelAccount(accountId: string): void;
  /** Wait for all active flushes to settle (tests / shutdown). */
  drain(): Promise<void>;
  /** Clear all timers and dispatched-event history (tests). */
  resetForTest(): void;
}

/**
 * Create a keyed Cliq DM inbound debouncer backed by the OpenClaw SDK's
 * `createInboundDebouncer`.
 */
export function createCliqInboundDebouncer(
  options: CliqInboundDebouncerOptions,
): CliqInboundDebouncer {
  const dispatched = new DispatchedEventTracker();
  const keysByAccount = new Map<string, Set<string>>();
  const pendingEventIdsByKey = new Map<string, Set<string>>();

  const trackKey = (accountId: string, key: string): void => {
    let set = keysByAccount.get(accountId);
    if (!set) {
      set = new Set();
      keysByAccount.set(accountId, set);
    }
    set.add(key);
  };

  const untrackKey = (accountId: string, key: string): void => {
    const set = keysByAccount.get(accountId);
    if (!set) return;
    set.delete(key);
    if (set.size === 0) keysByAccount.delete(accountId);
  };

  const clearPendingEventIds = (key: string): void => {
    pendingEventIdsByKey.delete(key);
  };

  const debouncer = createInboundDebouncer<CliqDebouncedItem>({
    debounceMs: 0,
    maxTrackedKeys: CLIQ_DEBOUNCE_MAX_TRACKED_KEYS,
    serializeImmediate: true,
    resolveDebounceMs: () => Math.max(0, options.resolveDebounceMs()),
    buildKey: (item) => buildCliqInboundDebounceKey(item.accountId, item.parsed),
    shouldDebounce: (item) => shouldDebounceCliqInbound(item.parsed, item.account),
    onFlush: (items, createFlush) => {
      const first = items[0];
      const key = first
        ? buildCliqInboundDebounceKey(first.accountId, first.parsed)
        : null;
      if (key && first) {
        untrackKey(first.accountId, key);
        clearPendingEventIds(key);
      }

      const freshItems = items.filter((item) => {
        if (dispatched.has(item.accountId, item.parsed)) {
          options.onDuplicateSkipped?.(item);
          item.onCommitted?.();
          item.waiter?.resolve();
          void Promise.resolve(item.ingressLifecycle?.onAdopted()).catch(() => {});
          return false;
        }
        return true;
      });

      if (freshItems.length === 0) {
        const done = Promise.resolve();
        return { admission: done, completion: done };
      }

      // Deduplicate identical stable event IDs within the same burst batch.
      const dedupedItems: CliqDebouncedItem[] = [];
      const seenBatchIds = new Set<string>();
      const duplicateBatchItems: CliqDebouncedItem[] = [];
      for (const item of freshItems) {
        if (hasStableDebounceEventId(item.parsed)) {
          const id = item.parsed.messageId.trim();
          if (seenBatchIds.has(id)) {
            duplicateBatchItems.push(item);
            continue;
          }
          seenBatchIds.add(id);
        }
        dedupedItems.push(item);
      }

      const accountId = dedupedItems[0]!.accountId;
      const latestAccount = dedupedItems[dedupedItems.length - 1]!.account;
      const parsedBatch = dedupedItems.map((item) => item.parsed);
      const merged = mergeCliqInboundBatch(parsedBatch);
      const allBatchItems = [...dedupedItems, ...duplicateBatchItems];
      const allParsed = allBatchItems.map((item) => item.parsed);

      let markedDispatched = false;
      const markBatchDispatched = (): void => {
        if (markedDispatched) return;
        markedDispatched = true;
        dispatched.markAll(accountId, allParsed);
      };

      const batchLifecycle = createBatchTurnAdoptionLifecycle({
        items: allBatchItems,
        onBatchAdopted: markBatchDispatched,
      });

      return createFlush({
        lifecycle: batchLifecycle,
        dispatch: async (flushLifecycle) => {
          let adopted = false;
          let deferredByCore = false;
          const effectiveLifecycle: CliqIngressMonitorLifecycleLike | undefined =
            batchLifecycle
              ? {
                  ...batchLifecycle,
                  abortSignal: flushLifecycle.abortSignal,
                  onAdopted: async () => {
                    adopted = true;
                    await flushLifecycle.onAdopted();
                  },
                  onDeferred: () => {
                    deferredByCore = true;
                    flushLifecycle.onDeferred();
                  },
                  onDeferredHeartbeat: flushLifecycle.onDeferredHeartbeat,
                  onAdoptionFinalizing: flushLifecycle.onAdoptionFinalizing,
                  onAbandoned: flushLifecycle.onAbandoned,
                  onFailed: flushLifecycle.onFailed,
                }
              : undefined;

          try {
            await options.dispatchBatch({
              accountId,
              account: latestAccount,
              items: dedupedItems,
              merged,
              lifecycle: effectiveLifecycle,
            });
            markBatchDispatched();
            if (effectiveLifecycle && !adopted && !deferredByCore) {
              await effectiveLifecycle.onAdopted();
            }
            for (const item of allBatchItems) {
              item.onCommitted?.();
              item.waiter?.resolve();
            }
          } catch (error) {
            if (!markedDispatched) {
              for (const item of allBatchItems) {
                item.onFailed?.(error);
                item.waiter?.reject(error);
              }
            } else {
              for (const item of allBatchItems) {
                item.waiter?.resolve();
              }
            }
            throw error;
          }
        },
      });
    },
    onCancel: (items) => {
      const first = items[0];
      const key = first
        ? buildCliqInboundDebounceKey(first.accountId, first.parsed)
        : null;
      if (key && first) {
        untrackKey(first.accountId, key);
        clearPendingEventIds(key);
      }
      const cancelError = new Error("cliq inbound debounce cancelled");
      for (const item of items) {
        item.onFailed?.(cancelError);
        item.waiter?.reject(cancelError);
        if (item.ingressLifecycle?.onCancelled) {
          void Promise.resolve(item.ingressLifecycle.onCancelled()).catch(() => {});
        }
      }
    },
    onError: (error, items) => {
      options.onFlushError?.(error, items);
    },
  });

  const enqueueInternal = async (
    item: CliqDebouncedItem,
  ): Promise<"deferred" | "flushed" | "duplicate"> => {
    if (dispatched.has(item.accountId, item.parsed)) {
      options.onDuplicateSkipped?.(item);
      item.onCommitted?.();
      item.waiter?.resolve();
      await item.ingressLifecycle?.onAdopted();
      return "duplicate";
    }

    const debounceMs = Math.max(0, options.resolveDebounceMs());
    const key = buildCliqInboundDebounceKey(item.accountId, item.parsed);
    const willBuffer =
      debounceMs > 0 &&
      key !== null &&
      shouldDebounceCliqInbound(item.parsed, item.account);

    if (willBuffer && key) {
      if (hasStableDebounceEventId(item.parsed)) {
        const id = item.parsed.messageId.trim();
        let pendingIds = pendingEventIdsByKey.get(key);
        if (!pendingIds) {
          pendingIds = new Set();
          pendingEventIdsByKey.set(key, pendingIds);
        }
        if (pendingIds.has(id)) {
          options.onDuplicateSkipped?.(item);
          item.onCommitted?.();
          item.waiter?.resolve();
          await item.ingressLifecycle?.onAdopted();
          return "duplicate";
        }
        pendingIds.add(id);
      }
      trackKey(item.accountId, key);
      // Mark durable claim as deferred BEFORE enqueueing so Core's drain
      // releases the lane immediately and claims the next file in the burst.
      item.ingressLifecycle?.onDeferred();
      await debouncer.enqueue(item);
      return "deferred";
    }

    await debouncer.enqueue(item);
    return "flushed";
  };

  return {
    shouldDebounce: (item) => shouldDebounceCliqInbound(item.parsed, item.account),
    hasPendingForKey: (accountId, parsed) => {
      const key = buildCliqInboundDebounceKey(accountId, parsed);
      return key !== null && pendingEventIdsByKey.has(key);
    },
    getDebounceMs: () => Math.max(0, options.resolveDebounceMs()),
    isAlreadyDispatched: (accountId, parsed) => dispatched.has(accountId, parsed),
    markDispatched: (accountId, items) => dispatched.markAll(accountId, items),
    enqueue: enqueueInternal,
    enqueueAndWait: (item) =>
      new Promise<void>((resolve, reject) => {
        const tracked: CliqDebouncedItem = {
          ...item,
          waiter: { resolve, reject },
        };
        enqueueInternal(tracked).catch(reject);
      }),
    cancelAccount: (accountId) => {
      const keys = keysByAccount.get(accountId);
      if (!keys) return;
      for (const key of [...keys]) {
        debouncer.cancelKey(key);
        clearPendingEventIds(key);
      }
      keysByAccount.delete(accountId);
    },
    drain: () => debouncer.drain(),
    resetForTest: () => {
      for (const keys of keysByAccount.values()) {
        for (const key of keys) debouncer.cancelKey(key);
      }
      keysByAccount.clear();
      pendingEventIdsByKey.clear();
      dispatched.clear();
    },
  };
}
