import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import type { SecretInput } from "openclaw/plugin-sdk/secret-input-runtime";
import {
  resolveChannelPreviewStreamMode,
  resolveChannelProgressDraftConfig,
  type ChannelStreamingProgressConfig,
  type StreamingMode,
} from "openclaw/plugin-sdk/channel-outbound";
import { classifyCliqSendResponse, CliqSendError, parseRetryAfterMs, withSendRetry, withTransportRetry, type RetryBackoffOptions, type RetryOptions, type SendRetryAttemptEvent, type SendRetryOptions } from "./send-retry.js";
import {
  formatCliqErrorForLog,
  getCliqDefaultLogger,
  truncateForLog,
  type CliqLogger,
} from "./logger.js";
import type { CliqButton } from "./presentation.js";
import type { ChannelReadAssertion } from "./sdk-compat.js";
import type { CliqTrustedOrganizationConfig } from "./trusted-org.js";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { cliqCardToV3MessageCard, type V3CardSectionInput, type V3CardSlideInput } from "./v3-card.js";
import { resolveCliqSecretString } from "./secret-resolve.js";
import {
  assertCliqMaxBytes,
  CLIQ_ERROR_BODY_MAX_BYTES,
  CliqAttachmentTooLargeError,
  DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES,
  DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES,
  readResponseBytesWithLimit,
  readResponseTextPrefixWithLimit,
  resolveCliqInboundMediaMaxBytes,
} from "./media-limits.js";

export { CliqAttachmentTooLargeError };

export interface DownloadAttachmentOptions {
  /** Maximum response body size in bytes (defaults to `DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES`). */
  maxBytes?: number;
}
import { paginateList } from "./pagination.js";
import {
  appendCliqDataCenterHint as appendDcHint,
  findCliqDataCenterByApiBase,
  findCliqDataCenterByApiDomain,
} from "./region.js";
import { normalizeCliqAttachment } from "./attachment-normalization.js";
import {
  normalizeCliqDebugCaptureConfig,
  type CliqDebugCapturePayloadsConfig,
} from "./inbound-payload-capture.js";

const EU_API_BASE = "https://cliq.zoho.eu";
const EU_OAUTH_BASE = "https://accounts.zoho.eu";

const MESSAGE_CHAR_LIMIT = 5000;

const KNOWN_OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_client",
  "invalid_grant",
  "invalid_code",
  "invalid_scope",
  "oauthtoken_scope_invalid",
  "rate_limited",
]);

const ZOHO_OAUTH_RATE_LIMIT_BODY_RE =
  /too many requests|rate[_ -]?limit(?:ed|\s+exceeded)?/i;

/**
 * Normalize a comma-separated OAuth scope string into a deduplicated list of
 * trimmed non-empty scope names.
 */
function parseScopeList(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

/**
 * Detect whether a Zoho OAuth token endpoint response indicates rate limiting.
 * Zoho EU returns HTTP 400 ("Access Denied: You have made too many requests
 * continuously.") in addition to standard HTTP 429 responses.
 */
export function isZohoOAuthRateLimitResponse(status: number, body: string): boolean {
  if (status === 429) return true;
  if (status !== 400 && status !== 403 && status !== 503) return false;
  return ZOHO_OAUTH_RATE_LIMIT_BODY_RE.test(body);
}

/**
 * Error thrown when Zoho OAuth rate-limits token requests (HTTP 429 or Zoho's
 * HTTP 400 "too many requests continuously" response), or while a client-side
 * cooldown after such a response is active. Never echoes the raw response body.
 */
export class CliqOAuthRateLimitError extends Error {
  readonly status: number;
  readonly code = "rate_limited" as const;
  readonly retryAfterMs?: number;
  readonly grant: "client_credentials" | "refresh_token";

  constructor(
    status: number,
    grant: "client_credentials" | "refresh_token",
    retryAfterMs?: number,
  ) {
    const label = grant === "refresh_token" ? "refresh token" : "token";
    const retryHint =
      retryAfterMs !== undefined && retryAfterMs > 0
        ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)`
        : "";
    super(
      `cliq: OAuth ${label} request failed (${status}): rate_limited — Zoho rate-limited OAuth token requests${retryHint}; wait before retrying (cached gateway tokens remain usable)`,
    );
    this.name = "CliqOAuthRateLimitError";
    this.status = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
    this.grant = grant;
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

export function isCliqOAuthRateLimitError(err: unknown): err is CliqOAuthRateLimitError {
  return err instanceof CliqOAuthRateLimitError;
}

function extractKnownOAuthErrorCode(body: string): string | undefined {
  const trimmed = body.trim();
  if (KNOWN_OAUTH_ERROR_CODES.has(trimmed)) return trimmed;
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    for (const key of ["error", "code"]) {
      const value = record[key];
      if (typeof value === "string" && KNOWN_OAUTH_ERROR_CODES.has(value)) return value;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export class CliqChatHistoryHttpError extends Error {
  readonly status: number;
  readonly code?: "operation_failed" | "oauthtoken_scope_invalid";

  constructor(status: number, code: unknown, message = "cliq: chat-history request failed") {
    super(message);
    this.name = "CliqChatHistoryHttpError";
    this.status = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
    if (code === "operation_failed" || code === "oauthtoken_scope_invalid") {
      this.code = code;
    }
  }
}

/**
 * Live company attachment path Zoho delivers in webhook payloads
 * (observed 2026-09-14): `/company/{orgId}/v2/attachments/{opaqueId}`.
 */
const CLIQ_COMPANY_ATTACHMENT_PATH = /^\/company\/\d+\/v2\/attachments\/[A-Za-z0-9_-]+$/;

/** Allowed inbound attachment download pathnames on the Cliq API origin. */
export function isAllowedCliqAttachmentPath(pathname: string): boolean {
  return pathname.startsWith("/api/") || CLIQ_COMPANY_ATTACHMENT_PATH.test(pathname);
}

/** Redact long opaque segments so rejection logs stay diagnostic but bounded. */
export function redactCliqAttachmentPath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => (segment.length > 16 ? `${segment.slice(0, 12)}…` : segment))
    .join("/");
}

/**
 * Default minimum wall-clock distance between two in-place preview edits of
 * the same draft while the streaming preview is active (issue #175). Matches the
 * 1s block-coalesce window the channel publishes to the SDK.
 */
export const DEFAULT_CLIQ_STREAMING_MIN_EDIT_INTERVAL_MS = 1_000;

/**
 * OpenClaw Core's preview-streaming mode (issue #207). Mirrors Core's
 * `StreamingMode` union: the SDK's `resolveChannelPreviewStreamMode` parses
 * and returns exactly these four values, so the plugin does not re-implement
 * the parser — it only supplies the Cliq default and legacy compatibility.
 */
export type CliqStreamingMode = StreamingMode;

/**
 * Core progress-draft settings consumed by the SDK's progress compositor.
 * Read out of config with `resolveChannelProgressDraftConfig`; the plugin
 * carries the object through unchanged rather than duplicating Core's
 * defaults, which live in the SDK helpers that read this shape.
 */
export type CliqStreamingProgressConfig = ChannelStreamingProgressConfig;

/** Native v3 typing exposure. Activities are attributed to the refresh-token owner. */
export type CliqHeartbeatTypingMode = "off" | "dm" | "all";

/**
 * Effective webhook ack timing (issue #261).
 *
 * - `"after_receive_record"` — durable-before-ack: the Core ingress queue
 *   records the parsed event BEFORE the HTTP 200 is written. A crash between
 *   ack and turn adoption re-dispatches exactly once on restart.
 * - `"after_dispatch"` — blocking compatibility mode: HTTP 200 waits for
 *   full dispatch. Useful while operators work around the 40 s Deluge
 *   invokeUrl timeout (#123), but turns longer than the timeout redeliver.
 * - `"immediate"` — legacy alias kept for readability; resolved to
 *   `after_receive_record` after a single Doctor migration warning. The
 *   plugin never bypasses the durable append any more.
 */
export type CliqAckPolicy =
  | "after_receive_record"
  | "after_dispatch"
  | "immediate";

/** Default ack policy when `channels.cliq.ackPolicy` is unset. */
export const CLIQ_DEFAULT_ACK_POLICY: CliqAckPolicy = "after_receive_record";

/** True when the literal legacy `"immediate"` value was used (Doctor hint). */
export function normalizeCliqAckPolicy(value: unknown): {
  policy: CliqAckPolicy;
  legacyImmediate: boolean;
} {
  if (value === "after_dispatch") return { policy: "after_dispatch", legacyImmediate: false };
  if (value === "after_receive_record")
    return { policy: "after_receive_record", legacyImmediate: false };
  if (value === "immediate")
    return { policy: "after_receive_record", legacyImmediate: true };
  return { policy: CLIQ_DEFAULT_ACK_POLICY, legacyImmediate: false };
}

/**
 * Effective Cliq default preview mode when neither `streaming.mode` nor the
 * legacy `streaming.preview` is set. `"partial"` preserves today's
 * answer-preview behavior; progress mode stays an explicit opt-in until the
 * progress-draft work lands and is verified live.
 */
export const DEFAULT_CLIQ_STREAMING_MODE: CliqStreamingMode = "partial";

/**
 * How a visible final answer replaces an active progress or placeholder draft
 * (issue #400). `"edit"` (default) edits the final answer into the draft in
 * place. `"new"` sends the final answer as a fresh message first (so Cliq
 * notifies and scrolls) and then retires the draft (delete first, else edit
 * into a short quiet closing line).
 */
export type CliqStreamingFinalDelivery = "edit" | "new";

/** Default final-delivery strategy when `streaming.finalDelivery` is unset. */
export const DEFAULT_CLIQ_STREAMING_FINAL_DELIVERY: CliqStreamingFinalDelivery = "edit";


/** REST API generation used for outbound calls that have a v3 equivalent. */
export type CliqApiVersion = "v2" | "v3";

/**
 * The four outbound endpoint families that have a v3 equivalent and are
 * therefore configurable per-family via `apiVersion`. Other families
 * (message edit, reactions, media posts, directory listing, file download,
 * channel-chat-id resolution, message list) are **locked to v2** — v3 has
 * no endpoint for them (confirmed against the v3 REST docs) — and never
 * consult `resolveApiVersion`.
 */
export type CliqApiFamily = "dmPost" | "channelPost" | "channelCard" | "delete";

/**
 * Built-in per-family v3 defaults. `dmPost` and `channelPost` default to
 * `"v3"` because both send `sync_message: true` and return an editable
 * `message_id` (DMs under `message_details.<userId>.{chat_id, message_id}`;
 * channels as top-level `{ message_id }`), unlocking thinking placeholders and
 * live in-place progress drafts in DMs and channels alike (issue #379). The
 * other migratable families stay `"v2"` by default: v3 channel card posts as
 * the authenticated user (not the bot), and v3 delete offers no functional win.
 */
export const CLIQ_API_FAMILY_DEFAULTS: Record<CliqApiFamily, CliqApiVersion> = {
  dmPost: "v3",
  channelPost: "v3",
  channelCard: "v2",
  delete: "v2",
};

/**
 * `apiVersion` config shape: EITHER a string global override OR a per-family
 * object. A string `"v3"` forces ALL migratable families to v3; `"v2"`
 * forces all to v2. An object overrides per-family, falling back to
 * {@link CLIQ_API_FAMILY_DEFAULTS} for any family left unset. Locked
 * families (edit / reactions / media / directory / file / chat-id
 * resolution) stay v2 regardless — they have no v3 endpoint.
 */
export type CliqApiVersionConfig =
  | CliqApiVersion
  | Partial<Record<CliqApiFamily, CliqApiVersion>>;

/**
 * Resolve a single family's API version from a config (string global
 * override, per-family object, or `undefined` for the built-in defaults).
 * A string `"v3"` resolves every migratable family to `"v3"`; `"v2"` to
 * `"v2"`. An object resolves the named family (falling back to the
 * family default when unset or invalid). Never throws — an unknown
 * value falls back to the family default.
 */
export function resolveCliqApiVersion(
  config: CliqApiVersionConfig | undefined,
  family: CliqApiFamily,
): CliqApiVersion {
  const def = CLIQ_API_FAMILY_DEFAULTS[family];
  if (config === undefined) return def;
  if (typeof config === "string") {
    return config === "v3" ? "v3" : "v2";
  }
  const v = config[family];
  if (v === "v3") return "v3";
  if (v === "v2") return "v2";
  return def;
}

/**
 * Normalize a raw `apiVersion` config value (from a channel section) into a
 * validated {@link CliqApiVersionConfig}: a `"v2"` / `"v3"` string, a
 * per-family object with only `v2`/`v3` values, or `undefined` (use the
 * built-in defaults). Unknown string values fall back to `undefined` (the
 * defaults); unknown object values are dropped. Never throws.
 */
export function normalizeCliqApiVersionConfig(
  raw: unknown,
): CliqApiVersionConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    return raw === "v3" || raw === "v2" ? raw : undefined;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const out: Partial<Record<CliqApiFamily, CliqApiVersion>> = {};
    for (const key of Object.keys(obj) as Array<keyof typeof obj>) {
      const fam = key as CliqApiFamily;
      const val = obj[key];
      if (val === "v2" || val === "v3") {
        out[fam] = val;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/**
 * Outbound endpoint families and their v3 readiness:
 *  - channel **text** posts → v3 default (override to `"v2"` via
 *    `apiVersion`); sends `sync_message: true` so Zoho returns `{ message_id }`
 *    for in-place edits (issue #379).
 *  - bot **DM** posts → v3 default (override to `"v2"` via `apiVersion`); routes
 *    through the v3 "Send a bot message" endpoint
 *    `POST /api/v3/bots/{botId}/messages` with `userids` + `sync_message`
 *    (scope `ZohoCliq.Webhooks.CREATE` — same as v2 DMs, no refresh token).
 *  - message **delete** → v3 available (opt-in via `apiVersion: "v3"`); uses
 *    the v3 "Delete multiple messages" endpoint
 *    `DELETE /api/v3/chats/{chatId}/messagess?message_ids=<id>` with a single
 *    id (scope `ZohoCliq.Messages.DELETE` — user-context, refresh-token
 *    grant, same constraint as `Messages.UPDATE`). v3 has NO single-message
 *    delete endpoint, only the bulk one — a 1-element delete-multiple call.
 *  - channel **card/button** posts → v3 available (opt-in via
 *    `apiVersion: "v3"`, channel/non-DM only); routes through the v3 Message
 *    Card endpoint `POST /api/v3/channels/{name}/message` (note: `channels`,
 *    not `channelsbyname`, singular `message`) with scope
 *    `ZohoCliq.Channels.CREATE` and a `modern-inline` Message Card body
 *    (header + optional text slide + action buttons) rendered by
 *    `cliqCardToV3MessageCard`. DM cards stay v2 (the v3 Message Card DM
 *    endpoint needs a chat id the DM send path does not have). The v3 docs
 *    do not document a `bot_unique_name` query param, so a v3 channel card
 *    posts AS THE AUTHENTICATED USER (not as the bot).
 *  - channel **media** posts, message edit / list, reactions, directory,
 *    file download, channel-chat-id resolution → v2 only. Confirmed against
 *    the v3 REST docs: v3 Messages has only delete-multiple, post, forward,
 *    search (no single-message edit or get); v3 Chats has no message
 *    operations at all; v3 has no reactions endpoint anywhere (not under
 *    Messages, Chats, or Threads — only Stars + Pin Messages exist as
 *    reaction-adjacent surfaces); v3 has no Files API and no channelsbyname
 *    lookup (v3 chat retrieval is by CHAT_ID, not by unique name). These
 *    families therefore stay v2 indefinitely (v3 dead ends — no swap
 *    available). The message-delete family was migrated in its own
 *    increment (v3 bulk-delete with a 1-element `message_ids` list, scope
 *    `Messages.DELETE`); the channel card/button family was migrated in its
 *    own increment (v3 Message Card `modern-inline`, scope `Channels.CREATE`).
 *
 * v3 channel text post: `POST /api/v3/channelsbyname/{name}/messages?bot_unique_name={bot}`
 * with body `{ text, reply_to?, sync_message: true }` and the
 * `ZohoCliq.Webhooks.CREATE` scope (via `client_credentials` — unlike the v2
 * channel endpoint, which requires `ZohoCliq.Channels.UPDATE` and a
 * user-context refresh token; note: `client_credentials` for the v3 channel
 * post is NOT yet proven live — see issue #379). With `sync_message: true`,
 * Zoho answers HTTP 200 `{ message_id }` (URL-encoded, decoded once by
 * `parseCliqMessageRef`); without it, Zoho answers 204 with no id. The chat
 * id comes from the inbound turn's `chat.id` or `resolveChannelChatId`, and
 * editing still uses `PUT /api/v2/chats/{chatId}/messages/{messageId}`
 * (`ZohoCliq.Messages.UPDATE` on a user-context refresh token). v3 does NOT
 * support a `buttons` field (buttons moved to Message Cards in v3), so
 * `sendCard` stays on v2 regardless of `apiVersion`.
 */
export interface CliqChannelConfig {
  /**
   * Whether this Cliq channel/account is active. Defaults to `true`, so an
   * existing config without the key behaves exactly as before.
   *
   * This is the *channel-level* switch and matches the shape every bundled
   * channel uses (`channels.telegram.enabled`, …); the plugin's own setup
   * wizard has always written it. `plugins.entries.cliq.enabled: false` is a
   * different, stronger switch owned by OpenClaw: it stops the plugin from
   * loading at all, so nothing here can re-enable it.
   */
  enabled?: boolean;
  clientId?: string;
  /**
   * OAuth `client_credentials` grant secret. May be a plaintext string or a
   * structured SecretRef (the form `openclaw secrets apply` rewrites plaintext
   * into); resolved to a literal string by `resolveCliqConfig` via
   * `resolveCliqSecretString` (plaintext + env-backed refs synchronously).
   */
  clientSecret?: SecretInput;
  botId?: string;
  botName?: string;
  /**
   * Additional sender identities that belong to THIS bot (for example the
   * internal `b-…` id Cliq reports on bot-authored channel messages). These
   * identities count as self for loop prevention and as this bot when
   * resolving reply/quote or mentions-array context.
   *
   * Keep other workspace bots out of this list. Put those in
   * `selfSenderIds`, where they are ignored as senders but never mistaken for
   * this bot in mention/reply directedness checks.
   */
  ownSenderIds?: string[];
  /**
   * Shared secret used to verify `x-cliq-webhook-secret` on inbound delivery.
   * Plaintext or SecretRef (resolved at runtime). Required for inbound
   * delivery; when unset or when a configured ref cannot be resolved, the
   * webhook rejects the request with 503 without dispatching an agent turn.
   */
  webhookSecret?: SecretInput;
  /**
   * Public HTTPS URL Zoho posts to. Written by setup; used by the tooling to
   * tell whether a preflight is checking *this* install (see issue #106).
   * Never used for routing — the gateway always serves `/cliq/webhook`.
   */
  publicWebhookUrl?: string;
  /** ISO timestamp of the last passing public webhook verification. */
  inboundVerifiedAt?: string;
  /** ISO timestamp of the last failing public webhook verification. */
  inboundVerificationFailedAt?: string;
  /**
   * Opt-in bounded recovery of messages that exist in a chat but never became
   * webhook turns. It runs only after an admitted live inbound; it is never a
   * timer or polling loop. Disabled by default.
   */
  inboundCatchup?: {
    enabled?: boolean;
    /** Recent messages to inspect per admitted inbound (1–50). */
    limit?: number;
  };
  /**
   * Opt-in recovery of reply/quote context from chat history (issue #230).
   *
   * The bot Message handler forwards no parent reference, but Cliq stores one
   * on the message itself as `replied_to` (verified live 2026-09-07). Unlike a
   * forward, a reply carries no marker in the handler payload, so recovery
   * cannot be gated on evidence and costs one `GET /chats/{id}/messages` read
   * per inbound message. Off by default; needs a user-context refresh token.
   */
  replyContextRecovery?: {
    enabled?: boolean;
  };
  media?: {
    maxInboundMb?: number;
  };
  /**
   * Native v3 typing activity policy (issue #222).
   *
   * Cliq attributes `/chats/{chatId}/activities` to the human owner of the
   * refresh token; the API has no bot/sender override. `"dm"` is therefore
   * the safe default: shared rooms never show a human as typing for the bot.
   * `"all"` explicitly accepts that identity caveat for channels; `"off"`
   * disables native typing entirely.
   */
  heartbeat?: {
    typing?: CliqHeartbeatTypingMode;
  };
  /**
   * Native-command authorization policy for UNMENTIONED always-on group
   * turns (issues #316, #406, `channels.cliq.commands`).
   * - `"off"`: #285 guard — unaddressed `/command` chatter is ambient noise
   *   and never executes a session-level command.
   * - `"allowlist"`: authorize the command only when the sender is a
   *   trusted human — on `allowFrom` (incl. `*`), the SDK allow-from
   *   store, or pairing-approved. Bot senders (`botId` / `botName` /
   *   `ownSenderIds` / `selfSenderIds`) are never authorized in any mode,
   *   so the #283/#285 bot ping-pong protection stays intact. DMs,
   *   explicit @mentions, and replies to this bot remain authorized
   *   regardless of this option (#91).
   *
   * When unset, defaults to `"allowlist"` if `allowFrom` lists explicit
   * non-wildcard user ids (not `"*"`), and to `"off"` otherwise (#406).
   * Per-channel override: `groups.<ch>.commandUnmentioned`.
   */
  commands?: {
    unmentioned?: "off" | "allowlist";
  };
  allowFrom?: string[];
  dmPolicy?: string;
  groupPolicy?: string;
  groups?: Record<string, unknown>;
  trustedOrganization?: CliqTrustedOrganizationConfig;
  /**
   * Additional sender ids / names / emails whose inbound messages are
   * silently dropped as "self" (never dispatched to an agent). Use this to
   * ignore the bot's own alternate identity (e.g. its Zoho user id when the
   * webhook delivers a zuid that differs from `botId`) and other Cliq bots
   * in the same workspace that must not trigger this agent (bot-to-bot
   * loop prevention). The bot's own `botId` and `botName` are always
   * treated as self implicitly; this list is for *additional* identities.
   */
  selfSenderIds?: string[];
  /**
   * When the webhook acknowledges Cliq relative to the inbound dispatch
   * (issue #261).
   * - `"after_receive_record"` (default): the Core durable ingress queue
   *   records the parsed event BEFORE the HTTP 200 is written, so a crash
   *   between ack and turn adoption re-dispatches exactly once on
   *   restart. Supported on OpenClaw `>= 2026.8.2` (the public
   *   `runtime.state.openChannelIngressQueue` API is the only source of
   *   durable-before-ack ingestion; older installs keep the in-memory
   *   fallback).
   * - `"after_dispatch"` (legacy / explicit): the plugin's HTTP 200 is
   *   written only after the full agent dispatch resolves — Cliq's 40 s
   *   `invokeUrl` timeout can force a redelivery on slow turns.
   * - `"immediate"` (deprecated alias of `after_receive_record`): kept
   *   readable for legacy configs. Doctor emits a one-shot migration
   *   warning the first time it sees it; the route no longer bypasses
   *   the durable append.
   */
  ackPolicy?: CliqAckPolicy;
  /**
   * Explicit, opt-in acceptance of the blocking `ackPolicy: "after_dispatch"`
   * mode (issue #344). Without this flag set to `true`,
   * `openclaw cliq doctor` FAILS a config that uses `after_dispatch` (and any
   * config that uses the deprecated `immediate` alias, which this flag never
   * rescues), because Zoho's ~40 s Deluge `invokeUrl` timeout aborts the
   * webhook call on slow turns and redelivers the event while the original
   * turn is still running. With `allowBlockingAck: true` the same finding is
   * downgraded to a warning: the operator has stated that blocking acks are
   * deliberate. `openclaw doctor --fix` never removes this flag.
   */
  allowBlockingAck?: boolean;
  /**
   * Streaming preview configuration, Core-compatible (issue #207).
   * - `mode` is the OpenClaw preview-streaming mode: `"off"`, `"partial"`,
   *   `"block"`, or `"progress"`. An explicit `mode` wins over a legacy
   *   `preview` value. When both are unset, the effective mode is
   *   `"partial"` (today's answer-preview behavior — never a silent
   *   upgrade to progress mode).
   * - `preview` is the legacy Cliq-only boolean form: `"off"` resolves to
   *   `mode: "off"`; `"on"` (or unset) resolves to `mode: "partial"`.
   * - `progress` carries the Core progress-draft settings consumed by the
   *   SDK's compositor (`toolProgress`, `commentary`, `narration`,
   *   `commandText`, `label`, `labels`, `maxLines`, `maxLineChars`).
   * - `minEditIntervalMs` (optional) is the minimum wall-clock distance
   *   between two in-place preview edits of the same draft. Intermediate
   *   blocks inside the window are coalesced. Defaults to 1000 ms.
   * - `finalDelivery` (optional) selects how a visible final answer replaces
   *   an active progress or placeholder draft: `"edit"` (default, edit in
   *   place) or `"new"` (send final as a new message first so Cliq notifies
   *   and scrolls, then retire the draft).
   */
  streaming?: {
    mode?: "off" | "partial" | "block" | "progress";
    preview?: "on" | "off";
    progress?: CliqStreamingProgressConfig;
    minEditIntervalMs?: number;
    finalDelivery?: CliqStreamingFinalDelivery;
  };
  /**
   * Optional user-context OAuth **refresh token** obtained once via the
   * self-client `authorization_code` flow (see README §3). When set, the
   * client mints access tokens via `grant_type=refresh_token` for the
   * outbound paths that require a *user-consented* token — channel posts
   * (`ZohoCliq.Channels.UPDATE`) and message edits
   * (`ZohoCliq.Messages.UPDATE`) — because the `client_credentials` grant
   * cannot obtain a usable token for those scopes (Zoho issues a token
   * that reports the scope but rejects it on use with
   * `oauthtoken_scope_invalid`). Bot DMs (`ZohoCliq.Webhooks.CREATE`)
   * keep using `client_credentials`. When unset, behavior is unchanged
   * (client_credentials for everything; channel posts / edits will fail
    * at the API with a scope error — i.e. DM-only setups keep working).
    *
    * May be a plaintext string or a structured SecretRef (resolved at runtime
    * by `resolveCliqConfig` via `resolveCliqSecretString`).
    */
    refreshToken?: SecretInput;
  /**
   * Reaction guidance for the agent's system prompt. Cliq supports outbound
   * reactions (the `react` message-action), so the default is `"minimal"`
   * (react sparingly for acknowledgements / sentiment). Set to `"extensive"`
   * to encourage liberal reactions, or `"off"` to suppress the reactions
   * prompt section entirely.
   */
  reactions?: CliqReactionGuidanceConfig;
  /**
   * Emoji (unicode or Zomoji shortcode) added as an acknowledgement reaction
   * to the user's inbound message at turn start when a native Cliq message id
   * and a usable refresh token (`ZohoCliq.messageactions.CREATE`) are
   * available (issue #390). Defaults to {@link DEFAULT_CLIQ_ACK_REACTION}
   * (`"👀"`). Set to `""` to disable.
   */
  ackReaction?: string;
  /**
   * Cliq-only override of the global `messages.ackReactionScope` for the ack
   * reaction. Unset inherits the global scope.
   */
  ackReactionScope?: CliqAckReactionScope;
  /**
   * Emoji (unicode or Zomoji shortcode) added as an add-only acknowledgement
   * reaction instead of {@link ackReaction} when a DM or channel message
   * arrives while another turn is already active on the same conversation
   * lane (issues #407, #411).
   * Defaults to {@link DEFAULT_CLIQ_ACK_REACTION_ACTIVE_TURN} (`"⏳"`). Set to
   * `""` to disable only the overlapping-turn reaction while leaving fresh-turn
   * acks unchanged.
   */
  ackReactionActiveTurn?: string;
  /**
   * Opt-in bounded diagnostic capture of redacted inbound webhook payloads
   * (`channels.cliq.debugCapturePayloads`, issue #392). Disabled by default;
   * requires both `enabled: true` and `maxEvents` (1..20) and auto-disables
   * after `maxEvents` files are written under `<stateDir>/cliq/debug-captures/`
   * with mode 600.
   */
  debugCapturePayloads?: {
    enabled?: boolean;
    maxEvents?: number;
  };
  /**
    * Instant acknowledgement / "thinking" placeholder. When `mode === "placeholder"`
    * (or `"card"`) and a `refreshToken` is configured, the inbound path posts
    * a lightweight placeholder immediately, then the first `deliver` edits
    * that same message into the reply (or the first streaming preview block)
    * — exactly one progress surface, no duplicate. Defaults to an animated
    * placeholder (`mode: "placeholder"`, `animate: "dots"`); operators can set
    * either field to `"off"`. See issues #47, #89, and #175.
    */
  thinking?: CliqThinkingConfig;
  /**
   * Welcome-message-on-subscribe config. When the Deluge Welcome Handler
   * forwards a subscribe event and `welcome.enabled === true`, the bot posts
   * a greeting DM to the subscriber (honoring `dmPolicy` / `allowFrom`). See
   * {@link CliqWelcomeConfig} for the field shape.
   */
  welcome?: CliqWelcomeConfig;
  /**
   * Pairing-approval config (under `channels.cliq.pairing`). When
   * `notifyOwnerTarget` is set AND `dmPolicy === "pairing"`, the pairing
   * flow additionally posts an approval prompt card (Approve / Deny
   * `invoke.bot` buttons) to that target — typically a DM with the bot
   * owner — so the owner can admit an unknown sender by tapping Approve
   * instead of running `openclaw pairing approve cliq <code>` on the CLI.
   * The CLI step keeps working alongside the card. See
   * {@link CliqPairingConfig} for the field shape.
   */
  pairing?: CliqPairingConfig;
  /**
   * Override the hard-coded EU REST API base (`https://cliq.zoho.eu`).
   * Intended for self-hosted / alternate Zoho data centers and for
   * hermetic testing (pointing at a local mock). When unset the EU
   * endpoint is used.
   */
  apiBase?: string;
  /**
   * Override the hard-coded EU OAuth base (`https://accounts.zoho.eu`).
   * Same use case as `apiBase`. When unset the EU endpoint is used.
   */
  oauthBase?: string;
  /**
   * REST API generation for the outbound endpoint families that have a v3
   * equivalent. Accepts EITHER a string global override OR a per-family
   * object:
   * - `"v2"` (string) forces ALL migratable families to the verified-live v2
   *   paths (channel posts require `refreshToken` + `ZohoCliq.Channels.UPDATE`;
   *   DMs use `ZohoCliq.Webhooks.CREATE` via `client_credentials`; deletes
   *   use `ZohoCliq.Messages.UPDATE` via the refresh-token grant; channel
   *   cards use `Channels.UPDATE` with bot sender identity).
   * - `"v3"` (string) forces ALL migratable families to v3.
   * - `{ dmPost?, channelPost?, channelCard?, delete? }` overrides per-family;
   *   any family left unset falls back to the built-in default (`dmPost: "v3"`,
   *   `channelPost: "v3"`, the rest `"v2"` — see {@link CLIQ_API_FAMILY_DEFAULTS}).
   *
   * The default (unset) makes **bot DM posts and channel text posts use v3**:
   * - `dmPost` → `POST /api/v3/bots/{botId}/messages` with `userids` +
   *   `sync_message: true` (scope `ZohoCliq.Webhooks.CREATE` via
   *   `client_credentials` — **no refresh token needed**). Returns
   *   `message_id` + `chat_id` under `message_details.<userId>` (URL-encoded —
   *   `parseCliqMessageRef` decodes once and the v2 edit URL builder encodes
   *   exactly once), unlocking `thinking` placeholders + DM live-edit-in-place.
   *   To restore v2 DMs on an org that rejects the v3 bot endpoint, set
   *   `apiVersion: { dmPost: "v2" }` (or the string `"v2"`).
   * - `channelPost` → `POST /api/v3/channelsbyname/{name}/messages?bot_unique_name={bot}`
   *   with `{ text, sync_message: true }` (scope `ZohoCliq.Webhooks.CREATE`;
   *   `client_credentials` is NOT yet proven live — issue #379). With
   *   `sync_message: true`, Zoho returns HTTP 200 `{ message_id }` (decoded
   *   once by `parseCliqMessageRef`), unlocking channel placeholders + live
   *   in-place progress drafts when a `refreshToken` with
   *   `ZohoCliq.Messages.UPDATE` is configured. To restore v2 channel posts,
   *   set `apiVersion: { channelPost: "v2" }` (or the string `"v2"`).
   *
   * The other families stay `"v2"` by default: v3 channel card
   * (`POST /api/v3/channels/{name}/message`, `Channels.CREATE`) posts as the
   * authenticated user (not the bot); v3 delete
   * (`DELETE /api/v3/chats/{chatId}/messagess?message_ids=`, `Messages.DELETE`)
   * offers no functional win. Flip each per-family only after verifying live.
   *
   * Locked families (message edit, reactions, media posts, directory
   * listing, file download, channel-chat-id resolution, message list) stay
   * v2 regardless — v3 has no endpoint for them (confirmed against the v3
   * REST docs); a v3-posted DM is edited via the v2 edit endpoint (that
   * hybrid is intended). Migrating is incremental and per-family so the
   * core never regresses in one change.
   */
  apiVersion?: CliqApiVersionConfig;
}

/** Per-account reaction-guidance config (under `channels.cliq.reactions`). */
export type CliqReactionGuidanceConfig = {
  agentGuidance?: "minimal" | "extensive" | "off";
};

/** Instant-acknowledgement / "thinking" placeholder config (under `channels.cliq.thinking`). */
export type CliqThinkingConfig = {
  /**
   * - `"off"` (default): no instant acknowledgement.
   * - `"placeholder"`: post a lightweight text placeholder (e.g. `💭 …`)
   *   immediately, then edit it in place into the final reply.
   * - `"card"`: post a v3 Message Card status indicator (a `modern-inline`
   *   card) instead of plain text, and transition its title through explicit
   *   phases as the turn progresses: the card is first posted with the
   *   "thinking" phase title (`thinkingText`, default `💭 thinking…`), then
   *   edited in place to the "generating" phase title (`text`, default
   *   `Generating…`) right before the agent turn dispatches, and finally
   *   edited into the reply text in place when the reply arrives (the
   *   existing edit-into-reply path). On `apiVersion: "v3"` this is a real
   *   card (DM via `POST /api/v3/bots/{botId}/messages` with scope
   *   `Webhooks.CREATE`, channel via `POST /api/v3/channels/{name}/message`
   *   with scope `Channels.CREATE`); on v2 it degrades to the plain-text
   *   placeholder (v2 has no buttonless card). The card becomes the
   *   `initialDraft` the live-edit flow replaces: when the reply arrives the
   *   card is edited into the reply text in place (when the edit API accepts
   *   a card→text swap) or deleted + the reply sent fresh (the existing
   *   edit-failure fallback). No new OAuth scope (reuses the card-path +
   *   `Messages.UPDATE` scopes).
   */
  mode?: "off" | "placeholder" | "card";
  text?: string;
  /**
   * Placeholder policy for UNMENTIONED always-on group turns (issue #311).
   * - `"silent"` (default): today's #283 behavior — unmentioned turns post
   *   no thinking placeholder / progress draft, so ambient chatter and bot
   *   noise stay completely quiet.
   * - `"allowlist"`: re-admit the placeholder only when the sender is a
   *   trusted human — on `allowFrom` (incl. `*`) or pairing-approved — so
   *   team members writing naturally (no @mention) still get the
   *   "is working" cue. Bot senders (`botId` / `botName` / `ownSenderIds` /
   *   `selfSenderIds`) never get a placeholder in any mode, and a Core
   *   `NO_REPLY` silent completion still deletes the placeholder.
   * Per-channel override: `groups.<ch>.thinkingUnmentioned`.
   */
  unmentioned?: "silent" | "allowlist";
  /**
   * The initial "thinking" phase title for a `thinking.mode === "card"`
   * status card (posted the moment a message is admitted), before it is
   * edited into the "generating" phase title (`text`) right before the
   * agent turn dispatches. Defaults to `💭 thinking…`. Card-mode only;
   * ignored for `"placeholder"` / `"off"`.
   */
  thinkingText?: string;
  /**
   * Text the placeholder is edited into when the agent turn ends with no
   * reply produced (the turn threw, or the dispatcher flushed no blocks).
   * When unset, the untouched placeholder is DELETED instead so no stray
   * `💭 …` lingers. Editing needs the same `refreshToken` as the placeholder
   * itself; when the edit fails the placeholder is deleted as a fallback.
   */
  failureText?: string;
  /**
   * Confirmation gate for sensitive inbound actions (Phase 3 — the remaining
   * piece of the interactive status card item). When set AND `mode === "card"`,
   * a sensitive inbound message is NOT dispatched to the agent immediately;
   * instead a `prompt`-theme Message Card with Confirm / Cancel buttons is
   * posted. Confirm re-posts the original message (prefixed with a sentinel)
   * so the next webhook call dispatches the agent with the gate skipped;
   * Cancel posts a sentinel that short-circuits the turn with
   * `cancelledText`. The button clicks arrive as ordinary inbound messages
   * via the bot's Message handler (`invoke.bot`) — no Cliq Context handler
   * is required. Card-mode only; ignored for `"placeholder"` / `"off"`. The
    * gate also inherits the thinking-card precondition (a `refreshToken`)
    * which the inbound path enforces separately.
   *  - `"off"` (default): no gating.
   *  - `"sensitive"`: gate only when the cleaned text matches a
   *    `confirmKeywords` entry (case-insensitive word-boundary match; defaults
   *    to a conservative destructive-verb list).
   *  - `"always"`: gate every turn (apart from abort intents + button-click
   *    re-dispatches).
   */
  confirm?: "off" | "sensitive" | "always";
  /**
   * Keyword list used when `confirm === "sensitive"` (ignored otherwise).
   * Each entry is matched against the cleaned inbound text as a case-
   * insensitive word boundary (single word) or substring (multi-word).
   * Defaults to a built-in conservative destructive-verb list when unset /
   * empty. An empty array disables `"sensitive"` matching (nothing is gated).
   */
  confirmKeywords?: string[];
  /** Title for the confirm prompt card (default `⚠️ Confirm action?`). */
  confirmText?: string;
  /** Label for the Confirm button (default `Confirm`, ≤30 chars). */
  confirmLabel?: string;
  /** Label for the Cancel button (default `Cancel`). */
  cancelLabel?: string;
  /** Reply posted when the user cancels a gated action (default `🚫 Cancelled.`). */
  cancelledText?: string;
  /**
   * Optional lightweight animation for the "thinking" placeholder (issue #86).
   * While the agent turn runs, the placeholder is edited on an interval through
   * a set of text frames (cycling), then handed to the first real preview or
   * final-reply edit. Native v3 typing is a separate capability
   * (issue #178); this simulates a visible in-chat substitute via periodic
   * edits. The interval is hard-floored (≥ 800 ms) and the total
   * animation duration is capped (default 60 s) so a long turn does not hammer
   * the edit endpoint. A failed frame edit stops the animation but never
   * breaks the turn (the reply is still delivered). With streaming enabled,
   * the animator runs only through the silent phase; it is stopped and any
   * in-flight frame PUT is drained before the first real draft update so it
   * cannot overwrite preview text (issues #184, #211).
   *  - `"off"`: no animation (static placeholder).
   *  - `"dots"` (default): cycle `💭 .` → `💭 ..` → `💭 …` (loop).
   *  - `"spinner"`: cycle braille-spinner frames prefixed with a fixed label
   *    (e.g. `⠋ thinking…`).
   *  - `"custom"`: cycle `animateFrames` (ignored when empty / unset → static).
   */
  animate?: CliqThinkingAnimateMode;
  /** Custom frame list for `animate: "custom"` (ignored otherwise). */
  animateFrames?: string[];
  /** Interval between frames in ms (default 1200, hard-floored to 800). */
  animateIntervalMs?: number;
};

/** Default placeholder text posted when `thinking.mode === "placeholder"`. */
/** Default instant-acknowledgement reaction emoji (issue #390). */
export const DEFAULT_CLIQ_ACK_REACTION = "👀";

/** Scope values accepted by `channels.cliq.ackReactionScope`. */
export type CliqAckReactionScope =
  | "all"
  | "direct"
  | "group-all"
  | "group-mentions"
  | "off"
  | "none";

const CLIQ_ACK_REACTION_SCOPES: readonly string[] = [
  "all",
  "direct",
  "group-all",
  "group-mentions",
  "off",
  "none",
];

/** Unknown values fall back to inheriting the global scope. */
export function normalizeCliqAckReactionScope(
  raw: unknown,
): CliqAckReactionScope | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  return CLIQ_ACK_REACTION_SCOPES.includes(v) ? (v as CliqAckReactionScope) : undefined;
}
/** Default ack-reaction emoji for a DM arriving during an active turn (issue #407). */
export const DEFAULT_CLIQ_ACK_REACTION_ACTIVE_TURN = "⏳";
export const DEFAULT_CLIQ_THINKING_TEXT = "💭 …";

/** Default title for a `thinking.mode === "card"` status card ("generating" phase). */
export const DEFAULT_CLIQ_THINKING_CARD_TEXT = "Generating…";

/** Default initial "thinking" phase title for a `thinking.mode === "card"` status card. */
export const DEFAULT_CLIQ_THINKING_CARD_THINKING_TEXT = "💭 thinking…";

/** Default title for the confirm prompt card (`thinking.confirm` gated flow). */
export const DEFAULT_CLIQ_CONFIRM_TEXT = "⚠️ Confirm action?";
/** Default Confirm button label for the confirm prompt card. */
export const DEFAULT_CLIQ_CONFIRM_LABEL = "Confirm";
/** Default Cancel button label for the confirm prompt card. */
export const DEFAULT_CLIQ_CANCEL_LABEL = "Cancel";
/** Default reply posted when the user cancels a gated action. */
export const DEFAULT_CLIQ_CANCELLED_TEXT = "🚫 Cancelled.";

/** Animation mode for the "thinking" placeholder (issue #86). */
export type CliqThinkingAnimateMode = "off" | "dots" | "spinner" | "custom";

/** Default interval between animation frames (ms). */
export const DEFAULT_CLIQ_THINKING_ANIMATE_INTERVAL_MS = 1200;
/** Hard floor for the animation interval (ms) — protects the Cliq edit rate limit. */
export const MIN_CLIQ_THINKING_ANIMATE_INTERVAL_MS = 800;
/** Hard cap on total animation duration (ms) — a longer turn holds the last frame. */
export const MAX_CLIQ_THINKING_ANIMATE_DURATION_MS = 60_000;

/**
 * Resolve raw streaming subconfig into the normalized Core-compatible shape.
 *
 * Precedence rules (issue #207):
 *  1. An explicit `mode` (`"off"` | `"partial"` | `"block"` | `"progress"`) wins,
 *     resolved via Core's `resolveChannelPreviewStreamMode`.
 *  2. If `mode` is unset and the legacy `preview` is present:
 *     - `preview: "off"` resolves to `mode: "off"`.
 *     - `preview: "on"` resolves to `mode: "partial"`.
 *  3. When neither is set, `DEFAULT_CLIQ_STREAMING_MODE` (`"partial"`) applies.
 *  4. `progress` is parsed via Core's `resolveChannelProgressDraftConfig`.
 *  5. `minEditIntervalMs` defaults to 1000 ms.
 *  6. `finalDelivery` defaults to `"edit"`.
 */
export function resolveCliqStreamingConfig(raw: unknown): {
  mode: CliqStreamingMode;
  progress: CliqStreamingProgressConfig;
  minEditIntervalMs: number;
  finalDelivery: CliqStreamingFinalDelivery;
} {
  const section = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  const legacyPreview = typeof section?.preview === "string" ? section.preview.trim().toLowerCase() : undefined;
  const legacyDefaultMode: CliqStreamingMode =
    legacyPreview === "off" ? "off" : DEFAULT_CLIQ_STREAMING_MODE;

  // Let Core's parser inspect `{ streaming: { mode: ... } }`.
  const syntheticEntry = { streaming: section ?? {} };
  const mode = resolveChannelPreviewStreamMode(syntheticEntry, legacyDefaultMode) as CliqStreamingMode;

  const progress = resolveChannelProgressDraftConfig(syntheticEntry) as CliqStreamingProgressConfig;

  const minEditRaw = section?.minEditIntervalMs;
  const minEditIntervalMs =
    typeof minEditRaw === "number" && Number.isFinite(minEditRaw) && minEditRaw >= 0
      ? Math.floor(minEditRaw)
      : DEFAULT_CLIQ_STREAMING_MIN_EDIT_INTERVAL_MS;

  const finalDeliveryRaw =
    typeof section?.finalDelivery === "string"
      ? section.finalDelivery.trim().toLowerCase()
      : undefined;
  const finalDelivery: CliqStreamingFinalDelivery =
    finalDeliveryRaw === "new" ? "new" : DEFAULT_CLIQ_STREAMING_FINAL_DELIVERY;

  return { mode, progress, minEditIntervalMs, finalDelivery };
}

/**
 * Welcome-message-on-subscribe config (under `channels.cliq.welcome`). The
 * Cliq bot **Welcome Handler** fires when a user subscribes (or re-subscribes)
 * to the bot; when the Deluge handler forwards that event to our webhook and
 * `welcome.enabled === true`, the bot posts a configurable greeting DM to the
 * subscriber. `text` is used for first-time subscribers, `textRejoin` for
 * users who unsubscribed and came back. Both support `{{firstName}}` /
 * `{{lastName}}` / `{{name}}` / `{{id}}` / `{{email}}` placeholders resolved
 * from the forwarded `user` object. The DM admission policy (`dmPolicy` /
 * `allowFrom`) is honored — a denied sender is never greeted.
 */
export type CliqWelcomeConfig = {
  enabled?: boolean;
  text?: string;
  textRejoin?: string;
};

/** Default greeting for a first-time subscriber. */
export const DEFAULT_CLIQ_WELCOME_TEXT =
  "👋 Hi {{firstName}}! Thanks for subscribing. Send me a message to get started.";
/** Default greeting for a returning (re-subscribing) user. */
export const DEFAULT_CLIQ_WELCOME_REJOIN_TEXT =
  "👋 Welcome back, {{firstName}}!";

/**
 * Pairing-approval config (under `channels.cliq.pairing`). When
 * `notifyOwnerTarget` is set, the pairing flow posts an approval prompt
 * card there so the bot owner can admit an unknown sender by tapping
 * Approve instead of running `openclaw pairing approve cliq <code>`.
 */
export type CliqPairingConfig = {
  /**
   * Cliq route target to post the approval card to. Accepts
   * `cliq:user:<id>` / `user:<id>` / `cliq:channel:<uniqueName>` /
   * `channel:<uniqueName>` (a bare string is treated as a DM user id).
   * When unset, the pairing flow only replies to the sender with the
   * code + CLI instructions (the original behavior).
   */
  notifyOwnerTarget?: string;
  /** Approve button label (default "Approve"). */
  approveLabel?: string;
  /** Deny button label (default "Deny"). */
  denyLabel?: string;
  /** Approval card title (default "🔐 Pairing request"). */
  approvalTitle?: string;
  /** Reply posted to the owner after approving (default "✅ Approved."). */
  approvedOwnerText?: string;
  /** Reply posted to the owner after denying (default "🚫 Denied."). */
  deniedOwnerText?: string;
};

/** Default title for the pairing approval prompt card. */
export const DEFAULT_CLIQ_PAIRING_APPROVAL_TITLE = "🔐 Pairing request";
/** Default Approve button label for the pairing approval card. */
export const DEFAULT_CLIQ_PAIRING_APPROVE_LABEL = "Approve";
/** Default Deny button label for the pairing approval card. */
export const DEFAULT_CLIQ_PAIRING_DENY_LABEL = "Deny";
/** Default reply posted to the owner after a pairing request is approved. */
export const DEFAULT_CLIQ_PAIRING_APPROVED_OWNER_TEXT = "✅ Approved.";
/** Default reply posted to the owner after a pairing request is denied. */
export const DEFAULT_CLIQ_PAIRING_DENIED_OWNER_TEXT = "🚫 Denied.";

export interface ResolvedCliqAccount {
  accountId: string | null;
  /**
   * Resolved channel-level enablement (`channels.cliq.enabled`, or the
   * per-account override). `true` unless explicitly set to `false`, so
   * configs written before the key existed are unaffected.
   */
  enabled?: boolean;
  clientId: string;
  clientSecret: string;
  botId: string;
  botName?: string;
  /** Additional identities belonging specifically to this bot. */
  ownSenderIds?: string[];
  webhookSecret?: string;
  allowFrom: string[];
  dmPolicy: string | undefined;
  groupPolicy?: string;
  groups?: Record<string, unknown>;
  trustedOrganization?: CliqTrustedOrganizationConfig;
  /**
   * Resolved #316 / #406 policy for native commands on unmentioned always-on
   * group turns. When unset in config, defaults to `"allowlist"` if
   * `allowFrom` lists explicit non-wildcard user ids (not `"*"`), and to
   * `"off"` otherwise.
   */
  commands?: { unmentioned: "off" | "allowlist" };
  selfSenderIds: string[];
  ackPolicy: CliqAckPolicy;
  /** True when the literal deprecated "immediate" value was configured (Doctor hint, #261). */
  ackPolicyLegacyImmediate?: boolean;
  /**
   * Resolved `channels.cliq.allowBlockingAck` (issue #344). `true` keeps an
   * explicit `after_dispatch` config at warn-level in doctor instead of
   * failing it. Absent means `false`.
   */
  allowBlockingAck?: boolean;
  /**
   * Whether progressive (block-streaming) reply delivery is active for this
   * account. True for every effective mode except `"off"`.
   */
  blockStreaming: boolean;
  /**
   * Resolved Core-compatible streaming config (issue #207). `mode` is the
   * effective preview-streaming mode after applying explicit-`mode`-wins
   * precedence over the legacy `preview` key and the Cliq default
   * ({@link DEFAULT_CLIQ_STREAMING_MODE}). `progress` carries the Core
   * progress-draft settings verbatim for the SDK compositor.
   */
  streaming: {
    mode: CliqStreamingMode;
    progress: CliqStreamingProgressConfig;
    finalDelivery?: CliqStreamingFinalDelivery;
  };
  /**
   * Minimum wall-clock distance between two in-place preview edits of the
   * same draft when `blockStreaming` is on. Intermediate blocks inside the
   * window are coalesced. See {@link CliqChannelConfig.streaming}.
   */
  streamingMinEditIntervalMs?: number;
  /**
   * Optional user-context refresh token (see `CliqChannelConfig.refreshToken`).
   * When set, channel posts + message edits mint access tokens via the
   * refresh-token grant; otherwise those paths fall back to
   * `client_credentials` (which only works for bot DMs).
   */
  refreshToken?: string;
  /** Effective opt-in catch-up configuration. Absent test/legacy shapes mean disabled. */
  inboundCatchup?: { enabled: boolean; limit: number };
  /** Effective opt-in reply-context recovery (issue #230). Disabled unless configured. */
  replyContextRecovery?: { enabled: boolean };
  media?: { maxInboundBytes: number };
  /** Effective native typing policy; defaults to `"dm"` (issue #222). */
  heartbeatTyping?: CliqHeartbeatTypingMode;
  /** Resolved REST API base (EU default unless overridden in config). */
  apiBase?: string;
  /** Resolved OAuth base (EU default unless overridden in config). */
  oauthBase?: string;
  /**
   * Resolved REST API config for the endpoint families that have a v3
   * equivalent (channel text posts + bot DM posts + message delete + DM
   * cards). Raw config (string global override, per-family object, or
   * `undefined` for the built-in defaults — `dmPost: "v3"`, the rest
   * `"v2"`). The `CliqClient` resolves each send site against its family
   * via `resolveCliqApiVersion(config, family)`. Per-account overrides
   * apply via the shallow-merge resolution (so one account can pilot a
   * different family mix while others use the defaults). See
   * {@link CliqChannelConfig.apiVersion}.
   */
  apiVersion?: CliqApiVersionConfig;
  /**
   * Resolved ack-reaction emoji (`channels.cliq.ackReaction`). Defaults to
   * {@link DEFAULT_CLIQ_ACK_REACTION}; `""` disables ack reactions.
   */
  ackReaction?: string;
  /**
   * Resolved Cliq-only scope override (`channels.cliq.ackReactionScope`), or
   * `undefined` to inherit the global `messages.ackReactionScope`.
   */
  ackReactionScope?: CliqAckReactionScope;
  /**
   * Resolved ack-reaction emoji for overlapping DMs and channel messages
   * arriving during an active turn (`channels.cliq.ackReactionActiveTurn`,
   * issues #407, #411). Defaults to
   * {@link DEFAULT_CLIQ_ACK_REACTION_ACTIVE_TURN}; `""` disables only the
   * overlapping-turn reaction.
   */
  ackReactionActiveTurn?: string;
  /**
   * Normalized opt-in diagnostic capture config (`channels.cliq.debugCapturePayloads`),
   * or `undefined` when disabled or invalid (fail-closed, issue #392).
   */
  debugCapturePayloads?: CliqDebugCapturePayloadsConfig;
  /**
   * Resolved instant-acknowledgement config. `mode` defaults to `"placeholder"`; `text`
   * defaults to {@link DEFAULT_CLIQ_THINKING_TEXT} when `mode === "placeholder"`
   * and to {@link DEFAULT_CLIQ_THINKING_CARD_TEXT} when `mode === "card"`.
     * The inbound path only acts when `mode` is `"placeholder"` OR `"card"` AND a
     * `refreshToken` is configured. When streaming preview is also on, the
     * placeholder is the same message the live-edit path then edits into the
     * growing reply (issue #175) — one progress surface, never two. The
     * thinking animator owns only the silent phase and is drained before the
     * first real draft edit (issues #184, #211).
    */
  thinking: {
    mode: "off" | "placeholder" | "card";
    /** Resolved #311 policy for unmentioned always-on group turns. */
    unmentioned?: "silent" | "allowlist";
    text: string;
    thinkingText?: string;
    failureText?: string;
    confirm?: "off" | "sensitive" | "always";
    confirmKeywords?: string[];
    confirmText?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    cancelledText?: string;
    animate?: CliqThinkingAnimateMode;
    animateFrames?: string[];
    animateIntervalMs?: number;
  };
  /**
   * Resolved welcome-on-subscribe config. `enabled` defaults to `false`
   * (opt-in — no setup gets a surprise greeting DM). `text` / `textRejoin`
   * default to {@link DEFAULT_CLIQ_WELCOME_TEXT} /
   * {@link DEFAULT_CLIQ_WELCOME_REJOIN_TEXT} when `enabled === true`.
   */
  welcome: { enabled: boolean; text: string; textRejoin: string };
  /**
   * Resolved pairing-approval config. `notifyOwnerTarget` is the parsed
   * route target (`{ to, isDm }`) or `null` when unset / unparseable (the
   * pairing flow then only replies to the sender with the CLI instruction).
   */
  pairing: {
    notifyOwnerTarget: NormalizedCliqTarget | null;
    approveLabel: string;
    denyLabel: string;
    approvalTitle: string;
    approvedOwnerText: string;
    deniedOwnerText: string;
  };
}

/**
 * Whether `allowFrom` lists explicit non-wildcard sender ids (at least one
 * non-empty entry and no `"*"` wildcard). Used to decide the #406 default for
 * `commands.unmentioned`.
 */
export function hasExplicitCliqAllowFrom(
  allowFrom: ReadonlyArray<string | number> | undefined,
): boolean {
  if (!Array.isArray(allowFrom) || allowFrom.length === 0) return false;
  const entries = allowFrom
    .map((entry) => String(entry).trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return false;
  return !entries.some((entry) => entry === "*");
}

/**
 * Resolve the account-level `commands.unmentioned` policy (issues #316, #406).
 * Explicit `"allowlist"` or `"off"` wins; when unset, defaults to `"allowlist"`
 * if `allowFrom` lists explicit non-wildcard ids (not `"*"`), and `"off"`
 * otherwise.
 */
export function resolveCliqCommandsUnmentionedDefault(params: {
  commands?: { unmentioned?: unknown };
  allowFrom?: ReadonlyArray<string | number>;
}): "off" | "allowlist" {
  const raw = params.commands?.unmentioned;
  if (raw === "allowlist" || raw === "off") return raw;
  return hasExplicitCliqAllowFrom(params.allowFrom) ? "allowlist" : "off";
}

export function resolveCliqConfig(
  cfg: OpenClawConfig,
  accountId?: string | null,
): ResolvedCliqAccount {
  const effective = readEffectiveCliqSection(cfg, accountId);
  const section = effective.section;
  const clientId = section?.clientId;
  const secretPathPrefix = effective.isPerAccount
    ? `channels.cliq.accounts.${effective.accountId}`
    : "channels.cliq";
  const clientSecret = resolveCliqSecretString({
    cfg,
    value: section?.clientSecret,
    path: `${secretPathPrefix}.clientSecret`,
  });
  const botId = section?.botId;
  if (!clientId) throw new Error("cliq: clientId is required");
  if (!clientSecret) throw new Error("cliq: clientSecret is required");
  if (!botId) throw new Error("cliq: botId is required");
  const ackPolicyNormalized = normalizeCliqAckPolicy(section?.ackPolicy);
  const ackPolicy = ackPolicyNormalized.policy;
  const ackPolicyLegacyImmediate = ackPolicyNormalized.legacyImmediate;
  const streamingResolved = resolveCliqStreamingConfig(section?.streaming);
  const blockStreaming = streamingResolved.mode !== "off";
  const streamingMinEditIntervalMs = streamingResolved.minEditIntervalMs;
  const webhookSecret = resolveCliqSecretString({
    cfg,
    value: section?.webhookSecret,
    path: `${secretPathPrefix}.webhookSecret`,
  });
  const refreshToken = resolveCliqSecretString({
    cfg,
    value: section?.refreshToken,
    path: `${secretPathPrefix}.refreshToken`,
  });
  return {
    accountId: effective.accountId,
    // Absent means enabled: every config written before this key existed
    // must keep working, and only an explicit `false` disables the channel.
    enabled: section?.enabled !== false,
    clientId,
    clientSecret,
    botId,
    botName: section?.botName,
    ownSenderIds: section?.ownSenderIds ?? [],
    webhookSecret: webhookSecret || undefined,
     allowFrom: section?.allowFrom ?? [],
     dmPolicy: section?.dmPolicy,
     groupPolicy: section?.groupPolicy,
     groups: section?.groups ?? {},
     trustedOrganization: section?.trustedOrganization?.acknowledged === true
       ? section.trustedOrganization
       : undefined,
     ackPolicy,
     ackPolicyLegacyImmediate,
     allowBlockingAck: section?.allowBlockingAck === true,
    commands: {
      unmentioned: resolveCliqCommandsUnmentionedDefault({
        commands: section?.commands,
        allowFrom: section?.allowFrom,
      }),
    },
    selfSenderIds: section?.selfSenderIds ?? [],
    blockStreaming,
    streaming: {
      mode: streamingResolved.mode,
      progress: streamingResolved.progress,
      finalDelivery: streamingResolved.finalDelivery,
    },
    streamingMinEditIntervalMs,
    refreshToken: refreshToken || undefined,
    inboundCatchup: normalizeCliqInboundCatchupConfig(section?.inboundCatchup),
    replyContextRecovery: {
      enabled: section?.replyContextRecovery?.enabled === true,
    },
    media: {
      maxInboundBytes: resolveCliqInboundMediaMaxBytes(section?.media?.maxInboundMb),
    },
    heartbeatTyping:
      section?.heartbeat?.typing === "off"
        ? "off"
        : section?.heartbeat?.typing === "all"
          ? "all"
          : "dm",
    apiBase: section?.apiBase || undefined,
    oauthBase: section?.oauthBase || undefined,
    apiVersion: normalizeCliqApiVersionConfig(section?.apiVersion),
    ackReaction:
      typeof section?.ackReaction === "string"
        ? section.ackReaction.trim()
        : DEFAULT_CLIQ_ACK_REACTION,
    ackReactionScope: normalizeCliqAckReactionScope(section?.ackReactionScope),
    ackReactionActiveTurn:
      typeof section?.ackReactionActiveTurn === "string"
        ? section.ackReactionActiveTurn.trim()
        : DEFAULT_CLIQ_ACK_REACTION_ACTIVE_TURN,
    debugCapturePayloads: normalizeCliqDebugCaptureConfig(section?.debugCapturePayloads),
    thinking: {
      mode: section?.thinking?.mode === "off"
        ? "off"
        : section?.thinking?.mode === "card"
          ? "card"
          : "placeholder",
      text: section?.thinking?.text
        ?? (section?.thinking?.mode === "card"
          ? DEFAULT_CLIQ_THINKING_CARD_TEXT
          : DEFAULT_CLIQ_THINKING_TEXT),
      thinkingText:
        section?.thinking?.mode === "card"
          ? (section?.thinking?.thinkingText || DEFAULT_CLIQ_THINKING_CARD_THINKING_TEXT)
          : undefined,
      unmentioned:
        section?.thinking?.unmentioned === "allowlist" ? "allowlist" : "silent",
      failureText: section?.thinking?.failureText || undefined,
      confirm:
        section?.thinking?.confirm === "sensitive"
          ? "sensitive"
          : section?.thinking?.confirm === "always"
            ? "always"
            : "off",
      confirmKeywords: section?.thinking?.confirmKeywords ?? [],
      confirmText:
        section?.thinking?.confirmText ?? DEFAULT_CLIQ_CONFIRM_TEXT,
      confirmLabel:
        section?.thinking?.confirmLabel ?? DEFAULT_CLIQ_CONFIRM_LABEL,
      cancelLabel:
        section?.thinking?.cancelLabel ?? DEFAULT_CLIQ_CANCEL_LABEL,
      cancelledText:
        section?.thinking?.cancelledText ?? DEFAULT_CLIQ_CANCELLED_TEXT,
      animate:
        section?.thinking?.animate === "off"
          ? "off"
          : section?.thinking?.animate === "spinner"
            ? "spinner"
            : section?.thinking?.animate === "custom"
              ? "custom"
              : "dots",
      animateFrames: Array.isArray(section?.thinking?.animateFrames)
        ? section!.thinking!.animateFrames!.filter(
            (f): f is string => typeof f === "string" && f.length > 0,
          )
        : [],
      animateIntervalMs:
        typeof section?.thinking?.animateIntervalMs === "number" &&
        Number.isFinite(section.thinking.animateIntervalMs)
          ? Math.max(
              MIN_CLIQ_THINKING_ANIMATE_INTERVAL_MS,
              Math.floor(section.thinking.animateIntervalMs),
            )
          : DEFAULT_CLIQ_THINKING_ANIMATE_INTERVAL_MS,
    },
    welcome: {
      enabled: section?.welcome?.enabled === true,
      text: section?.welcome?.text || DEFAULT_CLIQ_WELCOME_TEXT,
      textRejoin: section?.welcome?.textRejoin || DEFAULT_CLIQ_WELCOME_REJOIN_TEXT,
    },
    pairing: {
      notifyOwnerTarget: resolvePairingOwnerTarget(section?.pairing?.notifyOwnerTarget),
      approveLabel: section?.pairing?.approveLabel?.trim() || DEFAULT_CLIQ_PAIRING_APPROVE_LABEL,
      denyLabel: section?.pairing?.denyLabel?.trim() || DEFAULT_CLIQ_PAIRING_DENY_LABEL,
      approvalTitle: section?.pairing?.approvalTitle?.trim() || DEFAULT_CLIQ_PAIRING_APPROVAL_TITLE,
      approvedOwnerText: section?.pairing?.approvedOwnerText?.trim() || DEFAULT_CLIQ_PAIRING_APPROVED_OWNER_TEXT,
      deniedOwnerText: section?.pairing?.deniedOwnerText?.trim() || DEFAULT_CLIQ_PAIRING_DENIED_OWNER_TEXT,
    },
  };
}

/** The single-account convention id (no `accounts.*` nesting). */
export const CLIQ_DEFAULT_ACCOUNT_ID = "default";

export interface EffectiveCliqSection {
  section: CliqChannelConfig | undefined;
  accountId: string | null;
  /** Whether resolution came from a per-account override (`accounts.<id>`). */
  isPerAccount: boolean;
}

function readTopLevelCliqSection(
  cfg: OpenClawConfig,
): CliqChannelConfig | undefined {
  const channels = (cfg as unknown as {
    channels?: Record<string, CliqChannelConfig | undefined>;
  }).channels;
  return channels?.["cliq"];
}

/**
 * Read the effective Cliq section for an account: a per-account override
 * (`channels.cliq.accounts.<accountId>`) overlaid on the top-level
 * `channels.cliq` section. This is what makes multi-bot / multi-account configs
 * work — each account can carry its own credentials, botId, allowFrom, …,
 * while shared config (webhookSecret, dmPolicy) can live at the top level.
 *
 * Resolution rules:
 *  - `accountId` null/undefined/`"default"` → top-level section verbatim
 *    (the single-account convention; backward compatible).
 *  - Non-default `accountId` with an `accounts.<accountId>` entry → that
 *    entry's fields override the top-level ones (shallow merge; `allowFrom`,
 *    `ownSenderIds` and `selfSenderIds` are REPLACED when present in the override, matching
 *    the bundled-channel convention).
 *  - Non-default `accountId` with NO matching `accounts` entry → top-level
 *    section (preserves the prior behavior so a stray accountId never breaks
 *    resolution).
 *
 * The returned `accountId` is the resolved one (null for the unnamed
 * single-account case so `CliqClientRegistry` keys by `clientId:botId`).
 */
export function readEffectiveCliqSection(
  cfg: OpenClawConfig,
  accountId?: string | null,
): EffectiveCliqSection {
  const top = readTopLevelCliqSection(cfg);
  const acct =
    accountId && accountId !== CLIQ_DEFAULT_ACCOUNT_ID ? accountId : null;
  if (!top || !acct) {
    return { section: top, accountId: acct, isPerAccount: false };
  }
  const accounts = (top as unknown as {
    accounts?: Record<string, CliqChannelConfig | undefined>;
  }).accounts;
  const override = accounts?.[acct];
  if (!override) {
    return { section: top, accountId: acct, isPerAccount: false };
  }
  const merged: CliqChannelConfig = { ...top, ...override };
  return { section: merged, accountId: acct, isPerAccount: true };
}

export function chunkMessage(text: string, limit = MESSAGE_CHAR_LIMIT): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(cursor + limit, text.length);
    if (end < text.length) {
      const lastBreak = text.lastIndexOf("\n", end);
      if (lastBreak > cursor) end = lastBreak;
    }
    chunks.push(text.slice(cursor, end));
    cursor = end;
  }
  return chunks;
}

export interface SendMessageOptions {
  to: string;
  text: string;
  isDm?: boolean;
}

export interface CliqMediaAttachment {
  bytes: Uint8Array;
  fileName: string;
  mimeType?: string;
}

export interface LoadCliqMediaAttachmentOptions {
  mediaUrl: string;
  /** Maximum HTTP response body size in bytes (defaults to `DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES`). */
  maxBytes?: number;
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  mediaAccess?: { readFile?: (filePath: string) => Promise<Buffer> } | null;
  fetchImpl?: typeof fetch;
}

function inferFileNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const base = u.pathname.split("/").filter(Boolean).pop();
    if (base) return decodeURIComponent(base);
  } catch {
    // not a URL; fall through to path handling
  }
  const parts = url.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || "attachment";
}

function inferFileNameFromPath(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || "attachment";
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf",
  txt: "text/plain", json: "application/json", csv: "text/csv",
  zip: "application/zip", mp3: "audio/mpeg", mp4: "video/mp4",
  webm: "video/webm", mov: "video/quicktime", wav: "audio/wav",
  ogg: "audio/ogg", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function inferMimeFromExt(fileName: string): string | undefined {
  const ext = fileName.split(".").pop()?.toLowerCase();
  if (!ext) return undefined;
  return MIME_BY_EXT[ext];
}

export async function loadCliqMediaAttachment(
  opts: LoadCliqMediaAttachmentOptions,
): Promise<CliqMediaAttachment> {
  const maxBytes = assertCliqMaxBytes(
    opts.maxBytes ?? DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES,
  );
  const url = opts.mediaUrl;
  const isHttp = /^https?:\/\//i.test(url);
  if (isHttp) {
    // The media URL is chosen by the agent, so it is untrusted. The SDK guard
    // resolves DNS once and pins the connection to the validated address
    // (no rebinding), blocks loopback/private/link-local targets, and
    // re-validates every redirect hop.
    const guarded = await fetchWithSsrFGuard({
      url,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      maxRedirects: 3,
      timeoutMs: 30_000,
      auditContext: "cliq-outbound-media",
    });
    try {
      const res = guarded.response;
      if (!res.ok) {
        // Do not echo arbitrary remote response bodies into model-visible errors.
        void res.body?.cancel().catch(() => undefined);
        throw new Error(`cliq: media fetch failed (${res.status})`);
      }
      const buf = await readResponseBytesWithLimit(res, maxBytes, { direction: "outbound" });
      const ct = res.headers.get("content-type") ?? undefined;
      const fileName = inferFileNameFromUrl(url);
      const mimeType = ct && ct !== "application/octet-stream" ? ct : (inferMimeFromExt(fileName) ?? ct);
      return { bytes: buf, fileName, mimeType };
    } finally {
      await guarded.release();
    }
  }
  const readFile = opts.mediaReadFile ?? opts.mediaAccess?.readFile;
  if (!readFile) {
    throw new Error(`cliq: cannot read local media "${url}" — no mediaReadFile/mediaAccess.readFile provided`);
  }
  const buffer = await readFile(url);
  const bytes = new Uint8Array(buffer.byteLength);
  bytes.set(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
  const fileName = inferFileNameFromPath(url);
  const mimeType = inferMimeFromExt(fileName);
  return { bytes, fileName, mimeType };
}

export interface SendMediaMessageOptions {
  to: string;
  text?: string;
  isDm?: boolean;
  attachment: CliqMediaAttachment;
}

/**
 * Options for sending a Cliq bot message with interactive buttons (a Cliq
 * "card"). Buttons are posted alongside an optional text body to the same
 * bot-message (DM) / channelsbyname (channel) endpoints as `sendMessage`.
 * The same scope rules apply: DMs use `ZohoCliq.Webhooks.CREATE`
 * (`client_credentials`), channel posts use `ZohoCliq.Channels.UPDATE`
 * (refresh-token grant — see issue #27).
 */
export interface SendCardMessageOptions {
  to: string;
  text?: string;
  isDm?: boolean;
  /**
   * Action buttons for `modern-inline` / `prompt` cards (and the v2 path).
   * Optional for a `poll` theme card (a poll has no buttons — it uses
   * `pollOptions` instead); a poll send typically passes `buttons: []` or
   * omits this field.
   */
  buttons?: CliqButton[];
  /**
   * v3 Message Card theme to render when `apiVersion === "v3"`. Defaults to
   * `modern-inline`. `prompt` renders a focused quick-reply card (title +
   * 1–5 buttons, no sections); `poll` renders a voting card (title + 2–10
   * options, no buttons — Cliq counts votes natively, no callback to the
   * bot). The v2 path ignores this field (v2 always sends the raw `buttons`
   * array at the top level; a v2 poll degrades to a buttons-only card or
   * plain text).
   */
  theme?: "modern-inline" | "prompt" | "poll";
  /**
   * Voting options for a `poll` theme card (v3 opt-in only; ignored for the
   * other themes and on v2). Each entry is a plain-text string (≤100 chars);
   * the renderer clamps + drops empties and requires ≥2 survivors.
   */
  pollOptions?: string[];
  /**
   * v3 Message Card supporting-content slides (v3 opt-in only; ignored on
   * v2). Attaches validated + clamped `table` / `list` / `label` / `images` /
   * `text` blocks to the top-level `slides` array (compatible with all card
   * themes). Invalid slides are dropped silently (never fail the send). See
   * `V3CardSlideInput` in `src/v3-card.ts`.
   */
  slides?: V3CardSlideInput[];
  /**
   * Header thumbnail URL for a `modern-inline` v3 Message Card (a publicly
   * accessible HTTPS URL shown in the card header next to the title). v3
   * opt-in + `modern-inline` only — ignored on v2 and for `prompt` / `poll`
   * themes. Non-HTTPS / over-length URLs are dropped silently. See
   * `V3CardSectionInput`-family types in `src/v3-card.ts`.
   */
  thumbnail?: string;
  /**
   * In-card labeled field `sections` for a `modern-inline` v3 Message Card
   * body (NOT a top-level slide — `sections` nests inside `card`). v3 opt-in
   * + `modern-inline` only — ignored on v2 and for `prompt` / `poll` themes.
   * Each entry is a `V3CardSectionInput` (`{ title?, fields: [{ title, value }]
   * }`); invalid sections are dropped silently. See `src/v3-card.ts`.
   */
  sections?: V3CardSectionInput[];
}

export interface NormalizedCliqTarget {
  to: string;
  isDm: boolean;
}

export const CLIQ_DEFAULT_CHANNEL_PARTICIPATION = [
  "listen_message",
  "send_message",
  "auto_follow_thread",
] as const;

export interface CliqBotRecord {
  id?: string;
  unique_name?: string;
  name?: string;
  status?: string;
  scope?: string;
  team_ids?: string[];
  channel_participation?: string[];
  handlers?: Array<{ type?: string; [key: string]: unknown }>;
  execution_type?: string;
  subscriber_count?: number;
  [key: string]: unknown;
}

export interface CliqBotSubscriberRecord {
  user_id?: string;
  email_id?: string;
  name?: string;
  [key: string]: unknown;
}

export type CliqBotReadFailureKind =
  | "missing_scope"
  | "forbidden"
  | "not_found"
  | "url_invalid"
  | "transport"
  | "http";

export interface CliqBotReadFailure {
  kind: CliqBotReadFailureKind;
  detail: string;
  status?: number;
}

export interface CliqBotSubscriberPage {
  subscribers: CliqBotSubscriberRecord[];
  complete: boolean;
}

export function isCliqBotReadFailure(value: unknown): value is CliqBotReadFailure {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { kind?: unknown }).kind === "string" &&
      typeof (value as { detail?: unknown }).detail === "string",
  );
}

/** A raw Zoho Cliq user record as returned by `GET /api/v2/users`. */
export interface CliqUserRecord {
  id?: string;
  user_id?: string;
  email?: string;
  first_name?: string;
  last_name?: string;
  name?: string;
  display_name?: string;
  [key: string]: unknown;
}

/** A raw Zoho Cliq channel record as returned by `GET /api/v2/channels`. */
export interface CliqChannelRecord {
  id?: string;
  channel_id?: string;
  chat_id?: string;
  name?: string;
  unique_name?: string;
  display_name?: string;
  [key: string]: unknown;
}

/** A normalized directory entry derived from a raw Cliq user/channel record. */
export interface CliqDirectoryEntry {
  kind: "user" | "group";
  id: string;
  name?: string;
  handle?: string;
  raw?: unknown;
}

/**
 * Largest page the v2 directory endpoints document (`limit` — "Maximum is
 * 100" for `/api/v2/users` and `/api/v2/channels`). A larger value is
 * rejected, so the shared list calls never ask for more.
 */
const CLIQ_DIRECTORY_MAX_PAGE_SIZE = 100;

/**
 * Build the query string for a v2 directory list request (issue #146).
 *
 * `/api/v2/users` and `/api/v2/channels` accept only their documented params;
 * anything else (an offset-style `from`, an empty key) is answered with HTTP
 * 400 `extra_param_found`, which is why the read-only capability probes at
 * `?limit=1` succeed while a listing with extra params fails on the same
 * account and scopes. Only `limit` and the opaque `next_token` cursor are
 * ever sent, and the cursor is passed back verbatim (URL-encoded).
 */
function buildDirectoryQuery(limit: number, nextToken?: string): string {
  const query = new URLSearchParams({
    limit: String(Math.max(1, Math.min(limit, CLIQ_DIRECTORY_MAX_PAGE_SIZE))),
  });
  if (nextToken) query.set("next_token", nextToken);
  return query.toString();
}

/** Pull a string id from a Cliq user record (tolerates `id` / `user_id`). */
function readCliqUserId(rec: CliqUserRecord): string | undefined {
  return rec.id ?? rec.user_id ?? undefined;
}

/** Pull a display name from a Cliq user record (tolerates several fields). */
function readCliqUserName(rec: CliqUserRecord): string | undefined {
  const parts = [
    rec.first_name,
    rec.last_name,
  ].filter((p): p is string => Boolean(p && p.trim()));
  if (parts.length) return parts.join(" ").trim();
  return rec.display_name ?? rec.name ?? rec.email ?? undefined;
}

/**
 * Extract the record array from a v2 directory list envelope (issue #299).
 *
 * The `/api/v2/users` and `/api/v2/channels` endpoints have answered with two
 * different envelopes over time: the documented legacy form
 * `{ users: [...] }` / `{ channels: [...] }`, and a `{ url, has_more, data: [...] }`
 * envelope a live EU deployment returns for `GET /api/v2/users` (same
 * `data`-carrier convention the v3 endpoints use). A bare JSON array is
 * accepted as well. Anything else — a missing key, a `data` field that is not
 * an array, a null body — yields an empty page so pagination stops instead of
 * throwing; callers must never see a malformed page crash the directory walk.
 */
function readDirectoryPageItems<T>(json: unknown, legacyKey: "users" | "channels"): T[] {
  if (Array.isArray(json)) return json as T[];
  if (!json || typeof json !== "object") return [];
  const record = json as Record<string, unknown>;
  const legacy = record[legacyKey];
  if (Array.isArray(legacy)) return legacy as T[];
  const data = record.data;
  if (Array.isArray(data)) return data as T[];
  return [];
}

/** Pull a string id from a Cliq channel record (tolerates `id` / `channel_id`). */
function readCliqChannelId(rec: CliqChannelRecord): string | undefined {
  return rec.id ?? rec.channel_id ?? undefined;
}

/** Pull a display name from a Cliq channel record. */
function readCliqChannelName(rec: CliqChannelRecord): string | undefined {
  return rec.display_name ?? rec.name ?? rec.unique_name ?? undefined;
}

/**
 * Pull a chat id (`CT_xxx`) from a Cliq channel record. The channelsbyname
 * GET returns the channel as a top-level object, wrapped under a `channel`
 * key, or — verified live 2026-10-03 on cliq.zoho.eu — as an envelope
 * `{ url, type, data: { … } }` whose `data` object carries `chat_id`
 * alongside the channel's `channel_id`; we tolerate all three shapes, plus
 * the `id` / `channel_id` / `chat_id` field-name variance (#290).
 */
function readCliqChannelChatId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const obj = data as Record<string, unknown>;
  // Prefer explicit envelope records over envelope-level metadata, but keep
  // field precedence global: a wrapped `chat_id` must beat a different
  // record's generic `id` / `channel_id`.
  const records = [obj.channel, obj.data, obj].filter(
    (rec): rec is Record<string, unknown> => Boolean(rec && typeof rec === "object"),
  );
  for (const field of ["chat_id", "id", "channel_id"] as const) {
    for (const rec of records) {
      const value = rec[field];
      if (typeof value === "string" && value) return value;
    }
  }
  return undefined;
}

/** A normalized reference to a chat message (the editable id pair). */
export interface CliqChatMessageRef {
  messageId: string;
  chatId: string;
  text?: string;
  /** Sender identity returned by the chat history endpoint, when present. */
  senderId?: string;
  /** Sender display name, only carried to the agent envelope. */
  senderName?: string;
  /** Sender email/handle, only carried to the existing inbound context. */
  senderEmail?: string;
  /** Message timestamp returned by Cliq, when present. */
  timestamp?: string;
  /** Raw message type (for example `forwarded` or `file`). */
  messageType?: string;
  /** Forward metadata is opaque; the inbound formatter owns presentation. */
  forwardInfo?: unknown;
  /**
   * Parent-message metadata Cliq stores on a reply (`replied_to`), verified
   * live 2026-09-07. Opaque here; `inbound-quote.ts` owns the parsing and
   * presentation, exactly as `forwardInfo` is owned by `inbound-forward.ts`.
   */
  repliedTo?: unknown;
  /**
   * File descriptor parsed from a `type: "file"` message's `content.file`
   * (`{ id, name, type }`). Present only for file messages. Used by the
   * inbound-media path to resolve a name-only attachment's file id (issue #84).
   */
  file?: { id?: string; name?: string; type?: string; downloadUrl?: string };
}

/** Query one bounded Cliq history window; times are Unix milliseconds. */
export interface CliqChatHistoryOptions {
  limit?: number;
  fromTimeMs?: number;
  toTimeMs?: number;
  /** Reject an unrecognised or partially parsed response for explicit reads. */
  strictResponse?: boolean;
  /** Captured host check, reused after token waits and before provider I/O. */
  assertReadCurrent?: ChannelReadAssertion;
}

/**
 * Parse a `GET /api/v2/chats/{chatId}/messages` response into a list of
 * message refs. The response shape is `{ messages: [...] }` (or a bare
 * array in some API versions); each entry is parsed defensively for
 * `message_id` / `id` and `chat_id`, plus an optional `text` (used to
 * disambiguate when the message id alone does not match), sender / time /
 * forward metadata used by bounded inbound catch-up, and the optional
 * `content.file` descriptor for `type: "file"` messages. Records missing
 * a resolvable id are skipped, never thrown on.
 */
function parseCliqChatMessages(data: unknown, fallbackChatId?: string, strict = false): CliqChatMessageRef[] {
  if (!data || typeof data !== "object") {
    if (strict) throw new Error("cliq: invalid chat history response");
    return [];
  }
  const obj = data as Record<string, unknown>;
  const list = obj.messages ?? obj.data ?? data;
  if (!Array.isArray(list)) {
    if (strict) throw new Error("cliq: invalid chat history response");
    return [];
  }
  const refs: CliqChatMessageRef[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const messageId =
      typeof rec.message_id === "string" ? rec.message_id
        : typeof rec.id === "string" ? rec.id
        : undefined;
    const chatId =
      typeof rec.chat_id === "string" ? rec.chat_id
        : typeof rec.chatId === "string" ? rec.chatId
        : fallbackChatId;
    if (!messageId || !chatId) continue;
    // Cliq stores the body under `content.text` (caption: `content.comment`);
    // a top-level `text` is tolerated for other API versions. Reading only
    // `rec.text` left every live history entry without a body, which silently
    // defeated text-based recovery matching (issues #223/#230).
    const contentForText =
      rec.content && typeof rec.content === "object" && !Array.isArray(rec.content)
        ? (rec.content as Record<string, unknown>)
        : undefined;
    const rawText =
      (typeof rec.text === "string" && rec.text.trim()) ||
      (typeof contentForText?.text === "string" && contentForText.text.trim()) ||
      (typeof contentForText?.comment === "string" && contentForText.comment.trim()) ||
      (typeof rec.comment === "string" && rec.comment.trim()) ||
      undefined;
    const text = rawText || undefined;
    const sender = rec.sender && typeof rec.sender === "object" && !Array.isArray(rec.sender)
      ? rec.sender as Record<string, unknown>
      : undefined;
    const user = rec.user && typeof rec.user === "object" && !Array.isArray(rec.user)
      ? rec.user as Record<string, unknown>
      : undefined;
    const senderId = readCliqMessageString(
      rec.sender_id ?? rec.user_id ?? rec.from_id ?? sender?.id ?? user?.id,
    );
    const senderName = readCliqMessageString(
      rec.sender_name ?? rec.from_name ?? sender?.name ?? sender?.display_name ?? user?.name,
    );
    const senderEmail = readCliqMessageString(
      rec.sender_email ?? sender?.email ?? sender?.email_id ?? user?.email ?? user?.email_id,
    );
    const timestamp = readCliqMessageString(
      rec.time ?? rec.timestamp ?? rec.created_time ?? rec.created_at,
    );
    const messageType = readCliqMessageString(rec.message_type ?? rec.type);
    const forwardInfo = rec.forward_info ?? rec.forwardInfo;
    const repliedTo = rec.replied_to ?? rec.repliedTo;
    let file: CliqChatMessageRef["file"];
    const content =
      rec.content && typeof rec.content === "object" && !Array.isArray(rec.content)
        ? (rec.content as Record<string, unknown>)
        : undefined;
    const normalizedFile = normalizeCliqAttachment(
      content?.file ?? rec.file ?? rec.attachment,
    );
    if (normalizedFile) {
      file = {
        id: normalizedFile.fileId,
        name: normalizedFile.fileName,
        type: normalizedFile.mimeType,
        downloadUrl: normalizedFile.downloadUrl,
      };
    }
    refs.push({
      messageId,
      chatId,
      text,
      senderId,
      senderName,
      senderEmail,
      timestamp,
      messageType,
      forwardInfo,
      repliedTo,
      file,
    });
  }
  if (strict && refs.length !== list.length) {
    throw new Error("cliq: incomplete chat history response");
  }
  return refs;
}

function readCliqMessageString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return undefined;
}



/**
 * Normalize an OpenClaw route target (`ctx.to`) into a raw Zoho Cliq id plus a
 * DM flag. The inbound path encodes the chat type in the target prefix:
 *   - `cliq:user:<id>` / `cliq:dm:<id>`  → DM, deliver via `userids` to /bots/{botId}/message
 *   - `cliq:chat:<id>`                   → group/channel, deliver via channelsbyname
 *   - `cliq:channel:<uniqueName>`        → group/channel, deliver via channelsbyname
 *   - Core-normalized `user:<id>` / `channel:<uniqueName>` aliases follow the same routes
 * The `to` for a non-DM target MUST be the channel unique name (the
 * channelsbyname endpoint keys off it in the URL path); a bare chat id is
 * only a fallback when the inbound payload carried no unique name. Targets
 * without the `cliq:` prefix are treated as group/channel ids so raw ids
 * stored in older sessions keep working (defaulting to channelsbyname).
 */
function normalizeCliqInboundCatchupConfig(
  raw: CliqChannelConfig["inboundCatchup"],
): { enabled: boolean; limit: number } {
  if (!raw || typeof raw !== "object") return { enabled: false, limit: 50 };
  const enabled = raw.enabled === true;
  let limit = typeof raw.limit === "number" && Number.isFinite(raw.limit) ? Math.round(raw.limit) : 50;
  limit = Math.max(1, Math.min(limit, 50));
  return { enabled, limit };
}

export function normalizeCliqRouteTarget(to: string): NormalizedCliqTarget {
  if (!to) return { to, isDm: false };
  // OpenClaw may pass the full channel-scoped route or strip the leading
  // `cliq:` before outbound delivery. Preserve the historical behavior for
  // unknown unscoped prefixes while accepting only the known short aliases.
  const m = /^cliq:([a-z]+):(.+)$/i.exec(to)
    ?? /^(user|dm|chat|channel|group):(.+)$/i.exec(to);
  if (!m) return { to, isDm: false };
  const kind = m[1].toLowerCase();
  const id = m[2];
  if (kind === "user" || kind === "dm") {
    return { to: id, isDm: true };
  }
  return { to: id, isDm: false };
}

/**
 * Resolve a `pairing.notifyOwnerTarget` config string into a normalized
 * route target. Accepts `cliq:user:<id>` / `user:<id>` /
 * `cliq:channel:<uniqueName>` / `channel:<uniqueName>`; a bare string is
 * treated as a DM user id. Returns `null` when the input is empty or does
 * not yield a non-empty target id.
 */
export function resolvePairingOwnerTarget(raw: string | undefined): NormalizedCliqTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const m = /^(?:cliq:)?([a-z]+):(.+)$/i.exec(trimmed);
  if (m) {
    const kind = m[1].toLowerCase();
    const id = m[2].trim();
    if (!id) return null;
    if (kind === "user" || kind === "dm") return { to: id, isDm: true };
    if (kind === "channel" || kind === "group") return { to: id, isDm: false };
    // Unknown prefix kind — treat the whole string as a DM user id.
    return { to: trimmed, isDm: true };
  }
  // Bare string (no prefix) — treat as a DM user id.
  return { to: trimmed, isDm: true };
}

/**
 * Parse a Cliq bot-message / chat-message API response into a message ref.
 *
 * The bot-message send response is inconsistent: a top-level `{ id }` for
 * channel posts, a nested `{ message_details: { "<userId>": { chat_id,
 * message_id } } }` for v2 bot DMs AND for v3 bot DMs with
 * `sync_message: true` (the v3 bot-DM `sync_message` response carries
 * `message_details.<userId>.{chat_id, message_id}` — NOT a `data.message_id`
 * wrapper; some other v3 endpoints DO wrap under `data`, so the top-level
 * `data` object is still unwrapped when present). The chat-message edit
 * response echoes neither reliably. We parse defensively, extracting
 * `messageId` (from `id`, `message_id`, or `message_details[<any>].message_id`)
 * and `chatId` (from `message_details[<any>].chat_id`), never throwing on a
 * malformed body — the caller treats a missing id as "send succeeded but no
 * ref".
 *
 * The v3 `sync_message` `message_id` (DM and channel) is URL-encoded (e.g. the raw value
 * `1783489987995%20224416859547` — `%20` = a space). We decode it ONCE here
 * so the downstream v2 edit/delete URL builder
 * (`PUT /api/v2/chats/{chatId}/messages/{messageId}`) encodes it exactly once
 * via `encodeURIComponent` (no double-encode / stray `%2520`). A value with
 * no percent-encoding is returned unchanged; a malformed sequence falls back
 * to the raw value (never throws).
 */
function parseCliqMessageRef(body: string): { messageId?: string; chatId?: string } {
  if (!body) return {};
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return {};
  }
  if (!data || typeof data !== "object") return {};
  let obj = data as Record<string, unknown>;
  // Some v3 responses wrap the payload under a top-level `data` object.
  // Unwrap it so the same parser covers v2 + v3 shapes. (The v3 bot-DM
  // `sync_message` response does NOT use this wrapper — it carries
  // `message_details` at the top level — but unwrapping is harmless when
  // there is no `data` key.)
  const wrapped = obj.data;
  if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
    obj = wrapped as Record<string, unknown>;
  }
  const topId = typeof obj.id === "string" ? obj.id : undefined;
  const topMessageId =
    typeof obj.message_id === "string" ? obj.message_id : undefined;
  const topChatId =
    typeof obj.chat_id === "string" ? obj.chat_id : undefined;
  let nestedChatId: string | undefined;
  let nestedMessageId: string | undefined;
  const details = obj.message_details;
  if (details && typeof details === "object") {
    for (const value of Object.values(details as Record<string, unknown>)) {
      if (value && typeof value === "object") {
        const entry = value as Record<string, unknown>;
        if (typeof entry.chat_id === "string") nestedChatId = entry.chat_id;
        if (typeof entry.message_id === "string") nestedMessageId = entry.message_id;
      }
    }
  }
  return {
    messageId: decodeCliqId(topMessageId ?? nestedMessageId ?? topId),
    chatId: decodeCliqId(nestedChatId ?? topChatId),
  };
}

/**
 * Decode a Cliq message/chat id ONCE: the v3 `sync_message` response (DM and
 * channel) URL-encodes the `message_id` (e.g. `…995%20…547` — `%20` = a space) and the
 * downstream v2 edit/delete URL builder re-encodes via `encodeURIComponent`,
 * so a raw encoded value would double-encode to `%2520`. Decoding here yields
 * the raw id; `encodeURIComponent` then encodes it exactly once. A value with
 * no percent-encoding is returned unchanged; a malformed sequence falls back
 * to the raw value (never throws).
 */
function decodeCliqId(id: string | undefined): string | undefined {
  if (!id) return id;
  if (!id.includes("%")) return id;
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/**
 * Parse a v3 "Delete multiple messages" 2xx response body into a boolean
 * success for a single-message delete. The v3 response shape is
 * `{ type: "message.delete_result", data: [{ id, status, error? }] }` where
 * `status` is `"success"` or `"failed"`. For a 1-id delete the response
 * carries exactly one entry; success is `data[0].status === "success"`. A
 * 2xx with no/empty/unmatched data is treated as a logical failure (returns
 * `false`) so the caller degrades gracefully. Never throws on a malformed
 * body — `withSendRetry` already handled the non-2xx classification path.
 */
function parseCliqDeleteResult(body: string): boolean {
  if (!body) return false;
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return false;
  }
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  const arr = obj.data;
  if (!Array.isArray(arr) || arr.length === 0) return false;
  // For a single-message delete the response carries exactly one entry.
  // Accept success when the first (and presumably only) entry reports it;
  // do not scan for an arbitrary success (we sent exactly one id, so there
  // is exactly one result — a "failed" entry means OUR delete failed).
  const first = arr[0];
  if (first && typeof first === "object") {
    return (first as Record<string, unknown>).status === "success";
  }
  return false;
}

export class CliqClient {
  private readonly tokens = new Map<string, { token: string; expiresAt: number; scopes?: string[] }>();
  private oauthRateLimitedUntil = 0;
  private oauthRateLimitStatus = 429;
  private static readonly DEFAULT_OAUTH_RATE_LIMIT_COOLDOWN_MS = 60_000;
  private readonly retryOptions: RetryBackoffOptions;
  private readonly logger: CliqLogger;
  /**
   * Cache of resolved channel unique name → chat id (`CT_xxx`). The mapping
   * is stable for the lifetime of a channel, so it is cached per client
   * (and therefore per account) to avoid a `GET /channelsbyname/{name}`
   * round-trip on every group/channel send. Used by live-edit streaming to
   * address the chat-message edit API with a valid chat id instead of the
   * channel unique name (which the edit endpoint rejects).
   */
  private readonly channelChatIdCache = new Map<string, string>();
  /**
   * Negative cache for resolveChannelChatId: unique name → timestamp (ms)
   * of the last attempt that returned a record with no resolvable chat id.
   * A missing id is usually persistent (endpoint/shape limitation), but the
   * failure must be retried eventually — a channel record can gain a usable
   * `chat_id` after creation, and a plugin upgrade may learn new shapes —
   * so negative entries expire after a bounded TTL instead of being pinned
   * forever (#290).
   */
  private readonly channelChatIdMissCache = new Map<string, number>();
  /** Lifetime of a negative resolution entry (5 minutes). */
  private static readonly CHANNEL_CHAT_ID_MISS_TTL_MS = 5 * 60_000;

  /**
   * Cache key under which the user-context (refresh-token) access token is
   * stored. A refresh-token access token is NOT scoped per-request — it
   * carries whatever scopes were consented at the authorization-code grant
   * — so it is cached as a single shared entry, not one per scope.
   */
  private static readonly REFRESH_TOKEN_KEY = "__refresh_token__";

  /**
   * Scope sets Zoho reported in the token responses this client minted, keyed
   * like `tokens`. Read-only diagnostic data (doctor): it says what Zoho says
   * was granted, not that an API call with it succeeds (learning 070).
   */
  private readonly grantedScopes = new Map<string, string[]>();

  private recordGrantedScopes(key: string, raw: unknown): void {
    if (typeof raw !== "string") return;
    const scopes = raw.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);
    if (scopes.length > 0) this.grantedScopes.set(key, scopes);
  }

  /**
   * Scopes Zoho reported when it minted the token for this grant, or
   * `undefined` when no token was minted yet or Zoho reported none.
   * `client_credentials` is keyed by the requested scope, and also checks
   * any still-valid multi-scope cached token whose Zoho-reported scopes cover
   * the requested scope(s).
   */
  getGrantedScopes(
    grant: "client_credentials" | "refresh_token",
    scope?: string,
  ): string[] | undefined {
    const key = grant === "refresh_token" ? CliqClient.REFRESH_TOKEN_KEY : scope;
    if (!key) return undefined;
    const direct = this.grantedScopes.get(key);
    if (direct) return direct;
    if (grant === "refresh_token") return undefined;
    const requested = parseScopeList(key);
    if (requested.length === 0) return undefined;
    const now = Date.now();
    for (const [cacheKey, entry] of this.tokens.entries()) {
      if (cacheKey === CliqClient.REFRESH_TOKEN_KEY) continue;
      if (now >= entry.expiresAt - 60_000) continue;
      const reported = this.grantedScopes.get(cacheKey);
      if (!reported) continue;
      if (requested.every((s) => reported.includes(s))) return reported;
    }
    return undefined;
  }

  private findValidCachedToken(
    scope: string,
    requestedScopes: readonly string[],
    now: number,
  ): { token: string; expiresAt: number; scopes?: string[] } | undefined {
    const direct = this.tokens.get(scope);
    if (direct && now < direct.expiresAt - 60_000) return direct;
    if (requestedScopes.length === 0) return undefined;
    for (const [cacheKey, entry] of this.tokens.entries()) {
      if (cacheKey === CliqClient.REFRESH_TOKEN_KEY) continue;
      if (now >= entry.expiresAt - 60_000) continue;
      if (!entry.scopes || entry.scopes.length === 0) continue;
      if (requestedScopes.every((s) => entry.scopes!.includes(s))) return entry;
    }
    return undefined;
  }

  private throwIfOAuthRateLimited(
    grant: "client_credentials" | "refresh_token",
    now: number,
  ): void {
    const remainingMs = this.oauthRateLimitedUntil - now;
    if (remainingMs > 0) {
      throw new CliqOAuthRateLimitError(this.oauthRateLimitStatus, grant, remainingMs);
    }
  }

  private recordOAuthRateLimit(status: number, retryAfterRaw: string | null | undefined): number | undefined {
    const retryAfterMs = parseRetryAfterMs(retryAfterRaw);
    const cooldownMs = retryAfterMs !== undefined && retryAfterMs > 0
      ? retryAfterMs
      : CliqClient.DEFAULT_OAUTH_RATE_LIMIT_COOLDOWN_MS;
    this.oauthRateLimitStatus = status;
    this.oauthRateLimitedUntil = Date.now() + cooldownMs;
    return retryAfterMs;
  }

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly botId: string,
    private apiBase = EU_API_BASE,
    private readonly oauthBase = EU_OAUTH_BASE,
    retryOptions?: RetryOptions,
    logger?: CliqLogger,
    private readonly refreshToken?: string,
    private readonly apiVersion: CliqApiVersionConfig | undefined = undefined,
  ) {
    const base = retryOptions ?? {};
    this.retryOptions = {
      maxAttempts: base.maxAttempts ?? 3,
      baseDelayMs: base.baseDelayMs ?? 500,
      maxDelayMs: base.maxDelayMs ?? 8_000,
      sleep: base.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
      random: base.random ?? Math.random,
    };
    // Fall back to the module-level default logger (console, or the gateway
    // `api.logger` injected via `setCliqDefaultLogger` at registration). A
    // caller-supplied logger always wins so tests can capture exact calls.
    this.logger = logger ?? getCliqDefaultLogger();
  }

  /** Current REST API base (may change after a token response `api_domain`
   *  self-correction — see `maybeCorrectApiBaseFromApiDomain`). */
  getApiBase(): string {
    return this.apiBase;
  }

  /**
   * Resolve the REST API generation for one outbound family, applying the
   * per-family config + built-in defaults. Locked families (edit, reactions,
   * media, directory, file, chat-id resolution, message list) never call
   * this — they are hard-wired to v2 (v3 has no endpoint for them).
   */
  private resolveApiVersion(family: CliqApiFamily): CliqApiVersion {
    return resolveCliqApiVersion(this.apiVersion, family);
  }

  /**
   * Inspect the `api_domain` Zoho returns in a token response and, when it
   * indicates a different region than the currently configured `apiBase`,
   * switch `apiBase` to the matching Cliq base (`https://cliq.zoho.<tld>`,
   * NEVER the raw `zohoapis` host) and log a single warning. `oauthBase` is
   * left unchanged — the first token is fetched from `oauthBase`, so a wrong
   * `oauthBase` fails before any `api_domain` is returned and cannot be
   * self-healed by this method (the setup-wizard DC prompt handles that).
   *
   * This is best-effort: when `api_domain` is missing or does not match a
   * known region, `apiBase` is left untouched.
   */
  private maybeCorrectApiBaseFromApiDomain(apiDomain: string | undefined | null): void {
    if (!apiDomain) return;
    const detected = findCliqDataCenterByApiDomain(apiDomain);
    if (!detected) return;
    const current = findCliqDataCenterByApiBase(this.apiBase);
    if (current && current.id === detected.id) return;
    const previous = this.apiBase;
    this.apiBase = detected.apiBase;
    this.logger.warn?.(
      `[cliq] oauth: api_domain (${apiDomain}) indicates region "${detected.id}" — corrected apiBase from ${previous} to ${detected.apiBase}. Set apiBase (and oauthBase) explicitly in config to suppress this.`,
    );
  }

  /**
   * Pre-fetch a single multi-scope `client_credentials` token covering all
   * supplied scopes so subsequent per-scope calls reuse the cached token
   * instead of hitting `/oauth/v2/token` once per scope.
   */
  async prefetchAccessToken(scopes: readonly string[]): Promise<string> {
    const normalized = parseScopeList(scopes.join(","));
    if (normalized.length === 0) return this.getAccessToken();
    return this.getAccessToken(normalized.join(","));
  }

  async getAccessToken(scope = "ZohoCliq.Webhooks.CREATE", assertReadCurrent?: ChannelReadAssertion): Promise<string> {
    const now = Date.now();
    const requestedScopes = parseScopeList(scope);
    const cached = this.findValidCachedToken(scope, requestedScopes, now);
    if (cached) {
      assertReadCurrent?.();
      return cached.token;
    }
    this.throwIfOAuthRateLimited("client_credentials", now);
    const url = new URL(`${this.oauthBase}/oauth/v2/token`);
    url.searchParams.set("grant_type", "client_credentials");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("client_secret", this.clientSecret);
    url.searchParams.set("scope", scope);
    this.logger.debug?.(`[cliq] oauth: requesting access token (scope=${scope})`);
    const res = await withTransportRetry(
      () => fetch(url, { method: "POST" }),
      this.oauthTransportLogOptions(assertReadCurrent),
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (isZohoOAuthRateLimitResponse(res.status, body)) {
        const retryAfterMs = this.recordOAuthRateLimit(
          res.status,
          res.headers?.get?.("retry-after"),
        );
        this.logger.error?.(
          `[cliq] oauth: token request failed status=${res.status} scope=${scope} code=rate_limited`,
        );
        throw new CliqOAuthRateLimitError(res.status, "client_credentials", retryAfterMs);
      }
      const code = extractKnownOAuthErrorCode(body);
      this.logger.error?.(
        `[cliq] oauth: token request failed status=${res.status} scope=${scope}${code ? ` code=${code}` : ""}`,
      );
      throw new Error(
        `cliq: OAuth token request failed (${res.status})${code ? `: ${code}` : ""}${appendDcHint(body)}`,
      );
    }
    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      api_domain?: string;
    };
    if (!data.access_token) {
      this.logger.error?.(`[cliq] oauth: response missing access_token (scope=${scope})`);
      throw new Error("cliq: OAuth response did not include access_token");
    }
    this.maybeCorrectApiBaseFromApiDomain(data.api_domain);
    this.recordGrantedScopes(scope, (data as { scope?: unknown }).scope);
    const coveredScopes = this.grantedScopes.get(scope) ?? requestedScopes;
    this.tokens.set(scope, {
      token: data.access_token,
      expiresAt: now + (data.expires_in ?? 3600) * 1000,
      scopes: coveredScopes,
    });
    this.logger.debug?.(
      `[cliq] oauth: access token acquired (scope=${scope} expires_in=${data.expires_in ?? 3600}s)`,
    );
    return data.access_token;
  }

  /**
   * Mint an access token via the user-context `refresh_token` grant. Used by
   * the outbound paths that require a user-consented token (channel posts
   * via `ZohoCliq.Channels.UPDATE` and message edits via
   * `ZohoCliq.Messages.UPDATE`) — the `client_credentials` grant cannot
   * obtain a usable token for those scopes (Zoho issues a token whose
   * response reports the scope, but the API rejects it with
   * `oauthtoken_scope_invalid`). A refresh-token access token carries all
   * scopes consented at the authorization-code grant, so it is cached as a
   * single shared entry (not per-scope) and reused for both the channel and
   * edit paths. Throws if no `refreshToken` is configured.
   */
  async getRefreshedAccessToken(assertReadCurrent?: ChannelReadAssertion): Promise<string> {
    if (!this.refreshToken) {
      throw new Error(
        "cliq: no refreshToken configured — channel posts and message edits require a user-context token (see README §3)",
      );
    }
    const now = Date.now();
    const cached = this.tokens.get(CliqClient.REFRESH_TOKEN_KEY);
    if (cached && now < cached.expiresAt - 60_000) {
      assertReadCurrent?.();
      return cached.token;
    }
    this.throwIfOAuthRateLimited("refresh_token", now);
    const url = new URL(`${this.oauthBase}/oauth/v2/token`);
    url.searchParams.set("grant_type", "refresh_token");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("client_secret", this.clientSecret);
    url.searchParams.set("refresh_token", this.refreshToken);
    this.logger.debug?.(`[cliq] oauth: refreshing user-context access token`);
    const res = await withTransportRetry(
      () => fetch(url, { method: "POST" }),
      this.oauthTransportLogOptions(assertReadCurrent),
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (isZohoOAuthRateLimitResponse(res.status, body)) {
        const retryAfterMs = this.recordOAuthRateLimit(
          res.status,
          res.headers?.get?.("retry-after"),
        );
        this.logger.error?.(
          `[cliq] oauth: refresh token request failed status=${res.status} code=rate_limited`,
        );
        throw new CliqOAuthRateLimitError(res.status, "refresh_token", retryAfterMs);
      }
      const code = extractKnownOAuthErrorCode(body);
      this.logger.error?.(
        `[cliq] oauth: refresh token request failed status=${res.status}${code ? ` code=${code}` : ""}`,
      );
      throw new Error(
        `cliq: OAuth refresh token request failed (${res.status})${code ? `: ${code}` : ""}${appendDcHint(body)}`,
      );
    }
    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      api_domain?: string;
    };
    if (!data.access_token) {
      this.logger.error?.(`[cliq] oauth: refresh response missing access_token`);
      throw new Error("cliq: OAuth refresh response did not include access_token");
    }
    this.maybeCorrectApiBaseFromApiDomain(data.api_domain);
    this.recordGrantedScopes(CliqClient.REFRESH_TOKEN_KEY, (data as { scope?: unknown }).scope);
    this.tokens.set(CliqClient.REFRESH_TOKEN_KEY, {
      token: data.access_token,
      expiresAt: now + (data.expires_in ?? 3600) * 1000,
    });
    this.logger.debug?.(
      `[cliq] oauth: refreshed access token acquired (expires_in=${data.expires_in ?? 3600}s)`,
    );
    return data.access_token;
  }

  /**
   * Resolve the access token for an outbound send/edit. When a
   * `refreshToken` is configured AND the operation requires a user-context
   * scope (channel posts / edits), use the refresh-token grant; otherwise
   * fall back to `client_credentials` (the DM path and the no-refreshToken
   * DM-only setup).
   */
  private resolveOutboundToken(scope: string, needsUserContext: boolean): Promise<string> {
    return needsUserContext && this.refreshToken
      ? this.getRefreshedAccessToken()
      : this.getAccessToken(scope);
  }

  private logTransportAttempt(event: SendRetryAttemptEvent, target: string): void {
    const http = event.errorKind !== undefined;
    const cause = [
      event.errorName ? `error=${event.errorName}` : "",
      event.errorKind ? `kind=${event.errorKind}` : "",
      event.causeCode ? `code=${event.causeCode}` : "",
      event.causeSyscall ? `syscall=${event.causeSyscall}` : "",
      event.unrecognizedCause === true ? "cause=unrecognized" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const risk = `duplicateRisk=${event.duplicateRisk ? "yes" : "no"}`;
    const delivery = event.operation === "oauth"
      ? ""
      : http
        ? " delivery=unknown"
        : event.ambiguousDelivery
          ? ` delivery=ambiguous ${risk}`
          : ` delivery=not_sent ${risk}`;
    const line =
      `[cliq] ${event.operation} ${http ? "http" : "transport"} ${event.outcome}: op=${event.operation} ${target} ` +
      `attempt=${event.attempt}/${event.maxAttempts}${cause ? ` ${cause}` : ""}` +
      `${event.delayMs !== undefined ? ` delayMs=${event.delayMs}` : ""}${delivery}`;
    if (event.outcome === "retry") this.logger.warn?.(line);
    else this.logger.error?.(line);
  }

  private async runLoggedSendRetry(
    attempt: Parameters<typeof withSendRetry>[0],
    opts: SendRetryOptions,
    target: string,
  ): Promise<{ status: number; body: string }> {
    try {
      return await withSendRetry(attempt, opts);
    } catch (err) {
      if (err instanceof CliqSendError) {
        const status = Number.isInteger(err.status) && err.status >= 0 ? ` status=${err.status}` : "";
        const line =
          `[cliq] ${opts.network?.operation ?? "send"} failed: ${formatCliqErrorForLog(err)} ` +
          `kind=${err.kind}${status} ${target}`;
        if (err.kind === "format_rejected") this.logger.warn?.(line);
        else this.logger.error?.(line);
      }
      throw err;
    }
  }

  private sanitizeOpaqueIdentifier(value: string): string | null {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) return null;
    return value;
  }

  private transportTarget(kind: string, value: string, label = "id"): string {
    const safe = this.sanitizeOpaqueIdentifier(value);
    if (safe === null) return kind;
    return kind ? `${kind} ${label}=${safe}` : `${label}=${safe}`;
  }

  private oauthTransportLogOptions(assertReadCurrent?: ChannelReadAssertion): SendRetryOptions {
    return {
      baseDelayMs: this.retryOptions.baseDelayMs,
      maxDelayMs: this.retryOptions.maxDelayMs,
      sleep: this.retryOptions.sleep,
      random: this.retryOptions.random,
      maxAttempts: this.retryOptions.maxAttempts,
      network: {
        operation: "oauth",
        idempotent: true,
        ...(assertReadCurrent ? { beforeAttempt: assertReadCurrent } : {}),
        onAttempt: (event) => this.logTransportAttempt(event, "oauth"),
      },
    };
  }

  async sendMessage(opts: SendMessageOptions): Promise<{ messageId?: string; chatId?: string }> {
    const isDm = Boolean(opts.isDm);
    // DMs use the bot-message endpoint (scope ZohoCliq.Webhooks.CREATE).
    // Channel posts use the channelsbyname endpoint with the channel unique
    // name in the path and the bot identity as a `bot_unique_name` query
    // param (scope ZohoCliq.Channels.UPDATE). The bot-message endpoint
    // rejects `chatid` ("'chatid' is an extra key in the JSON Object"), so
    // group sends MUST NOT go through /bots/{botId}/message. See issue #26.
    // The Channels.UPDATE scope CANNOT be obtained via client_credentials
    // (Zoho issues a token that reports the scope but rejects it on use with
    // `oauthtoken_scope_invalid`); a user-context refresh token is required
    // for channel posts. See issue #27. When no refreshToken is configured,
    // the channel path falls back to client_credentials (which will fail at
    // the API — i.e. DM-only setups keep working unchanged).
    //
    // v3 channel text post (default; override via apiVersion: { channelPost: "v2" }):
    // POST /api/v3/channelsbyname/{name}/messages?bot_unique_name={bot} uses
    // the ZohoCliq.Webhooks.CREATE scope (`client_credentials` is NOT yet
    // proven live for v3 channel posts — issue #379). Sending
    // `sync_message: true` makes Zoho answer HTTP 200 `{ message_id }`
    // (URL-encoded, decoded once by `parseCliqMessageRef`) instead of 204
    // without an id. Editing still uses v2
    // `PUT /api/v2/chats/{chatId}/messages/{messageId}` (`Messages.UPDATE` on
    // a refresh token) with the inbound chat id or `resolveChannelChatId`.
    // v3 has no buttons field (sendCard stays v2).
    //
    // v3 bot DM post (opt-in via apiVersion==="v3"): the v3 "Send a bot
    // message" endpoint POST /api/v3/bots/{botId}/messages also uses the
    // ZohoCliq.Webhooks.CREATE scope (the v3 docs list
    // `ZohoCliq.Webhooks.CREATE,ZohoCliq.BotMessages.CREATE`; we request the
    // former — the one client_credentials can obtain and the existing v2 DM
    // path already uses — and the endpoint accepts it; if a Zoho org requires
    // the additional BotMessages.CREATE scope, set apiVersion to { dmPost: "v2" }).
    // Like v2 DMs it posts AS the bot (sender identity preserved — the bot unique
    // name is in the URL path, NOT a /chats/{chatId}/messages user post). The
    // v3 body uses the SAME recipient key as v2 — `userids` (one word, NO
    // underscore) — confirmed live: a `user_ids` key is rejected with
    // `extra_key_found`. `sync_message: true` makes the response carry
    // `{ message_details: { <userId>: { chat_id, message_id } } }` (the
    // message_id is URL-encoded — `parseCliqMessageRef` decodes once) —
    // giving live-edit streaming for DMs the message id. The
    // scope/needsUserContext calc below already routes DMs (v2 or v3) to
    // Webhooks.CREATE + client_credentials, so only the URL + payload differ
    // for v3 DMs.
    const useV3Channel = !isDm && this.resolveApiVersion("channelPost") === "v3";
    const useV3Dm = isDm && this.resolveApiVersion("dmPost") === "v3";
    const scope = (isDm || useV3Channel)
      ? "ZohoCliq.Webhooks.CREATE"
      : "ZohoCliq.Channels.UPDATE";
    // v2 channel posts need the user-context refresh token; DMs and v3
    // channel posts work with client_credentials (Webhooks.CREATE).
    const needsUserContext = !isDm && !useV3Channel;
    const token = await this.resolveOutboundToken(scope, needsUserContext);
    const targetKind = isDm ? "dm" : "channel";
    const apiTag = useV3Channel || useV3Dm ? " api=v3" : "";
    let url: string;
    const payload: Record<string, unknown> = { text: opts.text };
    if (isDm && useV3Dm) {
      url = `${this.apiBase}/api/v3/bots/${encodeURIComponent(this.botId)}/messages`;
      // v3 bot-message body: the recipient key is `userids` (v2-style, NO
      // underscore) — confirmed live: a `user_ids` key is rejected with
      // `extra_key_found`. `sync_message: true` makes the response carry
      // `{ message_details: { <userId>: { chat_id, message_id } } }`
      // (URL-encoded message_id — `parseCliqMessageRef` decodes once).
      payload.userids = opts.to;
      payload.sync_message = true;
    } else if (isDm) {
      url = `${this.apiBase}/api/v2/bots/${encodeURIComponent(this.botId)}/message`;
      payload.userids = opts.to;
    } else if (useV3Channel) {
      url = `${this.apiBase}/api/v3/channelsbyname/${encodeURIComponent(opts.to)}/messages?bot_unique_name=${encodeURIComponent(this.botId)}`;
      // v3 body is { text, reply_to?, sync_message? } — no buttons (Message Cards).
      // `sync_message: true` makes Zoho answer 200 `{ message_id }` instead of
      // 204 without id (verified live, issue #379), so channel placeholders
      // and progress drafts can be edited in place like in DMs.
      payload.sync_message = true;
    } else {
      url = `${this.apiBase}/api/v2/channelsbyname/${encodeURIComponent(opts.to)}/message?bot_unique_name=${encodeURIComponent(this.botId)}`;
    }
    this.logger.info?.(
      `[cliq] send: ${targetKind} id=${opts.to} textLen=${opts.text.length}${apiTag}`,
    );
    let attempt = 0;
    const sendTarget = this.transportTarget(targetKind, opts.to);
    const res = await this.runLoggedSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          const ref = parseCliqMessageRef(body);
          this.logger.info?.(
            `[cliq] send ok: status=${r.status} ${targetKind} id=${opts.to} messageId=${ref.messageId ?? "-"} attempt=${attempt}`,
          );
        } else {
          this.logger.warn?.(
            `[cliq] send non-2xx: status=${r.status} ${sendTarget} attempt=${attempt}`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      {
        ...this.retryOptions,
        network: {
          operation: "send",
          onAttempt: (event) => this.logTransportAttempt(event, sendTarget),
        },
      },
      sendTarget,
    );
    return parseCliqMessageRef(res.body);
  }

  /**
   * Post a media attachment (raw bytes) to a DM or channel via the dedicated
   * v2 **Files API** (`POST /api/v2/bots/{bot}/files` for a bot DM,
   * `POST /api/v2/channelsbyname/{name}/files` for a channel), per Zoho's
   * published OpenAPI document (`files.yml`).
   *
   * File uploads do NOT go through the message-post endpoints. Verified
   * against the live API (issue #242): `POST /api/v2/bots/{bot}/message`
   * rejects `multipart/form-data` outright — a multipart body without any
   * file returns 400 and one carrying `attachments`/`file` returns 404
   * `operation_failed`. That endpoint accepts JSON only; the earlier
   * multipart shape was covered by mocks and never held against Zoho.
   *
   * Field contract (files.yml): `files` carries the binary part, the DM
   * recipient is `user_id` (not `userids`), a channel post identifies the
   * sending bot via the `bot_unique_name` form field, and `comments` — the
   * per-file caption — must be a JSON **array** string (a bare string is
   * rejected with `input_json_invalid`). Both endpoints authorize with
   * `ZohoCliq.Webhooks.CREATE`, so channel attachments no longer require a
   * user-context refresh token.
   *
   * Still a v3 dead end: v3 message-post endpoints take a JSON body with no
   * attachment field, v3 exposes no byte-upload surface, and its only image
   * option is a Message-Card slide limited to public HTTPS URLs. Media posts
   * therefore stay on `/api/v2/...` regardless of the `apiVersion` opt-in
   * (locked by a regression test in `src/channel.test.ts`).
   *
   * The success body reports `{ user_ids: [...] }` and carries no message id,
   * so the returned `messageId` is normally `undefined`.
   */
  async sendMediaMessage(opts: SendMediaMessageOptions): Promise<{ messageId?: string }> {
    const isDm = Boolean(opts.isDm);
    // Both file-share endpoints authorize with the bot scope (files.yml),
    // so this path never needs the user-context refresh token.
    const token = await this.resolveOutboundToken("ZohoCliq.Webhooks.CREATE", false);
    const form = new FormData();
    let url: string;
    if (isDm) {
      url = `${this.apiBase}/api/v2/bots/${encodeURIComponent(this.botId)}/files`;
      form.set("user_id", opts.to);
    } else {
      // Channel file share: post as the bot via `bot_unique_name` (files.yml).
      url = `${this.apiBase}/api/v2/channelsbyname/${encodeURIComponent(opts.to)}/files`;
      form.set("bot_unique_name", this.botId);
    }
    // Caption: Zoho requires a JSON array here, one entry per uploaded file.
    if (opts.text) form.set("comments", JSON.stringify([opts.text]));
    const mimeType = opts.attachment.mimeType ?? "application/octet-stream";
    // Copy into a standalone ArrayBuffer so the Blob does not capture a shared
    // Node Buffer pool (which would include unrelated adjacent allocations).
    const standalone = new Uint8Array(opts.attachment.bytes.byteLength);
    standalone.set(opts.attachment.bytes);
    const blob = new Blob([standalone], { type: mimeType });
    form.set("files", blob, opts.attachment.fileName);
    const targetKind = opts.isDm ? "dm" : "channel";
    this.logger.info?.(
      `[cliq] send media: ${targetKind} id=${opts.to} fileName=${opts.attachment.fileName} bytes=${opts.attachment.bytes.byteLength}${opts.text ? ` textLen=${opts.text.length}` : ""}`,
    );
    let attempt = 0;
    const res = await withSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
          body: form,
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          const parsed = JSON.parse(body || "{}") as { id?: string };
          this.logger.info?.(
            `[cliq] send media ok: status=${r.status} ${targetKind} id=${opts.to} messageId=${parsed.id ?? "-"} attempt=${attempt}`,
          );
        } else {
          this.logger.warn?.(
            `[cliq] send media non-2xx: status=${r.status} ${targetKind} id=${opts.to} attempt=${attempt} body=${truncateForLog(body)}`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      this.retryOptions,
    );
    const data = JSON.parse(res.body || "{}") as { id?: string };
    return { messageId: data.id };
  }

  /**
   * Send a Cliq bot message with interactive buttons (a Cliq "card"). Posts
   * `{ text?, buttons }` to the same DM / channel endpoints as `sendMessage`.
   * The text (when present) is converted to Cliq-native formatting by the
   * caller; this method posts it verbatim. The `buttons` array is sent as
   * the Cliq bot-message `buttons` field. Same scope/retry/logging contract
   * as `sendMessage`; the log line records the button count (never button
   * contents).
   *
   * v3 opt-in (issue #59): when `apiVersion === "v3"` AND the send is a
   * **channel** (non-DM) post, the card routes through the v3 Message Card
   * endpoint `POST /api/v3/channels/{name}/message` (note: `channels`, not
   * `channelsbyname`, and singular `message`) with scope
   * `ZohoCliq.Channels.CREATE` and a Message Card body (theme selected by
   * `opts.theme`, default `modern-inline`; `prompt` renders a focused
   * quick-reply card) rendered by
   * `cliqCardToV3MessageCard`. When the `channelCard` family resolves to v3
   * AND the send is a
   * **DM**, the card routes through the v3 "Send a bot message" endpoint
   * `POST /api/v3/bots/{botId}/messages` (the SAME endpoint the v3 DM text
   * post uses) with scope `ZohoCliq.Webhooks.CREATE` (client_credentials, NO
   * refresh token required) and the rendered Message Card in the `card`
   * field — the v3 bot-message endpoint accepts a top-level `card` object
   * directly and posts AS THE BOT (sender identity preserved, unlike
   * `POST /api/v3/chats/{chatId}/messages` which posts as the authenticated
   * user), so no chat-id resolution is needed (it addresses recipients via
   * `userids`, same as the v3 DM text post). When the v3 renderer yields no
   * payload (no text AND all buttons dropped), the send falls back to the v2
   * path. For v3 channel cards the docs do not document a `bot_unique_name`
   * query param, so a v3 channel card posts AS THE AUTHENTICATED USER (the
   * OAuth client owner), not as the bot — a behavior difference from the v2
   * channel card path; users who need bot sender identity for channel cards
   * set `apiVersion: { channelCard: "v2" }`.
   */
  async sendCard(opts: SendCardMessageOptions): Promise<{ messageId?: string; chatId?: string }> {
    const isDm = Boolean(opts.isDm);
    // v3 Message Card paths: channel (non-DM) via the v3 Message Card
    // endpoint (channelCard family), DM via the v3 bot-message endpoint's
    // `card` field (dmPost family — same endpoint as the v3 DM text post).
    if (isDm ? this.resolveApiVersion("dmPost") === "v3"
             : this.resolveApiVersion("channelCard") === "v3") {
      if (isDm) {
        const v3 = await this.trySendCardV3Dm(opts);
        if (v3.handled) return v3.result!;
      } else {
        const v3 = await this.trySendCardV3Channel(opts);
        if (v3.handled) return v3.result!;
      }
    }
    const scope = isDm ? "ZohoCliq.Webhooks.CREATE" : "ZohoCliq.Channels.UPDATE";
    const needsUserContext = !isDm;
    const token = await this.resolveOutboundToken(scope, needsUserContext);
    const targetKind = isDm ? "dm" : "channel";
    const buttons = opts.buttons ?? [];
    const payload: Record<string, unknown> = {};
    if (opts.text) payload.text = opts.text;
    if (buttons.length > 0) payload.buttons = buttons;
    let url: string;
    if (isDm) {
      url = `${this.apiBase}/api/v2/bots/${encodeURIComponent(this.botId)}/message`;
      payload.userids = opts.to;
    } else {
      url = `${this.apiBase}/api/v2/channelsbyname/${encodeURIComponent(opts.to)}/message?bot_unique_name=${encodeURIComponent(this.botId)}`;
    }
    this.logger.info?.(
      `[cliq] send card: ${targetKind} id=${opts.to} buttons=${buttons.length}${opts.text ? ` textLen=${opts.text.length}` : ""}${opts.theme ? ` theme=${opts.theme}` : ""}${opts.pollOptions ? ` pollOptions=${opts.pollOptions.length}` : ""}`,
    );
    let attempt = 0;
    const res = await withSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          const ref = parseCliqMessageRef(body);
          this.logger.info?.(
            `[cliq] send card ok: status=${r.status} ${targetKind} id=${opts.to} messageId=${ref.messageId ?? "-"} attempt=${attempt}`,
          );
        } else {
          this.logger.warn?.(
            `[cliq] send card non-2xx: status=${r.status} ${targetKind} id=${opts.to} attempt=${attempt} body=${truncateForLog(body)}`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      this.retryOptions,
    );
    return parseCliqMessageRef(res.body);
  }

  /**
   * v3 Message Card channel send — the channel card/button post path under
   * `apiVersion: "v3"` (issue #59). Renders the v2 `CliqButton` card into a
   * v3 `modern-inline` Message Card body and POSTs it to
   * `POST /api/v3/channels/{CHANNEL_UNIQUE_NAME}/message` (note: `channels`,
   * NOT `channelsbyname`, and singular `message`) with scope
   * `ZohoCliq.Channels.CREATE` — a different path AND scope from both the v2
   * channel card endpoint and the v3 channel *text* post endpoint. Routes
   * through the refresh-token grant (`Channels.CREATE` is a user-context
   * scope, same constraint as `Channels.UPDATE` — see issue #27) and throws
   * when no `refreshToken` is configured (matching the v2 channel card
   * contract; the caller treats a throw as a failed send).
   *
   * The v3 Message Card docs do not document a `bot_unique_name` query param,
   * so the card posts AS THE AUTHENTICATED USER (the OAuth client owner),
   * not as the bot — a behavior difference from the v2 channel card path.
   *
   * Returns `{ handled: false }` when the v3 renderer yields no payload (no
   * text AND all buttons dropped during conversion) so the caller falls back
   * to the v2 path. The 2xx response is `{ data: { id, card: {...} } }`
   * (unwrapped by `parseCliqMessageRef`, which already handles the v3
   * top-level `data` wrapper); a non-2xx is classified + retried by
   * `withSendRetry` (transient 429/5xx retried with backoff, 4xx fatal →
   * throws `CliqSendError`), matching the v2 send contract.
   *
   * Ref: <https://www.zoho.com/cliq/help/restapi/v3/messagecards/#post-a-message-card-to-a-channel>.
   */
  private async trySendCardV3Channel(
    opts: SendCardMessageOptions,
  ): Promise<{
    handled: boolean;
    result?: { messageId?: string; chatId?: string };
  }> {
    const payload = cliqCardToV3MessageCard(
      { text: opts.text, buttons: opts.buttons, theme: opts.theme, pollOptions: opts.pollOptions, slides: opts.slides, thumbnail: opts.thumbnail, sections: opts.sections },
      { botId: this.botId },
    );
    if (!payload) return { handled: false };
    const token = await this.resolveOutboundToken(
      "ZohoCliq.Channels.CREATE",
      true,
    );
    const url = `${this.apiBase}/api/v3/channels/${encodeURIComponent(opts.to)}/message`;
    this.logger.info?.(
      `[cliq] send card: channel id=${opts.to} buttons=${(opts.buttons ?? []).length}${opts.text ? ` textLen=${opts.text.length}` : ""}${opts.theme ? ` theme=${opts.theme}` : ""}${opts.pollOptions ? ` pollOptions=${opts.pollOptions.length}` : ""}${opts.slides ? ` slides=${opts.slides.length}` : ""} api=v3`,
    );
    let attempt = 0;
    const res = await withSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          const ref = parseCliqMessageRef(body);
          this.logger.info?.(
            `[cliq] send card ok: status=${r.status} channel id=${opts.to} messageId=${ref.messageId ?? "-"} attempt=${attempt} api=v3`,
          );
        } else {
          this.logger.warn?.(
            `[cliq] send card non-2xx: status=${r.status} channel id=${opts.to} attempt=${attempt} body=${truncateForLog(body)} api=v3`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      this.retryOptions,
    );
    return { handled: true, result: parseCliqMessageRef(res.body) };
  }

  /**
   * v3 Message Card DM send — the DM card/button post path when the
   * `dmPost` family resolves to v3. Renders the v2 `CliqButton` card into a
   * v3 `modern-inline` Message Card body and POSTs it to the v3 "Send a bot
   * message" endpoint `POST /api/v3/bots/{BOT_UNIQUE_NAME}/messages` (the
   * SAME endpoint the v3 DM text post uses) with scope
   * `ZohoCliq.Webhooks.CREATE` (client_credentials — NO refresh token
   * required, unlike the v3 channel card path). The v3 bot-message endpoint
   * accepts a top-level `card` object directly and posts AS THE BOT (sender
   * identity preserved — the bot unique name is in the URL path, NOT a
   * `POST /api/v3/chats/{chatId}/messages` user post), so NO chat-id
   * resolution is needed: recipients are addressed via `userids` (one word,
   * no underscore — same key as v2; a `user_ids` key is rejected with
   * `extra_key_found`), exactly like the v3 DM text post. `sync_message: true`
   * is set so the response carries
   * `{ message_details: { <userId>: { chat_id, message_id } } }` (the
   * message_id is URL-encoded — `parseCliqMessageRef` decodes once), giving
   * live-edit streaming for DM cards the message id.
   *
   * Returns `{ handled: false }` when the v3 renderer yields no payload (no
   * text AND all buttons dropped during conversion) so the caller falls back
   * to the v2 path. The 2xx response is unwrapped by `parseCliqMessageRef`
   * (which already handles the v3 top-level `data` wrapper); a non-2xx is
   * classified + retried by `withSendRetry` (transient 429/5xx retried with
   * backoff, 4xx fatal → throws `CliqSendError`), matching the v2 send
   * contract.
   *
   * Ref: <https://www.zoho.com/cliq/help/restapi/v3/bots/#send-a-bot-message>.
   */
  private async trySendCardV3Dm(
    opts: SendCardMessageOptions,
  ): Promise<{
    handled: boolean;
    result?: { messageId?: string; chatId?: string };
  }> {
    const card = cliqCardToV3MessageCard(
      { text: opts.text, buttons: opts.buttons, theme: opts.theme, pollOptions: opts.pollOptions, slides: opts.slides, thumbnail: opts.thumbnail, sections: opts.sections },
      { botId: this.botId },
    );
    if (!card) return { handled: false };
    const token = await this.resolveOutboundToken(
      "ZohoCliq.Webhooks.CREATE",
      false,
    );
    const url = `${this.apiBase}/api/v3/bots/${encodeURIComponent(this.botId)}/messages`;
    const payload: Record<string, unknown> = {
      ...card,
      userids: opts.to,
      sync_message: true,
    };
    this.logger.info?.(
      `[cliq] send card: dm id=${opts.to} buttons=${(opts.buttons ?? []).length}${opts.text ? ` textLen=${opts.text.length}` : ""}${opts.theme ? ` theme=${opts.theme}` : ""}${opts.pollOptions ? ` pollOptions=${opts.pollOptions.length}` : ""}${opts.slides ? ` slides=${opts.slides.length}` : ""} api=v3`,
    );
    let attempt = 0;
    const res = await withSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          const ref = parseCliqMessageRef(body);
          this.logger.info?.(
            `[cliq] send card ok: status=${r.status} dm id=${opts.to} messageId=${ref.messageId ?? "-"} attempt=${attempt} api=v3`,
          );
        } else {
          this.logger.warn?.(
            `[cliq] send card non-2xx: status=${r.status} dm id=${opts.to} attempt=${attempt} body=${truncateForLog(body)} api=v3`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      this.retryOptions,
    );
    return { handled: true, result: parseCliqMessageRef(res.body) };
  }

  /**
   * Edit an existing chat message in place via the Cliq chat-messages API:
   * `PUT /api/v2/chats/{chatId}/messages/{messageId}` with body `{ text }`.
   * The text MUST already be in Cliq-native formatting (the caller runs
   * `markdownToCliq`); this method does not re-format. Requires the
   * `ZohoCliq.Messages.UPDATE` scope (minted + cached per-scope, separate
   * from the webhook bot-message token).
   *
   * Used as the building block for live-edit streaming previews and for the
   * future message-action adapter (edit/delete). Carries the same
   * transient/fatal/format classification + retry as `sendMessage`.
   *
   * Returns `{ messageId, chatId }` for symmetry with `sendMessage` (the
   * Cliq edit response does not always echo the id, so we fall back to the
   * caller-supplied ids).
   */
  async editMessage(opts: {
    chatId: string;
    messageId: string;
    text: string;
  }): Promise<{ messageId?: string; chatId?: string }> {
    // The Messages.UPDATE scope cannot be obtained via client_credentials
    // (same oauthtoken_scope_invalid failure as Channels.UPDATE); a
    // user-context refresh token is required for edits. See issue #27.
    const token = await this.resolveOutboundToken(
      "ZohoCliq.Messages.UPDATE",
      true,
    );
    const url = `${this.apiBase}/api/v2/chats/${encodeURIComponent(opts.chatId)}/messages/${encodeURIComponent(opts.messageId)}`;
    this.logger.info?.(
      `[cliq] edit: chatId=${opts.chatId} messageId=${opts.messageId} textLen=${opts.text.length}`,
    );
    let attempt = 0;
    const editTarget = [
      this.transportTarget("", opts.chatId, "chatId"),
      this.transportTarget("", opts.messageId, "messageId"),
    ].filter(Boolean).join(" ");
    const res = await this.runLoggedSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "PUT",
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ text: opts.text }),
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          this.logger.info?.(
            `[cliq] edit ok: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt}`,
          );
        } else {
          this.logger.warn?.(
            `[cliq] edit non-2xx: status=${r.status} ${editTarget} attempt=${attempt}`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      {
        ...this.retryOptions,
        network: {
          operation: "edit",
          idempotent: true,
          onAttempt: (event) => this.logTransportAttempt(event, editTarget),
        },
      },
      editTarget,
    );
    const parsed = parseCliqMessageRef(res.body);
    return {
      messageId: parsed.messageId ?? opts.messageId,
      chatId: parsed.chatId ?? opts.chatId,
    };
  }

  private readonly cleanupDeleteRefusedChats = new Set<string>();

  /**
   * Delete an existing chat message via the Cliq chat-messages API:
   * `DELETE /api/v2/chats/{chatId}/messages/{messageId}`. Like `editMessage`,
   * this requires the `ZohoCliq.Messages.UPDATE` scope, which cannot be
   * obtained via `client_credentials` — a user-context refresh token is
   * required (see issue #27). Returns `true` on a 2xx (Cliq returns 204 No
   * Content on success); throws on a non-2xx with the response body for
   * diagnostics. Carries the same transient/fatal retry as `sendMessage`
   * (429/5xx retried with backoff; 4xx fatal; a delete refusal is
   * `delete_unsupported`, logged at warn instead of error).
   */
  async deleteMessage(opts: {
    chatId: string;
    messageId: string;
  }): Promise<boolean> {
    try {
      return await (this.resolveApiVersion("delete") === "v3"
        ? this.deleteMessageV3(opts)
        : this.deleteMessageV2(opts));
    } catch (err) {
      if (err instanceof CliqSendError && err.kind === "delete_unsupported") {
        this.cleanupDeleteRefusedChats.add(opts.chatId);
      }
      throw err;
    }
  }

  async deletePlaceholderCleanup(opts: {
    chatId: string;
    messageId: string;
  }): Promise<boolean> {
    if (this.cleanupDeleteRefusedChats.has(opts.chatId)) return false;
    return this.deleteMessage(opts);
  }

  private async deleteMessageV2(opts: {
    chatId: string;
    messageId: string;
  }): Promise<boolean> {
    const token = await this.resolveOutboundToken(
      "ZohoCliq.Messages.UPDATE",
      true,
    );
    const url = `${this.apiBase}/api/v2/chats/${encodeURIComponent(opts.chatId)}/messages/${encodeURIComponent(opts.messageId)}`;
    this.logger.info?.(
      `[cliq] delete: chatId=${opts.chatId} messageId=${opts.messageId}`,
    );
    let attempt = 0;
    const res = await withSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "DELETE",
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          this.logger.info?.(
            `[cliq] delete ok: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt}`,
          );
        } else {
          const kind = classifyCliqSendResponse({ status: r.status, body, operation: "delete" });
          this.logger.warn?.(
            `[cliq] delete non-2xx: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt} kind=${kind}`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      { ...this.retryOptions, operation: "delete" },
    );
    return res.status >= 200 && res.status < 300;
  }

  /**
   * v3 message delete — the third v3 migration family. v3 Messages has NO
   * single-message delete endpoint; it only ships a bulk "Delete multiple
   * messages" endpoint `DELETE /api/v3/chats/{chatId}/messagess?message_ids=<csv>`
   * (the path's triple-s `messagess` is the published v3 path — see the v3
   * Messages docs — not a typo in this code). A single-message delete is a
   * 1-element delete-multiple call.
   *
   * Scope `ZohoCliq.Messages.DELETE` — a user-context scope the
   * `client_credentials` grant cannot obtain a usable token for (same
   * constraint as `Messages.UPDATE`, `Channels.UPDATE`, `messageactions.CREATE`
   * — see issue #27), so the path routes through the refresh-token grant and
   * throws when no `refreshToken` is configured (same as the v2 delete path).
   *
   * The 2xx response is a per-message result list
   * `{ type: "message.delete_result", data: [{ id, status, error? }] }`
   * where `status` is `"success"` or `"failed"`. For a single-id delete the
   * response carries exactly one entry; success is `data[0].status ===
   * "success"`. A 2xx with no/empty/unmatched data is treated as a logical
   * failure (returns `false`) — the caller (live-edit best-effort cleanup,
   * message-action `delete`) degrades gracefully. A non-2xx is classified +
   * retried by `withSendRetry` (transient 429/5xx retried with backoff;
   * 4xx fatal → throws `CliqSendError`), matching the v2 delete contract.
   *
   * Ref: <https://www.zoho.com/cliq/help/restapi/v3/messages/#delete-multiple-messages>.
   */
  private async deleteMessageV3(opts: {
    chatId: string;
    messageId: string;
  }): Promise<boolean> {
    const token = await this.resolveOutboundToken(
      "ZohoCliq.Messages.DELETE",
      true,
    );
    const url = `${this.apiBase}/api/v3/chats/${encodeURIComponent(opts.chatId)}/messagess?message_ids=${encodeURIComponent(opts.messageId)}`;
    this.logger.info?.(
      `[cliq] delete: chatId=${opts.chatId} messageId=${opts.messageId} api=v3`,
    );
    let attempt = 0;
    const res = await withSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "DELETE",
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          this.logger.info?.(
            `[cliq] delete ok: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt} api=v3`,
          );
        } else {
          const kind = classifyCliqSendResponse({ status: r.status, body, operation: "delete" });
          this.logger.warn?.(
            `[cliq] delete non-2xx: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt} kind=${kind} api=v3`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      { ...this.retryOptions, operation: "delete" },
    );
    return parseCliqDeleteResult(res.body);
  }

  /**
   * Fetch an authenticated JSON document from the Cliq REST API using the
   * user-context (refresh-token) access token. Used by endpoints that need a
   * user-consented scope the `client_credentials` grant cannot obtain
   * (e.g. reading chat messages — `ZohoCliq.Messages.UPDATE` / channel
   * context). Throws if no `refreshToken` is configured (the refresh-token
   * grant is the only way to mint a usable token for these endpoints).
   */
  private async getJsonUserContext(path: string, assertReadCurrent?: ChannelReadAssertion): Promise<unknown> {
    const token = await this.getRefreshedAccessToken(assertReadCurrent);
    const url = `${this.apiBase}${path}`;
    assertReadCurrent?.();
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      let code: unknown;
      try {
        const parsed = JSON.parse(body) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          code = (parsed as { code?: unknown }).code;
        }
      } catch {
        code = undefined;
      }
      throw new CliqChatHistoryHttpError(res.status, code);
    }
    const data: unknown = await res.json();
    // Late-response fence: the captured check throws when host read authority
    // was revoked while the provider response was in flight.
    assertReadCurrent?.();
    return data;
  }

  /**
   * Resolve a Zoho Cliq channel unique name (the handle used in the
   * channelsbyname send URL) to its underlying chat id (`CT_xxx`) — the id
   * the chat-message edit API (`PUT /api/v2/chats/{chatId}/messages/...`)
   * requires. A channel POST's bot-message send response returns only a
   * top-level `{ id }` (the message id), NOT the chat id, so live-edit
   * streaming for group/channel posts must resolve the chat id separately.
   *
   * The mapping is cached per client (per account) — a channel's chat id is
   * stable. Returns `undefined` when the channel cannot be resolved (not
   * found, API error, or the record carries no resolvable id); the caller
   * (live-edit) treats that as "no editable chat id" and degrades to a new
   * message per block. Never throws so a directory/resolve failure cannot
   * break an agent turn.
   *
   * A record without a resolvable chat id is negatively cached for a bounded
   * TTL (#290): within the window, repeat resolutions return `undefined`
   * without a new GET (stopping the one-wasted-call-plus-warning-per-send
   * pattern), and after the window the next call retries the endpoint so a
   * channel that gains a usable id later still recovers. Transport errors
   * are NOT negatively cached — they stay per-call transient failures.
   */
  async resolveChannelChatId(channelUniqueName: string, assertReadCurrent?: ChannelReadAssertion): Promise<string | undefined> {
    const key = channelUniqueName;
    const cached = this.channelChatIdCache.get(key);
    if (cached) return cached;
    const missedAt = this.channelChatIdMissCache.get(key);
    if (missedAt !== undefined && Date.now() - missedAt < CliqClient.CHANNEL_CHAT_ID_MISS_TTL_MS) {
      return undefined;
    }
    const path = `/api/v2/channelsbyname/${encodeURIComponent(channelUniqueName)}`;
    let data: unknown;
    try {
      data = await this.getJson(path, "ZohoCliq.Channels.READ", assertReadCurrent);
    } catch {
      // Provider error bodies may contain private request data.
      this.logger.warn?.("[cliq] resolveChannelChatId: channel lookup failed");
      return undefined;
    }
    const chatId = readCliqChannelChatId(data);
    if (chatId) {
      this.channelChatIdCache.set(key, chatId);
      this.channelChatIdMissCache.delete(key);
      this.logger.debug?.(
        `[cliq] resolveChannelChatId: ${channelUniqueName} -> ${chatId}`,
      );
    } else {
      this.channelChatIdMissCache.set(key, Date.now());
      this.logger.warn?.(
        `[cliq] resolveChannelChatId: no chat id in record for ${channelUniqueName}`,
      );
    }
    return chatId;
  }

  /**
   * Fetch the most recent messages of a chat (`GET /api/v2/chats/{chatId}/messages`).
   * Used by live-edit streaming to recover the editable chat-message ref for a
   * just-sent channel post when the direct chat-id edit fails — the bot-message
   * send `id` is not always the same as the chat-message `message_id` the edit
   * API expects, so listing recent messages and matching by id/text recovers
   * the canonical `{ chat_id, message_id }` (the bernesto reference pattern).
   *
   * Requires a user-context refresh token (chat-message reads need a
   * user-consented scope the `client_credentials` grant cannot obtain, same
   * constraint as channel posts + edits). Throws if no refresh token is
   * configured or the API rejects the request; the live-edit caller wraps the
   * call in try/catch and degrades to a new message on failure.
   */
  async listChatMessages(
    chatId: string,
    opts: CliqChatHistoryOptions = {},
  ): Promise<CliqChatMessageRef[]> {
    if (opts.limit !== undefined && !Number.isSafeInteger(opts.limit)) {
      throw new Error("cliq: limit must be a finite safe integer");
    }
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const query = new URLSearchParams({ limit: String(limit) });
    for (const [name, value] of [
      ["fromtime", opts.fromTimeMs],
      ["totime", opts.toTimeMs],
    ] as const) {
      if (value === undefined) continue;
      if (!Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000) {
        throw new Error(`cliq: ${name} must be a valid non-negative Unix timestamp in milliseconds`);
      }
      query.set(name, String(value));
    }
    if (opts.fromTimeMs !== undefined && opts.toTimeMs !== undefined && opts.fromTimeMs > opts.toTimeMs) {
      throw new Error("cliq: fromtime must not be later than totime");
    }
    const path = `/api/v2/chats/${encodeURIComponent(chatId)}/messages?${query}`;
    const data = await this.getJsonUserContext(path, opts.assertReadCurrent);
    const refs = parseCliqChatMessages(data, chatId, opts.strictResponse);
    if (opts.strictResponse && refs.length > limit) {
      throw new Error("cliq: chat history exceeded requested limit");
    }
    return refs;
  }

  /**
   * Download a file attachment by its Cliq file id via
   * `GET /api/v2/files/{FILE_ID}` (scope `ZohoCliq.Attachments.READ`).
   * Used by the inbound path to fetch images / files / voice a user sent so
   * they can be handed to the agent. Whether `client_credentials` can obtain
   * a usable token for `Attachments.READ` is not documented; to be safe the
   * path routes through the refresh-token grant when one is configured (same
   * pattern as channel posts / edits / reactions) and falls back to
   * `client_credentials` otherwise (DM-only setups keep working — the
   * download will fail at the API and the inbound path degrades to no media
   * for that attachment rather than breaking the turn). Returns the raw
   * bytes + the response `Content-Type`.
   */
  async downloadAttachment(
    fileId: string,
    opts?: DownloadAttachmentOptions,
  ): Promise<{ bytes: Uint8Array; contentType?: string }> {
    return this.downloadAttachmentUrl(`/api/v2/files/${encodeURIComponent(fileId)}`, opts);
  }

  /**
   * Download an inbound Cliq attachment from an absolute or API-relative URL.
   *
   * Some Zoho/Deluge webhook variants carry a ready-made download URL instead
   * of the Files-API id. Treat that URL as untrusted webhook input: resolve it
   * against the configured Cliq API base, require HTTPS, and require the exact
   * same origin. Allowed pathnames are `/api/...` plus the live company
   * attachment path `/company/{orgId}/v2/attachments/{id}`. This permits
   * regional Cliq URLs and query-bearing signed paths without turning the
   * gateway into an arbitrary URL fetcher.
   */
  async downloadAttachmentUrl(
    downloadUrl: string,
    opts?: DownloadAttachmentOptions,
  ): Promise<{ bytes: Uint8Array; contentType?: string }> {
    const maxBytes = assertCliqMaxBytes(
      opts?.maxBytes ?? DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES,
    );
    let apiBase: URL;
    let url: URL;
    try {
      apiBase = new URL(this.apiBase);
      url = new URL(downloadUrl, apiBase);
    } catch {
      throw new Error("cliq: attachment download URL is invalid");
    }
    if (url.protocol !== "https:" || url.origin !== apiBase.origin) {
      throw new Error("cliq: attachment download URL must use the configured Cliq API origin over HTTPS");
    }
    if (!isAllowedCliqAttachmentPath(url.pathname)) {
      // Log a redacted pathname (never the query — it can carry an opaque
      // signature) so a live Zoho URL shape is diagnosable from the gateway log.
      this.logger.warn?.(
        `[cliq] attachment download URL rejected: non-API path=${redactCliqAttachmentPath(url.pathname)}`,
      );
      throw new Error("cliq: attachment download URL must target the Cliq API");
    }
    const token = await this.resolveOutboundToken(
      "ZohoCliq.Attachments.READ",
      Boolean(this.refreshToken),
    );
    // Never log the webhook-provided URL: it may contain an opaque signature
    // or other bearer-like query material.
    this.logger.info?.("[cliq] download attachment");
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (!res.ok) {
      const { text, truncated } = await readResponseTextPrefixWithLimit(
        res,
        CLIQ_ERROR_BODY_MAX_BYTES,
      );
      const body = truncated ? `${text}…(truncated)` : text;
      this.logger.warn?.(
        `[cliq] download attachment non-2xx: status=${res.status} body=${truncateForLog(body)}`,
      );
      throw new Error(`cliq: download attachment failed (${res.status}): ${body}`);
    }
    const buf = await readResponseBytesWithLimit(res, maxBytes);
    const ct = res.headers.get("content-type") ?? undefined;
    this.logger.debug?.(
      `[cliq] download attachment ok: bytes=${buf.byteLength} ct=${ct ?? "-"}`,
    );
    return { bytes: buf, contentType: ct };
  }

  /**
   * Add a reaction (emoji) to a chat message via the Cliq reactions API:
   * `POST /api/v2/chats/{chatId}/messages/{messageId}/reactions` with body
   * `{ emoji_code }`. Requires the `ZohoCliq.messageactions.CREATE` scope
   * (a user-context scope the `client_credentials` grant cannot obtain a
   * usable token for — same constraint as channel posts + edits, see issue
   * #27), so the path routes through the refresh-token grant when one is
   * configured and falls back to `client_credentials` otherwise (which will
   * fail at the API — DM-only setups keep working). Returns `true` on 2xx.
   *
   * `emoji` may be a Zomoji shortcode (e.g. `:smile:`) or a unicode emoji
   * character (e.g. `😄`); both are accepted by the Cliq API verbatim.
   */
  async addMessageReaction(opts: {
    chatId: string;
    messageId: string;
    emoji: string;
  }): Promise<boolean> {
    const token = await this.resolveOutboundToken(
      "ZohoCliq.messageactions.CREATE",
      true,
    );
    const url = `${this.apiBase}/api/v2/chats/${encodeURIComponent(opts.chatId)}/messages/${encodeURIComponent(opts.messageId)}/reactions`;
    this.logger.info?.(
      `[cliq] react add: chatId=${opts.chatId} messageId=${opts.messageId}`,
    );
    let attempt = 0;
    const res = await withSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ emoji_code: opts.emoji }),
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          this.logger.info?.(
            `[cliq] react add ok: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt}`,
          );
        } else {
          this.logger.warn?.(
            `[cliq] react add non-2xx: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt} body=${truncateForLog(body)}`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      this.retryOptions,
    );
    return res.status >= 200 && res.status < 300;
  }

  /**
   * Remove a reaction (emoji) from a chat message via the Cliq reactions
   * API: `DELETE /api/v2/chats/{chatId}/messages/{messageId}/reactions` with
   * body `{ emoji_code }`. Like `addMessageReaction`, this requires the
   * `ZohoCliq.messageactions.CREATE` scope (the delete endpoint reuses the
   * CREATE scope per the Cliq REST docs) and a user-context refresh token.
   * Returns `true` on 2xx.
   */
  async removeMessageReaction(opts: {
    chatId: string;
    messageId: string;
    emoji: string;
  }): Promise<boolean> {
    const token = await this.resolveOutboundToken(
      "ZohoCliq.messageactions.CREATE",
      true,
    );
    const url = `${this.apiBase}/api/v2/chats/${encodeURIComponent(opts.chatId)}/messages/${encodeURIComponent(opts.messageId)}/reactions`;
    this.logger.info?.(
      `[cliq] react remove: chatId=${opts.chatId} messageId=${opts.messageId}`,
    );
    let attempt = 0;
    const res = await withSendRetry(
      async () => {
        attempt++;
        const r = await fetch(url, {
          method: "DELETE",
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ emoji_code: opts.emoji }),
        });
        const body = await r.text().catch(() => "");
        if (r.ok) {
          this.logger.info?.(
            `[cliq] react remove ok: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt}`,
          );
        } else {
          this.logger.warn?.(
            `[cliq] react remove non-2xx: status=${r.status} chatId=${opts.chatId} messageId=${opts.messageId} attempt=${attempt} body=${truncateForLog(body)}`,
          );
        }
        return { status: r.status, body, headers: r.headers };
      },
      this.retryOptions,
    );
    return res.status >= 200 && res.status < 300;
  }

  /**
   * Native v3 chat activity (issue #178):
   * `POST /api/v3/chats/{chatId}/activities` with `{"action":"typing"}` or
   * `{"action":"text_cleared"}`. Success is empty HTTP 204. Requires
   * `ZohoCliq.Chats.UPDATE` on a user-context refresh token. A user id is
   * not a chat id (`chat_access_denied` / 403). HTTP 204 is API acceptance
   * only — Cliq client UI visibility is unconfirmed. Single-shot (no retry):
   * activities are limited to 100 req/min/user and exceeding that can lock
   * the caller for up to 50 minutes. Throws {@link CliqSendError} on
   * non-2xx so the heartbeat adapter can stop on 429 without delaying the
   * agent turn.
   */
  async sendChatActivity(opts: {
    chatId: string;
    action: "typing" | "text_cleared";
  }): Promise<void> {
    const token = await this.resolveOutboundToken(
      "ZohoCliq.Chats.UPDATE",
      true,
    );
    const url = `${this.apiBase}/api/v3/chats/${encodeURIComponent(opts.chatId)}/activities`;
    this.logger.info?.(
      `[cliq] activity: chatId=${opts.chatId} action=${opts.action}`,
    );
    const r = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Zoho-oauthtoken ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: opts.action }),
    });
    const body = await r.text().catch(() => "");
    if (r.ok) {
      this.logger.info?.(
        `[cliq] activity ok: status=${r.status} chatId=${opts.chatId} action=${opts.action}`,
      );
      return;
    }
    this.logger.warn?.(
      `[cliq] activity non-2xx: status=${r.status} chatId=${opts.chatId} action=${opts.action} body=${truncateForLog(body)}`,
    );
    const kind = classifyCliqSendResponse({
      status: r.status,
      body,
      headers: r.headers,
    }) ?? "fatal";
    throw new CliqSendError(
      kind,
      r.status,
      body,
      parseRetryAfterMs(r.headers.get("retry-after")),
    );
  }

  /**
   * Fetch an authenticated JSON document from the Cliq REST API. Used by the
   * directory listing endpoints (`/api/v2/users`, `/api/v2/channels`) which
   * are read-only GETs scoped to `ZohoCliq.Users.READ` / `ZohoCliq.Channels.READ`.
   * Throws on a non-2xx with the response body for diagnostics.
   *
   * v3 dead end: v3 has no org-user / channel directory (`GET /api/v3/chats`
   * returns only chats the bot already has, a semantic change), so these paths
   * stay on `/api/v2/...` indefinitely regardless of `apiVersion` — locked by
   * a regression test in `src/directory.test.ts`.
   */
  private async getJson(path: string, scope: string, assertReadCurrent?: ChannelReadAssertion): Promise<unknown> {
    const token = await this.getAccessToken(scope, assertReadCurrent);
    const url = `${this.apiBase}${path}`;
    assertReadCurrent?.();
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`cliq: GET ${path} failed (${res.status}): ${body}`);
    }
    const data: unknown = await res.json();
    // Late-response fence: the captured check throws when host read authority
    // was revoked while the provider response was in flight.
    assertReadCurrent?.();
    return data;
  }

  private async writeBotJson(
    path: string,
    method: "POST" | "PATCH",
    body: unknown,
    scope = "ZohoCliq.Bots.UPDATE",
  ): Promise<{ ok: true; data: unknown } | { ok: false; code: string; status?: number }> {
    let token: string;
    try {
      token = await this.getAccessToken(scope);
    } catch {
      return { ok: false, code: "missing_scope" };
    }
    let response: Response;
    try {
      response = await fetch(`${this.apiBase}${path}`, {
        method,
        headers: {
          Authorization: `Zoho-oauthtoken ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      return { ok: false, code: "transport" };
    }
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.ok) return { ok: true, data };
    const returnedCode =
      data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string"
        ? (data as { code: string }).code
        : "";
    const code =
      response.status === 401 || returnedCode.toLowerCase().includes("scope")
        ? "missing_scope"
        : returnedCode || (response.status === 403 ? "missing_scope" : "http_error");
    return { ok: false, code, status: response.status };
  }

  private async readBotJson(path: string): Promise<unknown | CliqBotReadFailure> {
    let token: string;
    try {
      token = await this.getAccessToken("ZohoCliq.Bots.READ");
    } catch {
      return {
        kind: "missing_scope",
        detail: "could not mint a ZohoCliq.Bots.READ access token",
      };
    }
    let res: Response;
    try {
      res = await fetch(`${this.apiBase}${path}`, {
        method: "GET",
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
    } catch {
      return { kind: "transport", detail: "the bot read failed at the transport layer" };
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (res.ok) return data;
    const code =
      data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string"
        ? (data as { code: string }).code.toLowerCase()
        : "";
    if (code.includes("scope") || res.status === 401) {
      return {
        kind: "missing_scope",
        detail: `Zoho refused the bot read with HTTP ${res.status}; verify ZohoCliq.Bots.READ consent`,
        status: res.status,
      };
    }
    if (res.status === 403) {
      return {
        kind: "forbidden",
        detail: "Zoho refused the read; bot subscribers are limited to the bot creator or an organization administrator",
        status: res.status,
      };
    }
    if (res.status === 404 && code.includes("request_url_invalid")) {
      return {
        kind: "url_invalid",
        detail: "Zoho rejected the bot address; bot metadata routes require the internal b-… id",
        status: res.status,
      };
    }
    if (res.status === 404 || code.includes("bot_not_found")) {
      return { kind: "not_found", detail: "Zoho reported that the bot was not found", status: res.status };
    }
    return { kind: "http", detail: `Zoho answered HTTP ${res.status}`, status: res.status };
  }

  /**
   * Create an organization-scoped bot via `POST /api/v3/bots`.
   * Zoho derives `unique_name` from `name` and rejects both `unique_name` and
   * `type` as `extra_key_found`. Set `channel_participation` afterward with
   * `updateBotChannelParticipation`.
   */
  async createBot(name: string): Promise<
    | { ok: true; bot: CliqBotRecord }
    | { ok: false; code: string; status?: number }
  > {
    return this.writeBotJson("/api/v3/bots", "POST", {
      name,
      scope: "organization",
      description: "OpenClaw channel bot",
    }, "ZohoCliq.Bots.CREATE").then((result) => {
      if (!result.ok) return result;
      const value = result.data as { data?: unknown } | unknown;
      const bot = (value && typeof value === "object" && !Array.isArray(value) && "data" in value)
        ? (value as { data: unknown }).data
        : value;
      return bot && typeof bot === "object" && !Array.isArray(bot)
        ? { ok: true as const, bot: bot as CliqBotRecord }
        : { ok: false as const, code: "invalid_response" };
    });
  }

  async updateBotChannelParticipation(
    botId: string,
    participation: readonly string[] = CLIQ_DEFAULT_CHANNEL_PARTICIPATION,
  ): Promise<{ ok: boolean; code?: string; status?: number }> {
    const result = await this.writeBotJson(
      `/api/v3/bots/${encodeURIComponent(botId)}`,
      "PATCH",
      { channel_participation: [...participation] },
      "ZohoCliq.Bots.UPDATE",
    );
    return result.ok ? { ok: true } : result;
  }

  async createBotHandler(
    botId: string,
    handlerType: string,
    script: string,
  ): Promise<{ ok: boolean; code?: string; status?: number }> {
    const result = await this.writeBotJson(
      `/api/v3/bots/${encodeURIComponent(botId)}/handlers`,
      "POST",
      { type: handlerType, script },
    );
    return result.ok ? { ok: true } : result;
  }

  async updateBotHandler(
    botId: string,
    handlerType: string,
    script: string,
  ): Promise<{ ok: boolean; code?: string; status?: number }> {
    const result = await this.writeBotJson(
      `/api/v3/bots/${encodeURIComponent(botId)}/handlers/${encodeURIComponent(handlerType)}`,
      "PATCH",
      { script },
    );
    return result.ok ? { ok: true } : result;
  }

  async listBots(maxItems = 5_000): Promise<CliqBotRecord[] | CliqBotReadFailure> {
    const records: CliqBotRecord[] = [];
    let nextToken: string | undefined;
    while (records.length < maxItems) {
      const limit = Math.min(50, maxItems - records.length);
      const query = new URLSearchParams({ limit: String(limit) });
      if (nextToken) query.set("next_token", nextToken);
      const data = await this.readBotJson(`/api/v3/bots?${query.toString()}`);
      if (isCliqBotReadFailure(data)) return data;
      const envelope = data as { data?: unknown; next_token?: unknown } | null;
      const page = Array.isArray(envelope?.data)
        ? (envelope.data as CliqBotRecord[])
        : Array.isArray(data)
          ? (data as CliqBotRecord[])
          : [];
      records.push(...page.slice(0, maxItems - records.length));
      nextToken = typeof envelope?.next_token === "string" ? envelope.next_token : undefined;
      if (!nextToken) return records;
    }
    return {
      kind: "http",
      detail: "the bot listing did not complete before the diagnostic item limit",
    };
  }

  async getBot(botId: string): Promise<CliqBotRecord | CliqBotReadFailure> {
    const data = await this.readBotJson(`/api/v3/bots/${encodeURIComponent(botId)}`);
    if (isCliqBotReadFailure(data)) return data;
    const record = (data as { data?: unknown } | null)?.data ?? data;
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      return { kind: "http", detail: "the bot response carried no bot record" };
    }
    return record as CliqBotRecord;
  }

  async listBotSubscribers(
    botIdOrUniqueName: string,
    maxItems = 5_000,
  ): Promise<CliqBotSubscriberPage | CliqBotReadFailure> {
    const subscribers: CliqBotSubscriberRecord[] = [];
    let nextToken: string | undefined;
    while (subscribers.length < maxItems) {
      const limit = Math.min(100, maxItems - subscribers.length);
      const query = new URLSearchParams({ limit: String(limit) });
      if (nextToken) query.set("next_token", nextToken);
      const data = await this.readBotJson(
        `/api/v3/bots/${encodeURIComponent(botIdOrUniqueName)}/subscribers?${query.toString()}`,
      );
      if (isCliqBotReadFailure(data)) return data;
      const envelope = data as { data?: unknown; next_token?: unknown } | null;
      const page = Array.isArray(envelope?.data)
        ? (envelope.data as CliqBotSubscriberRecord[])
        : [];
      subscribers.push(...page.slice(0, maxItems - subscribers.length));
      nextToken = typeof envelope?.next_token === "string" ? envelope.next_token : undefined;
      if (!nextToken) return { subscribers, complete: true };
    }
    return { subscribers, complete: nextToken === undefined };
  }

  /**
   * Read one bot handler back from `GET /api/v3/bots/{botId}/handlers/{type}`
   * (issue #124). The response carries the raw Deluge body on `data.script`.
   *
   * The body is a live credential — it contains the webhook secret Zoho
   * actually signs with (#113) — so it is returned to the caller for
   * fingerprint comparison and is never logged, never embedded in an error
   * message, and never surfaced in a diagnostic report. A failure is reduced
   * to its HTTP status so an error body (which can echo request content)
   * cannot leak either. The stable error code is preserved separately so
   * diagnostics can distinguish an unprovisioned handler from a missing
   * `Bots.READ` consent without surfacing the raw response.
   */
  async readBotHandlerScript(
    handlerType: string,
    internalBotId = this.botId,
  ): Promise<{
    script?: string;
    error?: string;
    errorCode?: string;
    errorStatus?: number;
  }> {
    const path = `/api/v3/bots/${encodeURIComponent(internalBotId)}/handlers/${encodeURIComponent(handlerType)}`;
    let token: string;
    try {
      token = await this.getAccessToken("ZohoCliq.Bots.READ");
    } catch {
      return { error: "could not mint a ZohoCliq.Bots.READ access token", errorCode: "missing_scope" };
    }
    let res: { ok: boolean; status: number; json: () => Promise<unknown> };
    try {
      res = await fetch(`${this.apiBase}${path}`, {
        method: "GET",
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
      });
    } catch {
      return { error: `the request to read the ${handlerType} failed at the transport layer` };
    }
    if (!res.ok) {
      let code: string | undefined;
      try {
        const data = await res.json();
        const value = data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string"
          ? (data as { code: string }).code
          : undefined;
        code = value?.toLowerCase();
      } catch {
        // The reduced error below deliberately omits any response body.
      }
      return {
        error:
          res.status === 401 || res.status === 403
            ? `Zoho refused the read with HTTP ${res.status} — the token is probably missing the ZohoCliq.Bots.READ scope`
            : `Zoho answered HTTP ${res.status}`,
        errorCode: code,
        errorStatus: res.status,
      };
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return { error: "the response was not valid JSON" };
    }
    const record = data as { data?: { script?: unknown }; script?: unknown } | null;
    const body = record?.data?.script ?? record?.script;
    if (typeof body !== "string" || body.length === 0) {
      return { error: "the response carried no handler body" };
    }
    return { script: body };
  }

  /**
   * List Zoho Cliq users (organization peers) for the directory. Paginates
   * via the `next_token` cursor the v2 response carries (v2 used `next_token`
   * as one of its six pagination tokens; v3 standardized on it) — so the
   * directory is forward-compatible with v3's model even though the `/users`
   * path stays v2 (v3 has no org-directory equivalent).
   *
   * The request carries only the documented query params: `limit` (max 100)
   * and, on a follow-up page, `next_token`. The v2 directory endpoints have
   * no offset parameter and reject any extra key with HTTP 400
   * `extra_param_found` (issue #146), so cursor-less responses end the walk
   * instead of retrying with an offset. Pages are fetched up to `maxItems`.
   * The raw record is kept on `raw` for callers that need extra fields. Never
   * throws on a malformed record — it is skipped.
   */
  async listUsers(maxItems = 500): Promise<CliqDirectoryEntry[]> {
    const recs = await paginateList<CliqUserRecord>(
      async ({ nextToken, limit }) => {
        const path = `/api/v2/users?${buildDirectoryQuery(limit, nextToken)}`;
        const json = (await this.getJson(path, "ZohoCliq.Users.READ")) as {
          users?: CliqUserRecord[];
          data?: CliqUserRecord[];
          has_more?: unknown;
          url?: unknown;
          next_token?: string;
        } | CliqUserRecord[];
        // Both legacy (`{ users: [...] }`) and live (`{ data: [...], has_more, url }`)
        // envelopes unwrap to the same record list — see readDirectoryPageItems
        // for the full shape list (issue #299).
        const items = readDirectoryPageItems<CliqUserRecord>(json, "users");
        const token =
          !Array.isArray(json) && typeof json?.next_token === "string"
            ? json.next_token
            : undefined;
        return { items, nextToken: token };
      },
      { maxItems, pageSize: CLIQ_DIRECTORY_MAX_PAGE_SIZE, cursorOnly: true },
    );
    const entries: CliqDirectoryEntry[] = [];
    for (const rec of recs) {
      const id = readCliqUserId(rec);
      if (!id) continue;
      entries.push({
        kind: "user",
        id,
        name: readCliqUserName(rec),
        raw: rec,
      });
    }
    return entries;
  }

  /**
   * List Zoho Cliq channels (group chats the bot/user can see) for the
   * directory. Paginates like `listUsers`: `limit` (max 100) plus the
   * `next_token` cursor only, never an offset param the v2 endpoint rejects
   * (issue #146). Channel ids become directory entries of kind `group`;
   * `unique_name` (when present) is exposed as the `handle` so routing can
   * target either `cliq:chat:<id>` or `cliq:channel:<unique_name>`.
   */
  async listChannels(maxItems = 500): Promise<CliqDirectoryEntry[]> {
    const recs = await paginateList<CliqChannelRecord>(
      async ({ nextToken, limit }) => {
        const path = `/api/v2/channels?${buildDirectoryQuery(limit, nextToken)}`;
        const json = (await this.getJson(path, "ZohoCliq.Channels.READ")) as {
          channels?: CliqChannelRecord[];
          data?: CliqChannelRecord[];
          has_more?: unknown;
          url?: unknown;
          next_token?: string;
        } | CliqChannelRecord[];
        // Symmetric with listUsers: accept the documented `{ channels: [...] }`
        // envelope AND the `{ data: [...] }` shape a live deployment serves.
        const items = readDirectoryPageItems<CliqChannelRecord>(json, "channels");
        const token =
          !Array.isArray(json) && typeof json?.next_token === "string"
            ? json.next_token
            : undefined;
        return { items, nextToken: token };
      },
      { maxItems, pageSize: CLIQ_DIRECTORY_MAX_PAGE_SIZE, cursorOnly: true },
    );
    const entries: CliqDirectoryEntry[] = [];
    for (const rec of recs) {
      const id = readCliqChannelId(rec);
      if (!id) continue;
      entries.push({
        kind: "group",
        id,
        name: readCliqChannelName(rec),
        handle: rec.unique_name ?? undefined,
        raw: rec,
      });
    }
    return entries;
  }
}
