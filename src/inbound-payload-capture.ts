/**
 * Bounded, opt-in diagnostic capture of redacted inbound webhook payloads
 * (issue #392).
 *
 * Safety invariants:
 * - Off by default. Performs zero filesystem access unless explicitly enabled.
 * - Cannot be enabled by accident: requires BOTH `enabled: true` (strict
 *   boolean) AND `maxEvents` (integer in 1..20). No defaults activate it.
 * - Fail-closed redaction: all string values are replaced with `"<len:N>"`
 *   except a tiny allowlist of structural token fields (`handler`,
 *   `handlerSchema`, `operation`, `type`, `message_type`, `chat_type`).
 *   Secret-like keys redact to `"<redacted>"` without revealing length.
 *   Key names are sanitized to safe identifier characters.
 * - Writes under `<stateDir>/cliq/debug-captures/` with dir mode `0700` and
 *   file mode `0600` using atomic write+fsync+rename.
 * - Persists its per-account counter and `disabled` flag in `state.json` so
 *   auto-disable after `maxEvents` holds across gateway restarts.
 */

import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { CLIQ_NATIVE_MESSAGE_ID_SOURCES } from "./inbound-diagnostics.js";

const VALID_NATIVE_ID_SOURCES = new Set<string>(CLIQ_NATIVE_MESSAGE_ID_SOURCES);
const MAX_PENDING_CAPTURE_PATHS = 64;

export const CLIQ_DEBUG_CAPTURE_MAX_EVENTS = 20;

const MAX_REDACT_DEPTH = 8;
const MAX_OBJECT_KEYS = 64;
const MAX_ARRAY_ITEMS = 20;
const MAX_CAPTURE_BYTES = 64 * 1024;

const SAFE_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9_.:-]{1,32}$/;
const SAFE_ACCOUNT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const ALLOWED_STRUCTURAL_STRING_KEYS = new Set([
  "handler",
  "handlerSchema",
  "operation",
  "type",
  "message_type",
  "chat_type",
]);

const SENSITIVE_KEY_SUBSTRINGS = [
  "secret",
  "token",
  "authorization",
  "password",
  "apikey",
  "api_key",
  "cookie",
  "credential",
];

const JSON_STRING_CONTAINER_KEYS = new Set([
  "message_details",
  "message",
  "data",
  "user",
  "chat",
  "channel",
  "mentions",
  "attachments",
  "links",
  "location",
  "reply_to",
  "forwarded_message",
  "params",
  "thread",
]);

export interface CliqDebugCapturePayloadsConfig {
  enabled: true;
  maxEvents: number;
}

interface CliqCaptureAccountState {
  captured: number;
  maxEvents: number;
  disabled: boolean;
  disabledAt?: string;
}

interface CliqCaptureStateFile {
  version: 1;
  accounts: Record<string, CliqCaptureAccountState>;
}

export type CliqPayloadCaptureResult =
  | {
      captured: true;
      path: string;
      sequence: number;
      maxEvents: number;
      autoDisabled: boolean;
    }
  | {
      captured: false;
      reason: "disabled" | "limit_reached" | "write_error";
    };

/**
 * Strictly normalize `channels.cliq.debugCapturePayloads`.
 *
 * Returns `undefined` (off) unless `raw` is a plain object with
 * `enabled === true` AND `maxEvents` an integer in `1..CLIQ_DEBUG_CAPTURE_MAX_EVENTS`.
 * Any other shape (boolean, string, missing `maxEvents`, `maxEvents` out of
 * range) fails closed to disabled.
 */
export function normalizeCliqDebugCaptureConfig(
  raw: unknown,
): CliqDebugCapturePayloadsConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.enabled !== true) return undefined;
  const maxEvents = record.maxEvents;
  if (
    typeof maxEvents !== "number" ||
    !Number.isInteger(maxEvents) ||
    maxEvents < 1 ||
    maxEvents > CLIQ_DEBUG_CAPTURE_MAX_EVENTS
  ) {
    return undefined;
  }
  return { enabled: true, maxEvents };
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_SUBSTRINGS.some((sub) => lower.includes(sub));
}

function sanitizeKey(key: string): string {
  return SAFE_KEY_PATTERN.test(key) ? key : "<other>";
}

function redactValue(value: unknown, key: string | undefined, depth: number): unknown {
  if (key && isSensitiveKey(key)) return "<redacted>";
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : "<non-finite>";
  }
  if (typeof value === "string") {
    if (
      key &&
      ALLOWED_STRUCTURAL_STRING_KEYS.has(key) &&
      SAFE_TOKEN_PATTERN.test(value)
    ) {
      return value;
    }
    if (
      depth < MAX_REDACT_DEPTH &&
      key &&
      JSON_STRING_CONTAINER_KEYS.has(key) &&
      (value.trimStart().startsWith("{") || value.trimStart().startsWith("["))
    ) {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (parsed && typeof parsed === "object") {
          return {
            __parsedFromJsonString: true,
            length: value.length,
            value: redactValue(parsed, undefined, depth + 1),
          };
        }
      } catch {
        // Not valid JSON — fall through to length-only placeholder.
      }
    }
    return `<len:${value.length}>`;
  }
  if (depth >= MAX_REDACT_DEPTH) return "<max-depth>";
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    const limit = Math.min(value.length, MAX_ARRAY_ITEMS);
    for (let i = 0; i < limit; i++) {
      out.push(redactValue(value[i], undefined, depth + 1));
    }
    if (value.length > MAX_ARRAY_ITEMS) {
      out.push(`<truncated:${value.length - MAX_ARRAY_ITEMS} more>`);
    }
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    const limit = Math.min(entries.length, MAX_OBJECT_KEYS);
    for (let i = 0; i < limit; i++) {
      const [rawKey, rawVal] = entries[i]!;
      const safeKey = sanitizeKey(rawKey);
      const targetKey = Object.prototype.hasOwnProperty.call(out, safeKey)
        ? `${safeKey}#${i}`
        : safeKey;
      out[targetKey] = redactValue(rawVal, rawKey, depth + 1);
    }
    if (entries.length > MAX_OBJECT_KEYS) {
      out.__truncatedKeys = entries.length - MAX_OBJECT_KEYS;
    }
    return out;
  }
  return `<type:${typeof value}>`;
}

/**
 * Produce a deeply redacted copy of a parsed webhook JSON payload.
 */
export function redactCliqWebhookPayloadForCapture(raw: unknown): unknown {
  return redactValue(raw, undefined, 0);
}

export function resolveCliqDebugCaptureDir(env?: NodeJS.ProcessEnv): string {
  return join(resolveStateDir(env ?? process.env), "cliq", "debug-captures");
}

function normalizeAccountKey(accountId?: string | null): string {
  const trimmed = accountId?.trim();
  if (!trimmed) return "default";
  return SAFE_ACCOUNT_PATTERN.test(trimmed) ? trimmed : "custom";
}

function emptyState(): CliqCaptureStateFile {
  return { version: 1, accounts: {} };
}

function loadState(statePath: string): CliqCaptureStateFile {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return emptyState();
    }
    const record = parsed as Record<string, unknown>;
    if (
      record.version !== 1 ||
      !record.accounts ||
      typeof record.accounts !== "object" ||
      Array.isArray(record.accounts)
    ) {
      return emptyState();
    }
    const accounts: Record<string, CliqCaptureAccountState> = {};
    for (const [key, val] of Object.entries(record.accounts as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const item = val as Record<string, unknown>;
      const captured =
        typeof item.captured === "number" && Number.isFinite(item.captured) && item.captured >= 0
          ? Math.floor(item.captured)
          : 0;
      const maxEvents =
        typeof item.maxEvents === "number" && Number.isFinite(item.maxEvents) && item.maxEvents >= 1
          ? Math.floor(item.maxEvents)
          : 0;
      accounts[key] = {
        captured,
        maxEvents,
        disabled: item.disabled === true,
        ...(typeof item.disabledAt === "string" ? { disabledAt: item.disabledAt } : {}),
      };
    }
    return { version: 1, accounts };
  } catch {
    return emptyState();
  }
}

function writeFileAtomicMode600(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "w", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod failure on platforms that do not support POSIX modes.
    }
    renameSync(tmpPath, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore missing temp file on cleanup.
    }
    throw err;
  }
}

/** Process-local fast path once an account auto-disables. */
const autoDisabledKeys = new Set<string>();
/** Bounded in-memory index mapping an event to its freshly written capture file. */
const pendingCapturePaths = new Map<string, { path: string; captureDir: string }>();

export function resetCliqDebugCaptureCacheForTest(): void {
  autoDisabledKeys.clear();
  pendingCapturePaths.clear();
}

function captureMessageKey(accountId: string | null | undefined, messageId: string): string {
  return `${normalizeAccountKey(accountId)}\0${messageId}`;
}

/**
 * Remember the capture file path for an event whose initial payload lacked a
 * native id so a later `chat.history.id` resolution can update the capture
 * file header without creating a second file or touching `maxEvents`.
 */
export function rememberCliqCapturePathForMessage(params: {
  accountId?: string | null;
  messageId?: string;
  path?: string;
  captureDir?: string;
  env?: NodeJS.ProcessEnv;
}): void {
  const messageId = params.messageId?.trim();
  const path = params.path?.trim();
  if (!messageId || !path) return;
  const captureDir = resolve(params.captureDir ?? resolveCliqDebugCaptureDir(params.env));
  const resolvedPath = resolve(path);
  if (dirname(resolvedPath) !== captureDir) return;
  if (pendingCapturePaths.size >= MAX_PENDING_CAPTURE_PATHS) {
    const oldest = pendingCapturePaths.keys().next().value;
    if (oldest !== undefined) pendingCapturePaths.delete(oldest);
  }
  pendingCapturePaths.set(captureMessageKey(params.accountId, messageId), {
    path: resolvedPath,
    captureDir,
  });
}

/**
 * Atomically update a previously captured file's `nativeMessageIdSource`
 * header from `"none"` to a validated source (for example `"chat.history.id"`).
 * Zero filesystem access unless `rememberCliqCapturePathForMessage` stored a
 * path for this event. Never throws.
 */
export function updateCliqCaptureNativeMessageIdSource(params: {
  accountId?: string | null;
  messageId?: string;
  source: string;
}): boolean {
  const messageId = params.messageId?.trim();
  if (!messageId || !VALID_NATIVE_ID_SOURCES.has(params.source) || params.source === "none") {
    return false;
  }
  const key = captureMessageKey(params.accountId, messageId);
  const entry = pendingCapturePaths.get(key);
  if (!entry) return false;
  pendingCapturePaths.delete(key);
  try {
    if (dirname(entry.path) !== entry.captureDir) return false;
    const parsed = JSON.parse(readFileSync(entry.path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    if (record.nativeMessageIdSource !== "none") return false;
    record.nativeMessageIdSource = params.source;
    writeFileAtomicMode600(entry.path, JSON.stringify(record, null, 2));
    return true;
  } catch {
    return false;
  }
}

/**
 * Capture one redacted webhook payload if explicitly enabled and below limit.
 *
 * Never throws; filesystem errors return `{ captured: false, reason: "write_error" }`
 * so diagnosis never breaks an inbound webhook turn.
 */
export function captureCliqRedactedPayload(params: {
  config: CliqDebugCapturePayloadsConfig | undefined;
  accountId?: string | null;
  payload: unknown;
  handler?: string;
  handlerSchema?: string;
  nativeMessageIdSource?: string;
  repaired?: boolean;
  env?: NodeJS.ProcessEnv;
  captureDir?: string;
  now?: Date;
}): CliqPayloadCaptureResult {
  if (!params.config || params.config.enabled !== true) {
    return { captured: false, reason: "disabled" };
  }
  const maxEvents = Math.min(params.config.maxEvents, CLIQ_DEBUG_CAPTURE_MAX_EVENTS);
  if (!Number.isInteger(maxEvents) || maxEvents < 1) {
    return { captured: false, reason: "disabled" };
  }
  const dir = params.captureDir ?? resolveCliqDebugCaptureDir(params.env);
  const accountKey = normalizeAccountKey(params.accountId);
  const cacheKey = `${dir}\0${accountKey}`;
  if (autoDisabledKeys.has(cacheKey)) {
    return { captured: false, reason: "limit_reached" };
  }
  try {
    const statePath = join(dir, "state.json");
    const state = loadState(statePath);
    const prev = state.accounts[accountKey];
    if (prev && (prev.disabled || prev.captured >= maxEvents)) {
      autoDisabledKeys.add(cacheKey);
      return { captured: false, reason: "limit_reached" };
    }
    const sequence = (prev?.captured ?? 0) + 1;
    const now = params.now ?? new Date();
    const safeTimestamp = now.toISOString().replace(/[:.]/g, "-");
    const seqStr = String(sequence).padStart(3, "0");
    const safeHandler =
      params.handler && SAFE_TOKEN_PATTERN.test(params.handler)
        ? params.handler
        : "unknown";
    const safeSchema =
      params.handlerSchema && SAFE_TOKEN_PATTERN.test(params.handlerSchema)
        ? params.handlerSchema
        : "missing";
    const safeSource =
      params.nativeMessageIdSource && VALID_NATIVE_ID_SOURCES.has(params.nativeMessageIdSource)
        ? params.nativeMessageIdSource
        : "none";

    const envelope: Record<string, unknown> = {
      schemaVersion: 1,
      capturedAt: now.toISOString(),
      sequence,
      maxEvents,
      handler: safeHandler,
      handlerSchema: safeSchema,
      nativeMessageIdSource: safeSource,
      ...(params.repaired ? { bodyRepaired: true } : {}),
      payload: redactCliqWebhookPayloadForCapture(params.payload),
    };
    let serialized = JSON.stringify(envelope, null, 2);
    if (Buffer.byteLength(serialized, "utf8") > MAX_CAPTURE_BYTES) {
      serialized = JSON.stringify(
        {
          schemaVersion: 1,
          capturedAt: now.toISOString(),
          sequence,
          maxEvents,
          handler: safeHandler,
          handlerSchema: safeSchema,
          nativeMessageIdSource: safeSource,
          truncated: true,
          originalBytes: Buffer.byteLength(serialized, "utf8"),
        },
        null,
        2,
      );
    }

    const filePath = join(dir, `capture-${accountKey}-${seqStr}-${safeTimestamp}.json`);
    writeFileAtomicMode600(filePath, serialized);

    const autoDisabled = sequence >= maxEvents;
    state.accounts[accountKey] = {
      captured: sequence,
      maxEvents,
      disabled: autoDisabled,
      ...(autoDisabled ? { disabledAt: now.toISOString() } : {}),
    };
    writeFileAtomicMode600(statePath, JSON.stringify(state, null, 2));
    if (autoDisabled) {
      autoDisabledKeys.add(cacheKey);
    }
    return {
      captured: true,
      path: filePath,
      sequence,
      maxEvents,
      autoDisabled,
    };
  } catch {
    return { captured: false, reason: "write_error" };
  }
}
