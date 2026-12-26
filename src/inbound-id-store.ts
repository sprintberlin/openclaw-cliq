/**
 * Value-free observation store tracking whether inbound Zoho Cliq payloads
 * delivered a native message id and which field yielded it (issue #390).
 *
 * Only field-source names, booleans, counts, and ISO timestamps are persisted
 * — never message text, sender ids, message ids, or secrets. Atomic mode-600
 * writes match `src/inbound-catchup-store.ts`.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import {
  CLIQ_NATIVE_MESSAGE_ID_SOURCES,
  type CliqNativeMessageIdSource,
} from "./inbound-diagnostics.js";

export type CliqRecordedIdSource = CliqNativeMessageIdSource;

export interface CliqAccountIdObservation {
  lastSeenAt: string;
  lastSource: CliqRecordedIdSource;
  nativeSeen: boolean;
  sources: Partial<Record<CliqRecordedIdSource, number>>;
}

interface CliqInboundIdStoreFile {
  version: 1;
  accounts: Record<string, CliqAccountIdObservation>;
}

const VALID_SOURCES = new Set<string>(CLIQ_NATIVE_MESSAGE_ID_SOURCES);

function emptyStore(): CliqInboundIdStoreFile {
  return { version: 1, accounts: {} };
}

export function resolveCliqInboundIdStorePath(env?: NodeJS.ProcessEnv): string {
  return join(resolveStateDir(env ?? process.env), "cliq", "inbound-id-observations.json");
}

function normalizeAccountKey(accountId?: string | null): string {
  const trimmed = accountId?.trim();
  return trimmed && trimmed.length <= 128 ? trimmed : "default";
}

function sanitizeObservation(raw: unknown): CliqAccountIdObservation | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const lastSeenAt = typeof record.lastSeenAt === "string" ? record.lastSeenAt : "";
  const lastSource =
    typeof record.lastSource === "string" && VALID_SOURCES.has(record.lastSource)
      ? (record.lastSource as CliqRecordedIdSource)
      : "none";
  const nativeSeen = record.nativeSeen === true;
  const sources: Partial<Record<CliqRecordedIdSource, number>> = {};
  if (record.sources && typeof record.sources === "object" && !Array.isArray(record.sources)) {
    for (const [key, value] of Object.entries(record.sources as Record<string, unknown>)) {
      if (VALID_SOURCES.has(key) && typeof value === "number" && Number.isFinite(value) && value >= 0) {
        sources[key as CliqRecordedIdSource] = Math.floor(value);
      }
    }
  }
  return { lastSeenAt, lastSource, nativeSeen, sources };
}

function loadStore(path: string): CliqInboundIdStoreFile {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyStore();
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || !record.accounts || typeof record.accounts !== "object" || Array.isArray(record.accounts)) {
      return emptyStore();
    }
    const accounts: Record<string, CliqAccountIdObservation> = {};
    for (const [key, value] of Object.entries(record.accounts as Record<string, unknown>)) {
      const obs = sanitizeObservation(value);
      if (obs) accounts[key] = obs;
    }
    return { version: 1, accounts };
  } catch {
    return emptyStore();
  }
}

function writeStoreAtomic(path: string, store: CliqInboundIdStoreFile): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "w", 0o600);
    writeFileSync(fd, JSON.stringify(store, null, 2));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, path);
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure on cleanup.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore missing temp file on cleanup.
    }
  }
}

/** Process-local memory so repeated events of the same source do not rewrite disk. */
const memoryCache = new Map<string, CliqInboundIdStoreFile>();
/** Last disk write timestamp per store+account so doctor sees fresh counters without hammering disk. */
const lastPersistedAt = new Map<string, number>();
const PERIODIC_PERSIST_MS = 60_000;

export function resetCliqInboundIdStoreCacheForTest(): void {
  memoryCache.clear();
  lastPersistedAt.clear();
}

export function readCliqInboundIdObservation(params: {
  accountId?: string | null;
  env?: NodeJS.ProcessEnv;
  storePath?: string;
} = {}): CliqAccountIdObservation | undefined {
  const path = params.storePath ?? resolveCliqInboundIdStorePath(params.env);
  const store = loadStore(path);
  return store.accounts[normalizeAccountKey(params.accountId)];
}

/**
 * Record an observed native message-id source for one inbound event.
 *
 * Persists only on state transitions (first event, new source kind,
 * `lastSource` change, or `nativeSeen` flipping false → true) so high-volume
 * traffic never hammers disk. Best-effort: never throws.
 */
export function recordCliqInboundIdObservation(params: {
  accountId?: string | null;
  source: CliqRecordedIdSource;
  env?: NodeJS.ProcessEnv;
  storePath?: string;
  now?: Date;
}): void {
  try {
    const path = params.storePath ?? resolveCliqInboundIdStorePath(params.env);
    const key = normalizeAccountKey(params.accountId);
    const store = memoryCache.get(path) ?? loadStore(path);
    const prev = store.accounts[key];
    const hasNative = params.source !== "none";
    const isNewAccount = prev === undefined;
    const isNewSource = prev === undefined || prev.sources[params.source] === undefined;
    const sourceChanged = prev?.lastSource !== params.source;
    const nativeFlipped = hasNative && !prev?.nativeSeen;
    const now = params.now ?? new Date();
    const nowMs = now.getTime();
    const persistKey = `${path}\0${key}`;
    const lastWriteMs = lastPersistedAt.get(persistKey) ?? 0;
    const periodicDue = nowMs - lastWriteMs >= PERIODIC_PERSIST_MS;
    const next: CliqAccountIdObservation = {
      lastSeenAt: now.toISOString(),
      lastSource: params.source,
      nativeSeen: Boolean(prev?.nativeSeen) || hasNative,
      sources: {
        ...(prev?.sources ?? {}),
        [params.source]: (prev?.sources[params.source] ?? 0) + 1,
      },
    };
    store.accounts[key] = next;
    memoryCache.set(path, store);
    if (isNewAccount || isNewSource || sourceChanged || nativeFlipped || periodicDue) {
      writeStoreAtomic(path, store);
      lastPersistedAt.set(persistKey, nowMs);
    }
  } catch {
    // Observability must never fail an inbound webhook turn.
  }
}

export function formatCliqInboundIdObservation(
  observation: CliqAccountIdObservation | undefined,
): string {
  if (!observation) {
    return "native message id observation: unknown (no inbound events recorded yet)";
  }
  const sources = Object.entries(observation.sources)
    .filter(([, count]) => typeof count === "number" && count > 0)
    .map(([source, count]) => `${source}=${count}`)
    .join(", ");
  const lastSeenPart = observation.lastSeenAt ? `, lastSeenAt=${observation.lastSeenAt}` : "";
  if (observation.nativeSeen) {
    return `native message id observation: seen (last source=${observation.lastSource}${lastSeenPart}, sources: ${sources || "none"})`;
  }
  return `native message id observation: not seen (last source=${observation.lastSource}${lastSeenPart}, sources: ${sources || "none"})`;
}
