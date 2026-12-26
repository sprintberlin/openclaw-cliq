/**
 * Guarded chat-history lookup for resolving a missing native Zoho Cliq
 * message id for add-only ack reactions (issue #398).
 *
 * When the inbound webhook payload carries no native id (for example on v7
 * Message handlers where `message_details.message` omits `id` and
 * `chat.recent_messages` holds only the previous message), callers may invoke
 * `resolveCliqNativeMessageIdFromHistory` once per inbound event — only when
 * an ack reaction would otherwise be attempted.
 *
 * A history entry is accepted ONLY when ALL guards hold:
 *   1. Non-empty `chatId`, `senderId`, trimmed `text`, and `message_details.time`.
 *   2. `entry.senderId` equals the triggering user's `senderId`.
 *   3. `entry.text` equals the inbound `text` (trimmed, exact equality).
 *   4. `entry.timestamp` is within ±1500 ms of `message_details.time`.
 *   5. Exactly one candidate matches (distinct duplicate entries fail closed
 *      as `"ambiguous"`, including the known duplicate DM event ~1 s later).
 *   6. The candidate id passes native-id normalization (never `evt:` / `syn:`).
 */

import type { CliqHistoryIdRejectReason } from "./inbound-diagnostics.js";
import { reportCliqHistoryReadError } from "./inbound-quote.js";

export const CLIQ_HISTORY_ID_WINDOW_MS = 1_500;
export const CLIQ_HISTORY_ID_FETCH_LIMIT = 50;

const MIN_EPOCH_MS = 946_684_800_000; // 2000-01-01T00:00:00Z
const MAX_EPOCH_MS = 4_102_444_800_000; // 2100-01-01T00:00:00Z
const MIN_EPOCH_S = 946_684_800;
const MAX_EPOCH_S = 4_102_444_800;

export interface CliqHistoryIdCandidate {
  messageId: string;
  text?: string;
  senderId?: string;
  timestamp?: string;
}

export interface CliqHistoryIdResolution {
  source: "chat.history.id" | "none";
  messageId?: string;
  candidatesConsidered: number;
  rejectReason?: CliqHistoryIdRejectReason;
}

/**
 * Normalize a platform-supplied native Cliq message id. Rejects empty strings
 * and synthetic/event prefixes so an `evt:` / `syn:` identity can never be
 * mistaken for a real reaction target. Decodes a URL-encoded id once (e.g.
 * `%20` → space) matching `parseCliqMessageRef`.
 */
export function normalizeCliqNativeMessageId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("evt:") || trimmed.startsWith("syn:")) return "";
  let decoded = trimmed;
  if (trimmed.includes("%")) {
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      decoded = trimmed;
    }
  }
  const value = decoded.trim();
  if (!value || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return "";
  if (value.startsWith("evt:") || value.startsWith("syn:")) return "";
  return value;
}

/**
 * Parse an epoch-millisecond number, epoch-second number, numeric string
 * (10 or 13 digits), or ISO-8601 string into Unix milliseconds in [2000, 2100].
 * Returns `undefined` when absent, non-finite, or out of range.
 */
export function parseCliqEpochMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw >= MIN_EPOCH_MS && raw <= MAX_EPOCH_MS) return Math.trunc(raw);
    if (raw >= MIN_EPOCH_S && raw <= MAX_EPOCH_S) return Math.trunc(raw * 1000);
    return undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d{13}$/.test(trimmed)) {
      const ms = Number(trimmed);
      return ms >= MIN_EPOCH_MS && ms <= MAX_EPOCH_MS ? ms : undefined;
    }
    if (/^\d{10}$/.test(trimmed)) {
      const s = Number(trimmed);
      return s >= MIN_EPOCH_S && s <= MAX_EPOCH_S ? s * 1000 : undefined;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed >= MIN_EPOCH_MS && parsed <= MAX_EPOCH_MS) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * Resolve one native message id from a single bounded `listChatMessages` call
 * using strict sender, exact-text, timestamp-window, and uniqueness guards.
 *
 * Never throws; fetch failures are reported value-free via
 * `reportCliqHistoryReadError` with kind `"ack-reaction-history-id"`.
 */
export async function resolveCliqNativeMessageIdFromHistory(params: {
  client: {
    listChatMessages: (
      chatId: string,
      opts?: { limit?: number },
    ) => Promise<CliqHistoryIdCandidate[]>;
  };
  chatId?: string;
  senderId?: string;
  text?: string;
  messageDetailsTimeMs?: number;
  limit?: number;
  windowMs?: number;
  onError?: (err: unknown, info: { kind: string }) => void;
}): Promise<CliqHistoryIdResolution> {
  const chatId = params.chatId?.trim() ?? "";
  if (!chatId) {
    return { source: "none", candidatesConsidered: 0, rejectReason: "no_chat_id" };
  }
  const senderId = params.senderId?.trim() ?? "";
  if (!senderId) {
    return { source: "none", candidatesConsidered: 0, rejectReason: "no_sender_id" };
  }
  const inboundText = typeof params.text === "string" ? params.text.trim() : "";
  if (!inboundText) {
    return { source: "none", candidatesConsidered: 0, rejectReason: "no_text" };
  }
  const anchorMs = params.messageDetailsTimeMs;
  if (typeof anchorMs !== "number" || !Number.isFinite(anchorMs)) {
    return { source: "none", candidatesConsidered: 0, rejectReason: "no_timestamp" };
  }

  let messages: CliqHistoryIdCandidate[];
  try {
    messages = await params.client.listChatMessages(chatId, {
      limit: params.limit ?? CLIQ_HISTORY_ID_FETCH_LIMIT,
    });
  } catch (err) {
    reportCliqHistoryReadError(err, { kind: "ack-reaction-history-id" }, params.onError);
    return { source: "none", candidatesConsidered: 0, rejectReason: "fetch_error" };
  }

  const candidatesConsidered = Array.isArray(messages) ? messages.length : 0;
  if (candidatesConsidered === 0) {
    return { source: "none", candidatesConsidered: 0, rejectReason: "no_candidates" };
  }

  const windowMs = params.windowMs ?? CLIQ_HISTORY_ID_WINDOW_MS;

  const senderMatches = messages.filter(
    (entry) => typeof entry?.senderId === "string" && entry.senderId.trim() === senderId,
  );
  if (senderMatches.length === 0) {
    return { source: "none", candidatesConsidered, rejectReason: "no_sender_match" };
  }

  const textMatches = senderMatches.filter(
    (entry) => typeof entry.text === "string" && entry.text.trim() === inboundText,
  );
  if (textMatches.length === 0) {
    return { source: "none", candidatesConsidered, rejectReason: "no_text_match" };
  }

  const timeMatches = textMatches.filter((entry) => {
    const entryMs = parseCliqEpochMs(entry.timestamp);
    return entryMs !== undefined && Math.abs(entryMs - anchorMs) <= windowMs;
  });
  if (timeMatches.length === 0) {
    return { source: "none", candidatesConsidered, rejectReason: "no_time_match" };
  }

  if (timeMatches.length > 1) {
    const normalizedIds = timeMatches.map((entry) =>
      normalizeCliqNativeMessageId(entry.messageId),
    );
    const firstId = normalizedIds[0];
    const allSameValidId =
      Boolean(firstId) && normalizedIds.every((id) => id === firstId);
    if (!allSameValidId) {
      return { source: "none", candidatesConsidered, rejectReason: "ambiguous" };
    }
    return { source: "chat.history.id", messageId: firstId, candidatesConsidered };
  }

  const resolvedId = normalizeCliqNativeMessageId(timeMatches[0]!.messageId);
  if (!resolvedId) {
    return { source: "none", candidatesConsidered, rejectReason: "invalid_id" };
  }
  return { source: "chat.history.id", messageId: resolvedId, candidatesConsidered };
}
