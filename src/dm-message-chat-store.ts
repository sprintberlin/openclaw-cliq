/**
 * Bounded, opaque mapping from outbound DM message ids to their Cliq `chat_id`
 * (`CT_xxx`), so a subsequent `openclaw message edit --channel cliq -t user:<id>
 * --message-id <id>` invocation (which runs in a separate CLI process and has no
 * `--chat-id` flag in OpenClaw core) can edit a DM that this plugin just sent
 * (issue #419).
 *
 * The key is `SHA-256(accountId + "\0" + userId + "\0" + messageId)`, so the
 * state file does not expose user ids or message ids in plaintext keys, isolates
 * accounts, and binds every lookup to the DM user the message was sent to.
 * Atomic mode-600 writes follow `src/inbound-id-store.ts` and
 * `src/inbound-catchup-store.ts`.
 */

import { createHash } from "node:crypto";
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
import { isCliqChatId } from "./heartbeat.js";

/** Drop entries older than 30 days on write/read. */
export const CLIQ_DM_MESSAGE_CHAT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Cap stored entries to keep the state file small. */
export const CLIQ_DM_MESSAGE_CHAT_MAX_ENTRIES = 500;

interface CliqDmMessageChatEntry {
  chatId: string;
  updatedAt: number;
}

interface CliqDmMessageChatStoreFile {
  version: 1;
  messages: Record<string, CliqDmMessageChatEntry>;
}

function emptyStore(): CliqDmMessageChatStoreFile {
  return { version: 1, messages: {} };
}

function normalizeAccountKey(accountId?: string | null): string {
  const trimmed = accountId?.trim();
  return trimmed && trimmed.length <= 128 ? trimmed : "default";
}

export function resolveCliqDmMessageChatStorePath(env?: NodeJS.ProcessEnv): string {
  return join(resolveStateDir(env ?? process.env), "cliq", "dm-message-chats.json");
}

/** SHA-256 keeps user/message ids opaque at rest and binds lookup to account + user + message. */
export function cliqDmMessageChatKey(
  accountId: string | null | undefined,
  userId: string,
  messageId: string,
): string {
  return createHash("sha256")
    .update(`${normalizeAccountKey(accountId)}\0${userId.trim()}\0${messageId.trim()}`)
    .digest("hex");
}

function sanitizeEntry(raw: unknown): CliqDmMessageChatEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.chatId !== "string" || !isCliqChatId(rec.chatId)) return undefined;
  if (typeof rec.updatedAt !== "number" || !Number.isFinite(rec.updatedAt)) return undefined;
  return { chatId: rec.chatId.trim(), updatedAt: rec.updatedAt };
}

function loadStore(path: string): CliqDmMessageChatStoreFile {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyStore();
    const rec = parsed as Record<string, unknown>;
    if (
      rec.version !== 1 ||
      !rec.messages ||
      typeof rec.messages !== "object" ||
      Array.isArray(rec.messages)
    ) {
      return emptyStore();
    }
    const messages: Record<string, CliqDmMessageChatEntry> = {};
    for (const [key, value] of Object.entries(rec.messages as Record<string, unknown>)) {
      const entry = sanitizeEntry(value);
      if (entry) messages[key] = entry;
    }
    return { version: 1, messages };
  } catch {
    return emptyStore();
  }
}

function pruneStore(
  store: CliqDmMessageChatStoreFile,
  now: number,
): CliqDmMessageChatStoreFile {
  const cutoff = now - CLIQ_DM_MESSAGE_CHAT_TTL_MS;
  const fresh = Object.entries(store.messages).filter(([, entry]) => entry.updatedAt >= cutoff);
  if (fresh.length > CLIQ_DM_MESSAGE_CHAT_MAX_ENTRIES) {
    fresh.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    fresh.length = CLIQ_DM_MESSAGE_CHAT_MAX_ENTRIES;
  }
  const messages: Record<string, CliqDmMessageChatEntry> = {};
  for (const [key, entry] of fresh) {
    messages[key] = entry;
  }
  return { version: 1, messages };
}

function writeStoreAtomic(path: string, store: CliqDmMessageChatStoreFile): void {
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

/**
 * Record the Cliq `chat_id` (`CT_xxx`) returned when sending a DM message.
 * Best-effort: never throws so a state-directory error cannot fail a send.
 */
export function recordCliqDmMessageChatId(params: {
  accountId?: string | null;
  userId: string;
  messageId: string;
  chatId: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
  storePath?: string;
}): void {
  try {
    const userId = params.userId.trim();
    const messageId = params.messageId.trim();
    const chatId = params.chatId.trim();
    if (!userId || !messageId || !isCliqChatId(chatId)) return;
    const path = params.storePath ?? resolveCliqDmMessageChatStorePath(params.env);
    const now = params.now ?? Date.now();
    const store = loadStore(path);
    store.messages[cliqDmMessageChatKey(params.accountId, userId, messageId)] = {
      chatId,
      updatedAt: now,
    };
    writeStoreAtomic(path, pruneStore(store, now));
  } catch {
    // Best-effort cache: never fail an outbound send.
  }
}

/**
 * Look up the Cliq `chat_id` (`CT_xxx`) for a DM message previously sent by
 * this plugin to `userId` on `accountId`. Reads from disk on each call so
 * separate CLI invocations (`send` then `edit`) see fresh entries without
 * stale caches. Never throws.
 */
export function readCliqDmMessageChatId(params: {
  accountId?: string | null;
  userId: string;
  messageId: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
  storePath?: string;
}): string | undefined {
  try {
    const userId = params.userId.trim();
    const messageId = params.messageId.trim();
    if (!userId || !messageId) return undefined;
    const path = params.storePath ?? resolveCliqDmMessageChatStorePath(params.env);
    const now = params.now ?? Date.now();
    const store = loadStore(path);
    const entry = store.messages[cliqDmMessageChatKey(params.accountId, userId, messageId)];
    if (!entry) return undefined;
    if (entry.updatedAt < now - CLIQ_DM_MESSAGE_CHAT_TTL_MS) return undefined;
    return entry.chatId;
  } catch {
    return undefined;
  }
}
