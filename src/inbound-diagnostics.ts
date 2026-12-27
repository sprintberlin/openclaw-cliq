/**
 * Value-free diagnostics for inbound Zoho Cliq webhook events (issue #392).
 *
 * Every function here emits only field names, bounded safe identifiers,
 * booleans, and fixed decision/skip codes — never message text, user ids,
 * chat ids, message ids, display names, emails, or secrets.
 */

export const CLIQ_NATIVE_MESSAGE_ID_SOURCES = [
  "message_details.message.id",
  "message.id",
  "data.message.id",
  "chat.history.id",
  "none",
] as const;

export type CliqNativeMessageIdSource =
  (typeof CLIQ_NATIVE_MESSAGE_ID_SOURCES)[number];

const NATIVE_MESSAGE_ID_SOURCE_SET: ReadonlySet<string> = new Set(
  CLIQ_NATIVE_MESSAGE_ID_SOURCES,
);

export const CLIQ_HISTORY_ID_REJECT_REASONS = [
  "no_chat_id",
  "no_sender_id",
  "no_text",
  "no_timestamp",
  "fetch_error",
  "no_candidates",
  "no_sender_match",
  "no_text_match",
  "no_time_match",
  "ambiguous",
  "invalid_id",
] as const;

export type CliqHistoryIdRejectReason =
  (typeof CLIQ_HISTORY_ID_REJECT_REASONS)[number];

const HISTORY_ID_REJECT_REASON_SET: ReadonlySet<string> = new Set(
  CLIQ_HISTORY_ID_REJECT_REASONS,
);

export interface CliqHistoryIdDiagnostics {
  candidatesConsidered: number;
  rejectReason?: CliqHistoryIdRejectReason;
}

const MAX_DIAG_KEYS = 32;
const SAFE_DIAG_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_HANDLER_NAME = /^[a-z0-9_-]{1,32}$/i;
const SAFE_SCHEMA_VERSION = /^v[0-9]+(?:[._-][A-Za-z0-9]+)*$/;

export interface CliqMessageDetailsDiagnostics {
  /** Whether the payload carried a non-empty `message_details` field. */
  present: boolean;
  /** Sanitized, sorted top-level key names of `message_details`. */
  keys: string[];
  /** Sanitized, sorted top-level key names of `message_details.message`. */
  messageKeys: string[];
}

export const CLIQ_ACK_REACTION_CLASSES = [
  "fresh",
  "active_turn",
] as const;

export type CliqAckReactionClass = (typeof CLIQ_ACK_REACTION_CLASSES)[number];

const ACK_REACTION_CLASS_SET: ReadonlySet<string> = new Set(
  CLIQ_ACK_REACTION_CLASSES,
);

export type CliqAckReactionSkipReason =
  | "emoji_empty"
  | "abort"
  | "redelivery"
  | "no_id"
  | "no_chat_id"
  | "no_refresh_token"
  | "scope";

export type CliqAckReactionDecision =
  | { attempt: true }
  | { attempt: false; reason: CliqAckReactionSkipReason };

export type CliqAckReactionOutcome =
  | { status: "sent" }
  | { status: "failed" }
  | { status: "skipped"; reason: CliqAckReactionSkipReason };

function sanitizeDiagKeyName(key: string): string {
  return SAFE_DIAG_KEY.test(key) ? key : "<other>";
}

function collectSafeObjectKeys(obj: Record<string, unknown>): string[] {
  const keys = Object.keys(obj);
  if (keys.length === 0) return [];
  const sanitized = keys.map(sanitizeDiagKeyName);
  sanitized.sort();
  if (sanitized.length <= MAX_DIAG_KEYS) return sanitized;
  return [...sanitized.slice(0, MAX_DIAG_KEYS), "<more>"];
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Summarize `message_details` into presence + sorted, sanitized top-level key
 * names of `message_details` and `message_details.message`. Never returns any
 * field value.
 */
export function extractCliqMessageDetailsDiagnostics(
  raw: unknown,
): CliqMessageDetailsDiagnostics {
  const present = raw !== undefined && raw !== null && raw !== "";
  if (!present) {
    return { present: false, keys: [], messageKeys: [] };
  }
  const obj = asPlainObject(raw);
  if (!obj) {
    return { present: true, keys: [], messageKeys: [] };
  }
  const keys = collectSafeObjectKeys(obj);
  const msgObj = asPlainObject(obj.message);
  const messageKeys = msgObj ? collectSafeObjectKeys(msgObj) : [];
  return { present: true, keys, messageKeys };
}

/**
 * Decide whether to attempt an add-only ack reaction and, when skipped,
 * return a stable machine-readable skip reason for the inbound event log.
 */
export function resolveCliqAckReactionDecision(params: {
  emoji: string;
  isAbort: boolean;
  isLikelyRedelivery: boolean;
  hasNativeMessageId: boolean;
  hasChatId: boolean;
  hasRefreshToken: boolean;
  canAddReaction: boolean;
  scopeAllowed: boolean;
}): CliqAckReactionDecision {
  if (!params.emoji) return { attempt: false, reason: "emoji_empty" };
  if (params.isAbort) return { attempt: false, reason: "abort" };
  if (params.isLikelyRedelivery) return { attempt: false, reason: "redelivery" };
  if (!params.hasNativeMessageId) return { attempt: false, reason: "no_id" };
  if (!params.hasChatId) return { attempt: false, reason: "no_chat_id" };
  if (!params.hasRefreshToken || !params.canAddReaction) {
    return { attempt: false, reason: "no_refresh_token" };
  }
  if (!params.scopeAllowed) return { attempt: false, reason: "scope" };
  return { attempt: true };
}

function safeHandler(raw: string | undefined): string {
  return raw && SAFE_HANDLER_NAME.test(raw) ? raw : "unknown";
}

function safeSchema(version: string | undefined, compat: string | undefined): string {
  if (typeof version === "string" && version.trim()) {
    const trimmed = version.trim();
    const safeVersion = SAFE_SCHEMA_VERSION.test(trimmed) ? trimmed : "unrecognised";
    return compat ? `${safeVersion}(${compat})` : safeVersion;
  }
  return compat ?? "missing";
}

function safeIdSource(raw: string | undefined): string {
  if (raw && NATIVE_MESSAGE_ID_SOURCE_SET.has(raw)) {
    return raw;
  }
  return "none";
}

function safeHistoryRejectReason(raw: string | undefined): string | undefined {
  if (raw && HISTORY_ID_REJECT_REASON_SET.has(raw)) {
    return raw;
  }
  return undefined;
}

function safeAckClass(raw: string | undefined): string | undefined {
  if (raw && ACK_REACTION_CLASS_SET.has(raw)) {
    return raw;
  }
  return undefined;
}

function formatKeyList(keys: readonly string[] | undefined): string {
  if (!keys || keys.length === 0) return "none";
  return keys.map(sanitizeDiagKeyName).join(",");
}

export const CLIQ_INBOUND_EVENT_LOG_PREFIX = "[cliq] inbound event";

/**
 * Format the single redacted `info` log line emitted per inbound event.
 */
export function formatCliqInboundEventDiag(params: {
  handler?: string;
  handlerSchema?: string;
  handlerSchemaVersion?: string;
  chatType: "dm" | "group";
  nativeMessageIdSource?: string;
  hasNativeId: boolean;
  messageDetails?: CliqMessageDetailsDiagnostics;
  historyId?: CliqHistoryIdDiagnostics;
  ackClass?: CliqAckReactionClass;
  ack: CliqAckReactionOutcome;
}): string {
  const details = params.messageDetails ?? {
    present: false,
    keys: [],
    messageKeys: [],
  };
  const parts = [
    `handler=${safeHandler(params.handler)}`,
    `schema=${safeSchema(params.handlerSchemaVersion, params.handlerSchema)}`,
    `chatType=${params.chatType}`,
    `nativeMessageIdSource=${safeIdSource(params.nativeMessageIdSource)}`,
    `hasNativeId=${params.hasNativeId}`,
    `messageDetailsPresent=${details.present}`,
    `messageDetailsKeys=${formatKeyList(details.keys)}`,
    `messageDetailsMessageKeys=${formatKeyList(details.messageKeys)}`,
  ];
  if (params.historyId) {
    const count =
      Number.isFinite(params.historyId.candidatesConsidered) &&
      params.historyId.candidatesConsidered >= 0
        ? Math.floor(params.historyId.candidatesConsidered)
        : 0;
    parts.push(`historyCandidates=${count}`);
    const reject = safeHistoryRejectReason(params.historyId.rejectReason);
    if (reject) {
      parts.push(`historyReject=${reject}`);
    }
  }
  parts.push(`ack=${params.ack.status}`);
  if (params.ack.status === "skipped") {
    parts.push(`ackSkip=${params.ack.reason}`);
  }
  const ackClass = safeAckClass(params.ackClass);
  if (ackClass) {
    parts.push(`ackClass=${ackClass}`);
  }
  return `${CLIQ_INBOUND_EVENT_LOG_PREFIX}: ${parts.join(" ")}`;
}
