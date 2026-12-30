import {
  resolveInboundMentionDecision,
  type InboundMentionDecision,
  type InboundMentionFacts,
  type InboundImplicitMentionKind,
} from "openclaw/plugin-sdk/channel-inbound";
import type { bindIngressLifecycleToReplyOptions, ChannelIngressQueue } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import type { IncomingMessage } from "node:http";
import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import { getSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import type { CliqClient, ResolvedCliqAccount } from "./client.js";
import {
  DEFAULT_CLIQ_CONFIRM_TEXT,
  DEFAULT_CLIQ_CANCELLED_TEXT,
  DEFAULT_CLIQ_STREAMING_MIN_EDIT_INTERVAL_MS,
  hasExplicitCliqAllowFrom,
  resolveCliqApiVersion,
} from "./client.js";
import { stripCliqMentions } from "./mentions.js";
import { isCliqSelfMessage, resolveCliqOwnBotIdentities } from "./self-message.js";
import { isCliqSenderAllowed, isCliqSenderApproved } from "./admission.js";
import { resolveCliqClient } from "./runtime-api.js";
import { isCliqChatId, rememberCliqChatId } from "./heartbeat.js";
import { observeCliqOutboundSends } from "./activity.js";
import {
  clearLiveEditProgressDraft,
  createLiveEditDeliver,
  deleteLiveEditProgressDraft,
  deletePlaceholderDraft,
  editStatusCardPhase,
  getLiveEditPlaceholderConsumed,
  getLiveEditProgressDraftActive,
} from "./live-edit.js";
import {
  formatCliqDeliveryFailure,
  formatCliqHistoryReadFailure,
  formatCliqInboundSkip,
  isCliqHistoryReadErrorKind,
} from "./inbound-outcome.js";
import {
  extractCliqMessageDetailsDiagnostics,
  formatCliqInboundEventDiag,
  resolveCliqAckReactionDecision,
  type CliqAckReactionClass,
  type CliqAckReactionOutcome,
  type CliqHistoryIdDiagnostics,
  type CliqMessageDetailsDiagnostics,
  type CliqNativeMessageIdSource,
} from "./inbound-diagnostics.js";
import {
  normalizeCliqNativeMessageId,
  parseCliqEpochMs,
  resolveCliqNativeMessageIdFromHistory,
} from "./inbound-history-id.js";
import { recordCliqInboundIdObservation } from "./inbound-id-store.js";
import { updateCliqCaptureNativeMessageIdSource } from "./inbound-payload-capture.js";
import { getCliqDefaultLogger } from "./logger.js";
import { renderCliqProgressDraftText } from "./progress-render.js";
import { startThinkingAnimation, type ThinkingAnimation } from "./thinking-animate.js";
import { createCliqProgressDraftController } from "./progress-draft.js";
import { readInboundProcessedOutcome } from "./sdk-compat.js";
import {
  beginCliqActiveConversationTurn,
  beginCliqContentTurn,
  beginCliqInFlightEventTurn,
  type CliqActiveConversationTurn,
} from "./dedupe.js";
import {
  isSensitiveInbound,
  buildConfirmCardButtons,
  parseCliqConfirmAction,
} from "./confirm-gate.js";
import { parseCliqPairingApprovalAction } from "./pairing.js";
import {
  isCliqAbortIntent,
  cliqAbortCtxFields,
} from "./abort.js";
import {
  isCliqMediaPlaceholderText,
  isCliqNameOnlyFilePlaceholder,
  prepareInboundMedia,
  resolveCliqCaptionFromHistory,
  resolveInboundAttachmentFileIds,
  type CliqInboundAttachment,
  type CliqInboundMediaFacts,
} from "./inbound-media.js";
import { normalizeCliqAttachments } from "./attachment-normalization.js";
import {
  parseCliqReplyToContext,
  resolveCliqReplyToContext,
  recoverCliqInboundContextFromHistory,
  mergeCliqReplyToContexts,
  reportCliqHistoryReadError,
  formatCliqReplyToBlock,
  type CliqReplyToContext,
} from "./inbound-quote.js";
import {
  hasCliqForwardMarker,
  parseCliqForwardContext,
  resolveCliqForwardContext,
  formatCliqForwardBlock,
  type CliqForwardContext,
} from "./inbound-forward.js";
import {
  isCliqFormPayload,
  parseCliqFormSubmission,
  type CliqFormSubmission,
} from "./forms.js";
import { parseCliqFormResponse } from "./forms-render.js";
import {
  type CliqHandlerSchemaCompatibility,
  classifyCliqHandlerSchema,
} from "./handler-schema.js";

/**
 * Canonical turn-adoption lifecycle handed from the durable ingress monitor
 * into the reply options. `TurnAdoptionLifecycle` itself is not exported by
 * any `openclaw/plugin-sdk/*` subpath, so — exactly like the bundled LINE
 * channel — the type is reached through the public
 * `bindIngressLifecycleToReplyOptions` return type.
 */
export type CliqTurnAdoptionLifecycle = ReturnType<
  typeof bindIngressLifecycleToReplyOptions
>["turnAdoptionLifecycle"];

/**
 * Minimal slice of `api.runtime` that the inbound dispatch path needs. Kept
 * narrow so the webhook handler can be unit-tested with a small mock and so
 * we don't import the full (large) PluginRuntime type.
 */
export interface CliqRuntime {
  channel: {
    routing: {
      resolveAgentRoute: (params: {
        cfg: OpenClawConfig;
        channel: string;
        accountId?: string;
        peer: { kind: "dm" | "group"; id: string };
      }) => { agentId: string; sessionKey: string; accountId?: string };
    };
    session: {
      resolveStorePath: (
        store: unknown,
        params: { agentId: string },
      ) => string;
      readSessionUpdatedAt?: (params: {
        storePath: string;
        sessionKey: string;
      }) => number | undefined;
      recordInboundSession: (params: unknown) => unknown | Promise<unknown>;
    };
    reply: {
      resolveEnvelopeFormatOptions: (cfg: OpenClawConfig) => unknown;
      formatAgentEnvelope: (params: Record<string, unknown>) => string;
      finalizeInboundContext: (fields: Record<string, unknown>) => unknown;
      dispatchReplyWithBufferedBlockDispatcher: (params: {
        ctx: unknown;
        cfg: OpenClawConfig;
        dispatcherOptions: {
          deliver: (payload: { text?: string; mediaUrl?: string; mediaUrls?: string[]; channelData?: unknown }) => Promise<void>;
          onError: (err: unknown, info: { kind: string }) => void;
        };
      }) => Promise<unknown>;
    };
    inbound: {
      run: (params: {
        channel: string;
        accountId?: string;
        raw: unknown;
        adapter: {
          ingest: (raw: ParsedCliqInbound) => unknown;
          resolveTurn: (
            input: unknown,
            eventClass: unknown,
            preflight: unknown,
          ) => unknown;
        };
      }) => Promise<unknown>;
    };
    pairing: {
      buildPairingReply: (params: {
        channel: string;
        idLine: string;
        code: string;
      }) => string;
      upsertPairingRequest: (params: {
        channel: string;
        id: string | number;
        accountId: string;
        meta?: Record<string, string | undefined | null>;
        env?: NodeJS.ProcessEnv;
      }) => Promise<{ code: string; created: boolean }>;
      readAllowFromStore?: (params: {
        channel: string;
        accountId: string;
        env?: NodeJS.ProcessEnv;
      }) => Promise<string[]>;
    };
  };
  /**
   * Durable plugin-state surface (issue #261). `openChannelIngressQueue`
   * is the Core queue opener, mirrored from `PluginRuntime.state` with its
   * real generic signature (no `unknown` cast at the call site). It is
   * optional because older/unauthorized installs do not expose it — the
   * ingress registry degrades to the pre-queue webhook behaviour with one
   * diagnostic instead of crashing.
   */
  state?: {
    openChannelIngressQueue?: <
      TPayload,
      TMetadata = unknown,
      TCompletedMetadata = unknown,
    >(
      options?: { accountId?: string; stateDir?: string },
    ) => ChannelIngressQueue<TPayload, TMetadata, TCompletedMetadata>;
  };
}

/**
 * Shape of the JSON payload the Deluge bot handler POSTs to our webhook.
 *
 * The Deluge mention/message handlers build a Map with `handler`, `message`,
 * `user`, `chat`, optional `eventId`, and (for mentions) `mentions`, then
 * `invokeUrl` it as JSON. Zoho is inconsistent: `message` may be a string or
 * an object with `text`, `chat` may carry channel info under different keys,
 * and a wrapped `params` shape sometimes appears. We tolerate all of these.
 */
interface CliqMessageContent {
  file?: unknown;
  comment?: string;
  thumbnail?: unknown;
  text?: string;
  description?: string;
}

export interface CliqWebhookPayload {
  handler?: string;
  /**
   * Static contract marker posted by generated Deluge handlers (issue #228).
   * Legacy / hand-written handlers omit it; the parser accepts those payloads
   * for compatibility and the route emits a bounded upgrade warning.
   */
  handlerSchema?: string;
  eventId?: string;
  event_id?: string;
  /**
   * Extended message metadata forwarded by v7 Message/Mention handlers
   * (issue #390). Zoho documents `time` and `message.{id,type,text,...}`.
   */
  message_details?:
    | string
    | {
        time?: string | number;
        message?: {
          id?: string;
          text?: string;
          type?: string;
          time?: string | number;
          [key: string]: unknown;
        };
        [key: string]: unknown;
      };
  /** Top-level event timestamp (e.g. Participation handler `data.time`). */
  time?: string | number;
  message?:
    | string
    | {
        text?: string;
        comment?: string;
        id?: string;
        time?: string;
        type?: string;
        message_type?: string;
        rte?: unknown;
        content?: CliqMessageContent | string;
        description?: string;
        reply_to?: string | Record<string, unknown>;
        parent?: Record<string, unknown>;
        parent_message?: Record<string, unknown>;
        quoted?: Record<string, unknown>;
        quoted_message?: Record<string, unknown>;
        reply_to_message?: Record<string, unknown>;
        /** Some Chat-API deliveries mark the message as an edit. */
        revision?: string | number;
        is_edited?: boolean;
        edited?: boolean;
        isEdited?: boolean;
        attachments?: unknown;
        file?: unknown;
      };
  text?: string;
  comment?: string;
  /**
   * Message type fields the webhook may carry when Zoho delivers a Chat-API
   * record instead of a plain `message` string. The parser does NOT guess new
   * Deluge symbols; it only tolerates fields that already arrive and records
   * them as safe, content-free metadata.
   */
  message_type?: string;
  type?: string;
  rte?: string;
  content_type?: string;
  /** Bare string body delivered for some non-text message shapes. */
  description?: string;
  revision?: string | number;
  is_edited?: boolean;
  edited?: boolean;
  isEdited?: boolean;
  content?: CliqMessageContent | string;
  user?: {
    id?: string;
    name?: string;
    first_name?: string;
    last_name?: string;
    email_id?: string;
    email?: string;
    zuid?: string;
    zoho_user_id?: string;
    /**
     * Zoho organization id, when the Deluge handler forwards the full user
     * object. UNTRUSTED: Deluge posts it as ordinary JSON, so it is evidence
     * about the tenant, never proof. See `src/identity.ts`.
     */
    organization_id?: string;
    organizationId?: string;
  };
  chat?: {
    id?: string;
    type?: string;
    chat_type?: string;
    title?: string;
    channel_unique_name?: string;
    channel_id?: string;
    owner?: string;
  };
  channel?: {
    id?: string;
    name?: string;
    unique_name?: string;
  };
  thread?: { id?: string };
  mentions?: Array<{
    id?: string;
    name?: string;
    type?: string;
    start?: number;
    end?: number;
  }>;
  /** Some Deluge handlers forward a bare name or structured file descriptor. */
  file?: unknown;
  /**
   * Defensive: some bot handlers forward an `attachments` array alongside the
   * message object. Legacy JSON handlers can reduce Cliq's Deluge FILE
   * objects to bare names; current handlers add the original files as
   * multipart parts. The parser also tolerates structured ID/URL descriptors.
   */
  attachments?: unknown;
  attachment?: unknown;
  files?: unknown;
  audio?: unknown;
  voice?: unknown;
  /**
   * Cliq platform **Form** submission (Phase 3). When the bot's Form Handler
   * Deluge script forwards a submission to our webhook, the payload carries
   * `handler: "form"` and/or a `values` / `form.values` / `form_data` /
   * `formvalues` object of submitted field values (plus an optional `form.name`
   * / `form_name`). The parser recognizes this before the message-text path
   * and synthesizes an agent-readable body from the field values. See
   * `src/forms.ts`.
   */
  form?: { name?: string; link_name?: string; values?: Record<string, unknown> };
  values?: Record<string, unknown>;
  form_data?: Record<string, unknown>;
  formvalues?: Record<string, unknown>;
  form_name?: string;
  /**
   * Participation Handler payload fields (issue #279).
   *
   * A bot Participation Handler Deluge script forwards `operation` ("message_sent",
   * "bot_added", etc.) and `data` (which holds `message` among other event fields).
   */
  operation?: string;
  data?:
    | string
    | {
        comment?: string;
        message?:
          | string
          | {
              text?: string;
              comment?: string;
              id?: string;
              time?: string;
              type?: string;
              message_type?: string;
              rte?: unknown;
              content?: CliqMessageContent | string;
              description?: string;
              reply_to?: string | Record<string, unknown>;
              parent?: Record<string, unknown>;
              parent_message?: Record<string, unknown>;
              quoted?: Record<string, unknown>;
              quoted_message?: Record<string, unknown>;
              reply_to_message?: Record<string, unknown>;
              revision?: string | number;
              is_edited?: boolean;
              edited?: boolean;
              isEdited?: boolean;
              attachments?: unknown;
              file?: unknown;
            };
        [key: string]: unknown;
      };
  params?: {
    message?: {
      text?: string;
      comment?: string;
      id?: string;
      time?: string;
      content?: CliqMessageContent | string;
      attachments?: unknown;
      file?: unknown;
      reply_to?: string | Record<string, unknown>;
      parent?: Record<string, unknown>;
      parent_message?: Record<string, unknown>;
      quoted?: Record<string, unknown>;
      quoted_message?: Record<string, unknown>;
      reply_to_message?: Record<string, unknown>;
    };
    message_details?: CliqWebhookPayload["message_details"];
    data?: CliqWebhookPayload["data"];
    comment?: string;
    time?: string | number;
    user?: { id?: string; name?: string };
    channel?: { id?: string; name?: string; unique_name?: string };
    chat?: {
      id?: string;
      type?: string;
      chat_type?: string;
      title?: string;
      channel_unique_name?: string;
      channel_id?: string;
    };
    eventId?: string;
    event_id?: string;
    handlerSchema?: string;
    attachments?: unknown;
    attachment?: unknown;
    files?: unknown;
    audio?: unknown;
    voice?: unknown;
    content?: CliqMessageContent | string;
    file?: unknown;
  };
  /**
   * Quote / reply context (issue #49 / #230). A reply's parent message id may
   * be carried on `message.reply_to` (the documented Cliq API shape) or as a
   * sibling parent-message object under `reply_to` / `parent` / `quoted` /
   * `parent_message` / `quoted_message` / `reply_to_message`, either at the
   * payload root or under `message`. The stock generated Deluge handler is
   * deliberately not assumed to expose any of these symbols: it currently
   * forwards a plain `message` string only. See
   * {@link parseCliqReplyToContext} for the tolerated payload forms.
   */
  reply_to?: string | Record<string, unknown>;
  parent?: Record<string, unknown>;
  parent_message?: Record<string, unknown>;
  quoted?: Record<string, unknown>;
  quoted_message?: Record<string, unknown>;
  reply_to_message?: Record<string, unknown>;
  /**
   * Forwarded-message context (issue #223). A forward carries its original
   * body outside the plain `message` string the bot Message handler receives,
   * so without one of these keys the forwarded content never reaches the
   * agent. See {@link parseCliqForwardContext} for the tolerated variants.
   */
  forwarded_message?: unknown;
  forwardedMessage?: unknown;
  forwarded?: unknown;
  forward?: unknown;
  forwarded_content?: unknown;
  original_message?: unknown;
  originalMessage?: unknown;
  is_forwarded?: boolean;
  isForwarded?: boolean;
}

/** Normalized inbound message extracted from a raw Cliq webhook payload. */
export interface ParsedCliqInbound {
  text: string;
  messageId: string;
  timestamp: string;
  senderId: string;
  senderName: string;
  senderEmail?: string;
  organization?: CliqOrganizationIdentity;
  chatId: string;
  channelId?: string;
  channelName?: string;
  channelUniqueName?: string;
  /** True when the message comes from a channel/group context (not a DM). */
  isGroup: boolean;
  /**
   * True for account-scoped directed signals: this bot's Mention handler,
   * form submissions, and button responses. Mentions of other bots in a
   * generic Message/Participation payload stay false here and are compared
   * later against this account via {@link isCliqExplicitBotMention}.
   */
  isMention: boolean;
  /** Ids of users/bots mentioned in the message (best-effort). */
  mentionIds: string[];
  /** Display names of users/bots mentioned in the message (best-effort). */
  mentionNames?: string[];
  /** File attachments (images / files / voice) parsed from the message, if any. */
  attachments: CliqInboundAttachment[];
  /**
   * Safe metadata from an object-form Cliq message. It deliberately contains
   * only protocol labels/identifiers, never rich payload content (card data,
   * coordinates, contacts, thumbnails, or untrusted extra fields).
   */
  messageType?: string;
  richText?: boolean;
  revision?: string;
  /** True only when the received payload explicitly says it is an edit. */
  isEdited?: boolean;
  threadId?: string;
  /**
   * Quote / reply context (issue #49): the message a user replied to or
   * quoted. `messageId` is usually present (Cliq's `reply_to`); `text` /
   * `senderName` / `senderId` are present only when the Deluge handler
   * forwards the parent message object or the dispatcher fetched it via the
   * chat-messages API.
   */
  replyTo?: CliqReplyToContext;
  /**
   * Confirm-gate sentinel parsed from the inbound text (Phase 3). Set when
   * the message was posted by a confirm-card button click (`invoke.bot`):
   *  - `"confirm"` — the user tapped Confirm; the text is the original
   *    gated message, and the turn dispatches the agent with the gate
   *    skipped (no re-prompt loop).
   *  - `"cancel"` — the user tapped Cancel; the turn short-circuits with
   *    `thinking.cancelledText` and NO agent dispatch.
   * `undefined` for a normal inbound message (the gate, if armed, may apply).
   */
  confirmAction?: "confirm" | "cancel";
  /**
   * Form-driven pairing approval (Phase 3, sub-part b): when the inbound
   * text was a pairing approval-card button click (`invoke.bot`), this
   * carries the parsed action (`kind: "approve" | "deny"` + the pairing
   * `code`). The webhook handler short-circuits the dispatch path for a
   * pairing action — it admits the sender via the SDK pairing store (or
   * replies "denied") instead of dispatching the agent. `undefined` for an
   * ordinary message / mention / welcome / form event.
   */
  pairingAction?: { kind: "approve" | "deny"; code: string };
  /**
   * Cliq platform Form submission (Phase 3): when the inbound payload was a
   * Cliq Form submission forwarded by the bot's Form Handler, `formName`
   * carries the form's display name (best-effort) and `formValues` carries the
   * raw submitted field map. The agent-readable body text is the rendering of
   * these values (see `formatCliqFormBody`); the raw structured map is also
   * surfaced on the inbound context as `FormValues` / `FormName` so an agent
   * tool or downstream flow can read it as structured data. Both are
   * `undefined` for an ordinary message / mention / welcome event.
   */
  formName?: string;
  formValues?: Record<string, unknown>;
  /**
   * Forwarded-message context (issue #223): when the user forwarded a message
   * into the chat and the Deluge handler carried the original along, this
   * holds the original author + text so the dispatch path can render it into
   * the agent envelope. `undefined` for an ordinary message.
   */
  forward?: CliqForwardContext;
  /** Generated-handler schema state; never controls admission or parsing. */
  handlerSchema?: CliqHandlerSchemaCompatibility;
  /** Raw marker retained only for the value-safe once-per-version route warning. */
  handlerSchemaVersion?: string;
  /**
   * Native Zoho Cliq message id extracted from forwarded payload fields
   * (`message_details.message.id`, `message.id`, or `data.message.id`).
   * Absent when no native id was present — never an `evt:` or `syn:` id.
   */
  nativeMessageId?: string;
  /** Which payload field yielded `nativeMessageId`, or `"none"`. */
  nativeMessageIdSource?: CliqNativeMessageIdSource;
  /** Value-free presence and top-level key names of `message_details` (issue #392). */
  messageDetailsDiag?: CliqMessageDetailsDiagnostics;
  /** Epoch-ms timestamp from `message_details.time` when present and parseable (issue #398). */
  messageDetailsTimeMs?: number;
  handler: string;
}

export type { CliqNativeMessageIdSource };

interface ExtractedCliqMessage {
  text: string;
  messageId: string;
  time: string;
  type?: string;
  richText: boolean;
  revision?: string;
  isEdited: boolean;
}

const CLIQ_MESSAGE_OBJECT_KEYS = [
  "text",
  "comment",
  "content",
  "attachments",
  "file",
  "description",
  "id",
  "time",
  "message_type",
  "rte",
] as const;

/**
 * Parse a stringified Cliq message object, returning the object or `undefined`
 * when the string is not valid JSON, does not decode to a plain object, or
 * carries none of the known message-object keys (issue #315). Arrays,
 * primitives, and arbitrary user-typed JSON (e.g. a DM containing `{"a":1}`)
 * stay undefined so a deliberately-string message is never rewritten. Only
 * called for strings that already start with "{".
 */
function tryParseStringifiedObject(value: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      CLIQ_MESSAGE_OBJECT_KEYS.some((key) => key in parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON — the caller keeps the original string.
  }
  return undefined;
}

function normalizeInboundLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  // Metadata is never used as an API path, but bounding it keeps the safe
  // context small and makes unknown-type placeholders deterministic.
  if (!normalized || normalized.length > 80) return undefined;
  return /^[a-z0-9][a-z0-9_.:/-]*$/i.test(normalized)
    ? normalized
    : undefined;
}

function normalizeInboundRevision(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const revision = value.trim();
  return revision && revision.length <= 128 ? revision : undefined;
}

function readNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readMessageComment(value: unknown): string {
  const obj = parseJsonObjectIfString(value);
  if (!obj) return "";
  const content = parseJsonObjectIfString(obj.content);
  return readNonEmptyString(content?.comment) || readNonEmptyString(obj.comment);
}

function readCaptionFromPayload(params: {
  payload: CliqWebhookPayload;
  messageObject?: Record<string, unknown>;
  content?: Record<string, unknown>;
  messageContent?: Record<string, unknown>;
  dataObj?: Record<string, unknown>;
  messageDetailsObj?: Record<string, unknown>;
}): string {
  return (
    readNonEmptyString(params.content?.comment) ||
    readNonEmptyString(params.messageContent?.comment) ||
    readNonEmptyString(params.messageObject?.comment) ||
    readNonEmptyString(params.payload.comment) ||
    readNonEmptyString(params.dataObj?.comment) ||
    readMessageComment(params.dataObj?.message) ||
    readMessageComment(params.messageDetailsObj?.message)
  );
}

/**
 * Extract plaintext and identity from the only two evidence-backed payload
 * shapes: a bot handler's string `message`, or an object-form message record.
 * Rich markup itself is preserved as text; no HTML/markdown conversion is
 * attempted because the supplied `rte` shape has no stable webhook contract.
 */
function extractMessageText(
  payload: CliqWebhookPayload,
  messageDetailsObj?: Record<string, unknown>,
): ExtractedCliqMessage {
  let text = "";
  let messageId = "";
  let time = "";
  let type = normalizeInboundLabel(payload.message_type ?? payload.type);
  let richText = Boolean(payload.rte);
  let revision = normalizeInboundRevision(payload.revision);
  let isEdited =
    payload.is_edited === true ||
    payload.edited === true ||
    payload.isEdited === true;
  const messageObject =
    payload.message && typeof payload.message === "object" && !Array.isArray(payload.message)
      ? payload.message
      : undefined;
  if (typeof payload.message === "string") {
    text = payload.message.trim();
  } else if (messageObject) {
    text = messageObject.text?.trim() ?? "";
    messageId = messageObject.id ?? "";
    time = messageObject.time ?? "";
    type = normalizeInboundLabel(messageObject.message_type ?? messageObject.type) ?? type;
    richText = richText || Boolean(messageObject.rte);
    revision = normalizeInboundRevision(messageObject.revision) ?? revision;
    isEdited =
      isEdited ||
      messageObject.is_edited === true ||
      messageObject.edited === true ||
      messageObject.isEdited === true;
  }
  const messageContent = messageObject ? parseJsonObjectIfString(messageObject.content) : undefined;
  if (!text && payload.text) text = payload.text.trim();
  if (!text && typeof payload.description === "string") text = payload.description.trim();
  const content = parseJsonObjectIfString(payload.content) ?? messageContent;
  if (!text) {
    text = readNonEmptyString(content?.text) || readNonEmptyString(content?.description);
  }
  // A file share may carry the caption in `content.comment` (REST / Message
  // Object shape) or directly on `message.comment` (`type: "attachment"`
  // shape used by participation_handler and message_details). Check all
  // documented caption locations so the agent sees what the user said
  // alongside the attachment across every handler.
  if (!text) {
    const dataObj = parseJsonObjectIfString(payload.data);
    text = readCaptionFromPayload({
      payload,
      messageObject,
      content,
      messageContent,
      dataObj,
      messageDetailsObj,
    });
  }
  return { text, messageId, time, type, richText, revision, isEdited };
}

/**
 * Parse file attachments from a Cliq message payload. A `type: "file"` message
 * carries a single file under `content.file.{id,name,type}` with an optional
 * `content.comment` caption; `type: "attachment"` payloads (participation /
 * message_details) carry `file` and `comment` directly on the message object.
 * Some Deluge handlers also forward a bare `file` name string or an
 * `attachments` array; both are tolerated. The `params` wrapper is unwrapped
 * by the caller before this runs.
 *
 * A legacy JSON-only Message handler may deliver only attachment names.
 * Such entries are surfaced with `fileId` unset; the dispatch path attempts a
 * chat-history lookup. Current generated handlers carry the original FILE
 * bytes as multipart parts, and structured ID/URL variants are normalized.
 */
function extractMessageAttachments(
  payload: CliqWebhookPayload,
  messageDetailsObj?: Record<string, unknown>,
): CliqInboundAttachment[] {
  const out: CliqInboundAttachment[] = [];
  const hasStructuredIdentity = (attachment: CliqInboundAttachment): boolean =>
    Boolean(attachment.fileId || attachment.downloadUrl || attachment.bytes);
  const append = (attachments: CliqInboundAttachment[]) => {
    for (const attachment of attachments) {
      const normalizedName = attachment.fileName?.trim();
      const duplicate = out.some(
        (existing) =>
          (attachment.fileId && existing.fileId === attachment.fileId) ||
          (attachment.downloadUrl && existing.downloadUrl === attachment.downloadUrl) ||
          (!hasStructuredIdentity(attachment) &&
            hasStructuredIdentity(existing) &&
            normalizedName &&
            existing.fileName?.trim() === normalizedName),
      );
      if (!duplicate) out.push(attachment);
    }
  };
  const messageObject =
    payload.message && typeof payload.message === "object" && !Array.isArray(payload.message)
      ? payload.message
      : undefined;
  const dataObj = parseJsonObjectIfString(payload.data);
  const dataMessageObj = parseJsonObjectIfString(dataObj?.message);
  const detailsMessageObj = parseJsonObjectIfString(messageDetailsObj?.message);
  const messageContent = messageObject ? parseJsonObjectIfString(messageObject.content) : undefined;
  const dataMessageContent = dataMessageObj ? parseJsonObjectIfString(dataMessageObj.content) : undefined;
  const detailsMessageContent = detailsMessageObj ? parseJsonObjectIfString(detailsMessageObj.content) : undefined;
  const content =
    parseJsonObjectIfString(payload.content) ??
    messageContent ??
    dataMessageContent ??
    detailsMessageContent;
  const caption =
    readCaptionFromPayload({
      payload,
      messageObject,
      content,
      messageContent,
      dataObj,
      messageDetailsObj,
    }) || undefined;
  append(normalizeCliqAttachments(content, caption));
  if (messageContent && messageContent !== content) {
    append(normalizeCliqAttachments(messageContent, caption));
  }
  append(normalizeCliqAttachments(messageObject?.attachments, caption));
  if (typeof messageObject?.file !== "string") {
    append(normalizeCliqAttachments(messageObject?.file, caption));
  }
  // Check structured attachment descriptors on `data.message` and
  // `message_details.message` before bare top-level `attachments` names so
  // Mention handlers (which omit `attachments`) and Message handlers with
  // stringified/name-only top-level arrays keep the full file id + caption.
  if (dataMessageObj) {
    if (dataMessageContent && dataMessageContent !== content) {
      append(normalizeCliqAttachments(dataMessageContent, caption));
    }
    append(normalizeCliqAttachments(dataMessageObj.attachments, caption));
    if (typeof dataMessageObj.file !== "string") {
      append(normalizeCliqAttachments(dataMessageObj.file, caption));
    }
  }
  if (detailsMessageObj) {
    if (detailsMessageContent && detailsMessageContent !== content) {
      append(normalizeCliqAttachments(detailsMessageContent, caption));
    }
    append(normalizeCliqAttachments(detailsMessageObj.attachments, caption));
    if (typeof detailsMessageObj.file !== "string") {
      append(normalizeCliqAttachments(detailsMessageObj.file, caption));
    }
  }
  if (typeof payload.file !== "string") {
    append(normalizeCliqAttachments(payload.file, caption));
  }
  append(normalizeCliqAttachments(payload.attachment, caption));
  append(normalizeCliqAttachments(payload.files, caption));
  append(normalizeCliqAttachments(payload.audio, caption));
  append(normalizeCliqAttachments(payload.voice, caption));
  append(normalizeCliqAttachments(payload.attachments, caption));
  // A bare `file` string is the file name only — no id — so it is not
  // downloadable by itself. We do not synthesize an attachment for it; the
  // text path still surfaces it when it is the only payload field.
  return out;
}

function buildUserName(user: NonNullable<CliqWebhookPayload["user"]>): string {
  return (
    user.name ??
    [user.first_name, user.last_name].filter(Boolean).join(" ") ??
    user.id ??
    "unknown"
  );
}

/**
 * Derive a stable synthetic message id when the Deluge bot handler omits the
 * real `message.id` (issue #84 / #88). A Cliq bot Message handler delivers
 * `message` as a plain string, so `messageId` is empty for image/file
 * messages. Without a stable id the dedupe layer falls back to a composite
 * key but `MessageSid` stays empty, which can trigger "reply session
 * initialization conflicted" on retries (no stable key to serialize
 * concurrent or retried deliveries).
 *
 * The synthetic id is a deterministic SHA-256 hash of sender + chat +
 * attachment names/ids + (optionally) the payload timestamp, prefixed with
 * `syn:` so it is visually distinct from a real Cliq message id. The
 * timestamp is only included when the payload explicitly provides one
 * (`message.time`); when absent, the hash is stable across Cliq
 * redeliveries (which call `new Date().toISOString()` fresh each time).
 * Because identical user messages produce the same synthetic id, the dedupe
 * layer retains `syn:` ids only for the short redelivery window. Prefer a
 * Deluge-minted `eventId` (issue #196) over this content hash whenever the
 * handler forwarded one.
 */
const CLIQ_EVENT_ID_PREFIX = "evt:";

const normalizeNativeMessageId = normalizeCliqNativeMessageId;

function normalizePayloadTime(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    try {
      return new Date(ms).toISOString();
    } catch {
      return String(raw);
    }
  }
  return "";
}

function parseJsonObjectIfString(value: unknown): Record<string, unknown> | undefined {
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

function extractNativeMessageId(params: {
  messageDetails?: Record<string, unknown>;
  topLevelMessage?: unknown;
  dataMessage?: unknown;
}): { id: string; source: CliqNativeMessageIdSource } {
  const detailsMessage = params.messageDetails?.message;
  if (detailsMessage && typeof detailsMessage === "object" && !Array.isArray(detailsMessage)) {
    const id = normalizeNativeMessageId((detailsMessage as Record<string, unknown>).id);
    if (id) return { id, source: "message_details.message.id" };
  }
  if (
    params.topLevelMessage &&
    typeof params.topLevelMessage === "object" &&
    !Array.isArray(params.topLevelMessage)
  ) {
    const id = normalizeNativeMessageId((params.topLevelMessage as Record<string, unknown>).id);
    if (id) return { id, source: "message.id" };
  }
  if (
    params.dataMessage &&
    typeof params.dataMessage === "object" &&
    !Array.isArray(params.dataMessage)
  ) {
    const id = normalizeNativeMessageId((params.dataMessage as Record<string, unknown>).id);
    if (id) return { id, source: "data.message.id" };
  }
  return { id: "", source: "none" };
}

function normalizeCliqEventId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  const value = trimmed.startsWith(CLIQ_EVENT_ID_PREFIX)
    ? trimmed.slice(CLIQ_EVENT_ID_PREFIX.length)
    : trimmed;
  if (!value || value.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(value)) return "";
  return `${CLIQ_EVENT_ID_PREFIX}${value}`;
}

function extractEventId(payload: CliqWebhookPayload): string {
  return normalizeCliqEventId(payload.eventId ?? payload.event_id);
}

function buildSyntheticMessageId(
  senderId: string,
  chatId: string,
  attachments: CliqInboundAttachment[],
  payloadTime: string,
  text: string,
): string {
  const parts = [
    senderId,
    chatId,
    // Only include the timestamp when the payload explicitly provides one
    // (stable across redeliveries). When absent, `new Date().toISOString()`
    // changes on each delivery → omit it so the hash is deterministic.
    ...(payloadTime ? [payloadTime] : []),
    // Include the message text so two DIFFERENT messages from the same sender
    // and chat do not hash to the same id: without it every DM from a user in
    // one chat shared a single constant id.
    text,
    ...attachments.map((a) => a.fileId ?? a.fileName ?? ""),
  ];
  const hash = createHash("sha256").update(parts.join("\0")).digest("hex");
  return `syn:${hash.slice(0, 16)}`;
}

import { createHash } from "node:crypto";
import { resolveCliqOrganizationIdentity, type CliqOrganizationIdentity } from "./identity.js";

/**
 * Parse a raw Cliq webhook payload into a normalized inbound message.
 * Returns null when the payload lacks a sender or an admissible message shape.
 */
export function parseCliqWebhookPayload(
  raw: unknown,
): ParsedCliqInbound | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  let payload = raw as CliqWebhookPayload;
  if (payload.params) {
    payload = {
      ...payload,
      message: payload.params.message ?? payload.message,
      message_details: payload.params.message_details ?? payload.message_details,
      data: payload.params.data ?? payload.data,
      comment: payload.params.comment ?? payload.comment,
      time: payload.params.time ?? payload.time,
      user: payload.params.user ?? payload.user,
      channel: payload.params.channel ?? payload.channel,
      chat: payload.params.chat ?? payload.chat,
      eventId: payload.params.eventId ?? payload.eventId,
      event_id: payload.params.event_id ?? payload.event_id,
      handlerSchema: payload.params.handlerSchema ?? payload.handlerSchema,
      attachments: payload.params.attachments ?? payload.attachments,
      attachment: payload.params.attachment ?? payload.attachment,
      files: payload.params.files ?? payload.files,
      audio: payload.params.audio ?? payload.audio,
      voice: payload.params.voice ?? payload.voice,
      content: payload.params.content ?? payload.content,
      file: payload.params.file ?? payload.file,
    };
  }

  // Stringified-object message normalization (issue #315): a Deluge v6
  // participation_handler can deliver `message`, `data`, or `data.message` as
  // a JSON STRING (e.g. "{\"text\": …}") instead of a Map. Left as a string,
  // the agent receives raw JSON as the body and attachments inside the object
  // (voice notes / images) are dropped. Parse a string that starts with "{"
  // back into an object — independently on the top level and on `data` —
  // before the participation unwrapping below. Non-JSON strings are left untouched.
  if (typeof payload.data === "string" && payload.data.trimStart().startsWith("{")) {
    const parsedData = parseJsonObjectIfString(payload.data);
    if (parsedData !== undefined) {
      payload = { ...payload, data: parsedData as CliqWebhookPayload["data"] };
    }
  }
  if (typeof payload.message === "string" && payload.message.trimStart().startsWith("{")) {
    const parsedMessage = tryParseStringifiedObject(payload.message);
    if (parsedMessage !== undefined) {
      payload = { ...payload, message: parsedMessage as CliqWebhookPayload["message"] };
    }
  }
  if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) {
    const dataMessage = payload.data.message;
    if (typeof dataMessage === "string" && dataMessage.trimStart().startsWith("{")) {
      const parsedDataMessage = tryParseStringifiedObject(dataMessage);
      if (parsedDataMessage !== undefined) {
        payload = {
          ...payload,
          data: {
            ...payload.data,
            message: parsedDataMessage as Extract<
              NonNullable<CliqWebhookPayload["data"]>,
              Record<string, unknown>
            >["message"],
          },
        };
      }
    }
  }

  // Capture the original top-level message and data.message BEFORE
  // participation unwrapping so the native-id source reports accurately.
  const originalTopLevelMessage = payload.message;
  const originalDataMessage =
    payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
      ? payload.data.message
      : undefined;
  const messageDetailsObj = parseJsonObjectIfString(payload.message_details);
  const messageDetailsDiag = extractCliqMessageDetailsDiagnostics(payload.message_details);
  const messageDetailsTimeMs = parseCliqEpochMs(messageDetailsObj?.time);

  // Participation Handler payload unwrapping (issue #279):
  // When Zoho calls the participation_handler, it delivers `operation`
  // (e.g. "message_sent") and `data` (which holds `message` among other fields).
  // If `message` is present on `data`, lift it to payload.message if payload.message is unset.
  if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) {
    const dataMessage = payload.data.message;
    if (dataMessage !== undefined && payload.message === undefined) {
      payload = {
        ...payload,
        message: dataMessage,
      };
    }
  }

  const nativeIdInfo = extractNativeMessageId({
    messageDetails: messageDetailsObj,
    topLevelMessage: originalTopLevelMessage,
    dataMessage: originalDataMessage,
  });
  const extracted = extractMessageText(payload, messageDetailsObj);
  const { text } = extracted;
  const time =
    extracted.time ||
    normalizePayloadTime(messageDetailsObj?.time) ||
    normalizePayloadTime(payload.time) ||
    normalizePayloadTime(
      payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
        ? payload.data.time
        : undefined,
    );
  const messageId = nativeIdInfo.id || normalizeNativeMessageId(extracted.messageId);
  const attachments = extractMessageAttachments(payload, messageDetailsObj);
  // Forwarded-message context (issue #223). A forward carries its original
  // body outside the plain `message` string the bot Message handler receives,
  // so a caption-less forward used to hit the `!bodyText` reject below and
  // disappear without a trace. Parse it before the body is decided so the
  // original text can stand in as the turn body.
  const forward = parseCliqForwardContext(payload);
  const user = payload.user;
  if (!user?.id) return null;
  // Cliq platform Form submission (Phase 3): when the payload is a Form
  // Handler forward (handler="form" or a values object present) and carries
  // no message text, synthesize the agent-readable body from the submitted
  // field values. A form that ALSO carries a message text (rare — a Deluge
  // handler enriching the submission) keeps the text as the body and still
  // surfaces the raw structured `formValues` on the parsed inbound. A form
  // submission is a directed action at the bot, so the parser marks it as
  // an implicit mention (`isMention: true`) below — group form submissions
  // are admitted without a separate @mention.
  const formSubmission: CliqFormSubmission | null = isCliqFormPayload(payload)
    ? parseCliqFormSubmission(payload)
    : null;
  // Agent-rendered form button-click response (Phase 3, sub-part c): a
  // prompt-card button posts a `__cliq_form__ <field>=<value>` sentinel as
  // the message text. Parse it into structured form values so the answer
  // re-enters as a `FormValues` entry on the inbound context (structured
  // params for a tool call) rather than plain text — the same surfacing the
  // platform Form Handler path uses below. Free-text replies to the summary
  // card are NOT sentinel-prefixed and stay ordinary text.
  const formResponse = parseCliqFormResponse(text);
  let bodyText = text;
  if (formResponse.matched) {
    bodyText = formResponse.body;
  } else if (!bodyText && formSubmission) {
    bodyText = formSubmission.body;
  }
  // A forward with no caption of its own: the original text becomes the turn
  // body so the agent has something to act on. The dispatch path still
  // prepends the attribution block, so the agent sees who wrote it and when.
  if (!bodyText && forward?.text) {
    bodyText = forward.text;
  }
  if (!bodyText && attachments.length > 0) {
    const first = attachments[0];
    if (first.fileId || first.downloadUrl || first.bytes) {
      const kind = first.mimeType?.split("/")[0]?.toLowerCase();
      bodyText = kind ? `<media:${kind}>` : "<media>";
    } else {
      // Name-only attachment (bot Message handler `attachments` string — issue
      // #84): no downloadable id yet, so surface the file name to the agent.
      // The kind cannot be derived reliably from a bare name, so prefer
      // `<file: <name>>`; fall back to `<file>` when no name either.
      const name = first.fileName?.trim();
      bodyText = name ? `<file: ${name}>` : "<file>";
    }
  }
  // When the message carries a caption AND a name-only attachment (no file
  // id), surface the file name alongside the caption so the agent sees that
  // the turn is about a file even before the id is resolved (issue #84).
  // Guards on the original caption `text` so a caption-less file (whose body
  // is already `<file: name>`) is not double-prefixed.
  if (
    text &&
    !formResponse.matched &&
    !formSubmission &&
    attachments.some((a) => !a.fileId && !a.downloadUrl && !a.bytes)
  ) {
    const name = attachments.find(
      (a) => !a.fileId && !a.downloadUrl && !a.bytes && a.fileName?.trim(),
    )?.fileName?.trim();
    if (name) {
      bodyText = `<file: ${name}>\n${bodyText}`;
    }
  }
  // A recognized forward that carried no readable text still deserves a turn:
  // the agent can say what it received instead of the message dying silently
  // (issue #223 / #224).
  if (!bodyText && (forward || hasCliqForwardMarker(payload))) {
    bodyText = forward?.senderName
      ? `<forwarded message from ${forward.senderName}>`
      : "<forwarded message>";
  }
  // Cliq documents object-form `type: "text"` and `type: "file"`, but
  // bot handlers normally pass only the plain string. If an authenticated
  // handler does supply another type without usable text/attachment/form
  // content, make it an explicit, deterministic turn rather than returning
  // null. We retain no untrusted object fields: the label is normalized above
  // and is intentionally the sole placeholder metadata.
  if (!bodyText && extracted.type && extracted.type !== "text" && extracted.type !== "file") {
    bodyText = `<cliq ${extracted.type} message>`;
  }
  // A generated Message/Mention handler can carry a deliberate empty text
  // when a user sends a bare mention or a native reply whose content the
  // handler cannot expose (#334). Admit only a recognizable message field,
  // known handler and real routing identities, never an arbitrary empty JSON
  // object. Existing admission, self-message and durable-ack gates still run.
  const emptyMessageField =
    Object.prototype.hasOwnProperty.call(payload, "message") &&
    (payload.message === null ||
      (typeof payload.message === "string" && !payload.message.trim()) ||
      (typeof payload.message === "object" &&
        payload.message !== null &&
        !Array.isArray(payload.message) &&
        ((typeof payload.message.text === "string" && !payload.message.text.trim()) ||
          (payload.message.text === undefined && Boolean(parseCliqReplyToContext(payload))))));
  // An undecodable attachment is not a bare mention. Preserve the existing
  // rejection rather than falsely acknowledging a malformed file delivery.
  const hasUndecodableAttachment = attachments.length === 0 &&
    [payload.attachments, payload.attachment, payload.files, payload.audio, payload.voice, payload.file]
      .some((item) => Array.isArray(item) ? item.length > 0 : item !== undefined && item !== null && item !== "");
  const isTextlessHandlerMessage =
    !bodyText &&
    (payload.handler === "message" || payload.handler === "mention") &&
    emptyMessageField &&
    !hasUndecodableAttachment && extracted.type !== "file" &&
    typeof user.id === "string" && Boolean(user.id.trim()) &&
    typeof payload.chat?.id === "string" && Boolean(payload.chat.id.trim());
  if (!bodyText && !isTextlessHandlerMessage) return null;

  const userName = buildUserName(user);
  const handler = payload.handler ?? "";

  const hasChannelObject = Boolean(
    payload.channel?.id || payload.channel?.unique_name,
  );
  const isChatChannel =
    payload.chat?.type === "channel" || payload.chat?.chat_type === "channel";
  const isGroup =
    hasChannelObject ||
    isChatChannel ||
    Boolean(payload.chat?.channel_unique_name);

  const channelUniqueName =
    payload.chat?.channel_unique_name ??
    payload.channel?.unique_name ??
    payload.channel?.name;
  const channelId = payload.chat?.channel_id ?? payload.channel?.id;
  let channelName = payload.channel?.name;
  if (isChatChannel && !channelName && payload.chat?.title) {
    channelName = payload.chat.title.replace(/^#\s*/, "").trim();
  }
  const chatId = payload.chat?.id ?? channelId ?? "";

  const mentionIds = (payload.mentions ?? [])
    .map((m) => m.id)
    .filter((v): v is string => typeof v === "string" && v.length > 0);
  const mentionNames = (payload.mentions ?? [])
    .map((m) => m.name)
    .filter((v): v is string => typeof v === "string" && v.length > 0);
  // A mention-handler invocation is already scoped by Zoho to THIS bot.
  // A generic Message/Participation payload, however, can list a mention of
  // any other workspace bot. Keep the parser account-neutral and let
  // isCliqExplicitBotMention compare those ids/names with the resolved
  // account; treating every `type: bot` entry as ours made `@Paula` wake Zora.
  const isMention =
    handler.includes("mention") ||
    Boolean(formSubmission) ||
    Boolean(formResponse.matched) ||
    (isGroup && false);

  const replyTo = parseCliqReplyToContext(payload);

  // Confirm-gate sentinel (Phase 3): a confirm-card button click arrives as
  // an ordinary inbound message whose text starts with a sentinel. Strip it
  // and record the action so the dispatch path can skip the gate (confirm)
  // or short-circuit with the cancelled reply (cancel). The recovered text
  // (the original gated message on confirm) becomes the turn body.
  const confirmParsed = parseCliqConfirmAction(bodyText);
  // Form-driven pairing approval (Phase 3, sub-part b): an approval-card
  // button click arrives as an ordinary inbound message whose text starts
  // with a pairing sentinel. Record the action so the webhook handler can
  // short-circuit the dispatch path and admit/deny the sender via the SDK
  // pairing store (no agent turn). The sentinel + code is stripped from the
  // text the agent would otherwise see (there is no agent turn here).
  const pairingParsed = parseCliqPairingApprovalAction(bodyText);
  const finalText =
    pairingParsed.kind ? pairingParsed.text : confirmParsed.text;

  const resolvedTimestamp = time || new Date().toISOString();
  const eventId = extractEventId(payload);
  // Identity order (issue #196): native Cliq `message.id`, then the
  // Deluge-minted per-execution `eventId`, then the content-derived `syn:`
  // fallback for older handlers that never forwarded an event id. Pass the
  // raw payload `time` (not the resolved timestamp) into the content hash so
  // it stays stable across Cliq redeliveries that generate a fresh ISO time.
  const resolvedMessageId =
    messageId ||
    eventId ||
    (attachments.length > 0 || bodyText || isTextlessHandlerMessage
      ? buildSyntheticMessageId(user.id, chatId, attachments, time, bodyText)
      : "");

  return {
    text: finalText,
    messageId: resolvedMessageId,
    timestamp: resolvedTimestamp,
    senderId: user.id,
    senderName: userName,
    senderEmail: user.email_id ?? user.email,
    organization: resolveCliqOrganizationIdentity(payload),
    chatId,
    channelId,
    channelName,
    channelUniqueName,
    isGroup,
    isMention,
    mentionIds,
    mentionNames,
    attachments,
    messageType: extracted.type,
    richText: extracted.richText || undefined,
    revision: extracted.revision,
    isEdited: extracted.isEdited || undefined,
    threadId: payload.thread?.id,
    replyTo,
    confirmAction: confirmParsed.action,
    pairingAction: pairingParsed.kind
      ? { kind: pairingParsed.kind, code: pairingParsed.code }
      : undefined,
    formName: formSubmission?.formName,
    formValues:
      formSubmission?.values ??
      (formResponse.matched && Object.keys(formResponse.formValues).length > 0
        ? formResponse.formValues
        : undefined),
    forward,
    handlerSchema: classifyCliqHandlerSchema(payload.handlerSchema),
    handlerSchemaVersion: payload.handlerSchema,
    nativeMessageId: nativeIdInfo.id || undefined,
    nativeMessageIdSource: nativeIdInfo.source,
    messageDetailsDiag,
    messageDetailsTimeMs,
    handler,
  };
}

/**
 * Explain why {@link parseCliqWebhookPayload} rejected a payload (issue #224).
 *
 * A rejected payload used to leave no trace at all: the webhook answered
 * `400 invalid payload` and logged nothing, so an unsupported message shape
 * (a forward, issue #223) was indistinguishable from "Zoho never called us".
 * That ambiguity cost days of misdiagnosis on a live incident.
 *
 * Returns a short, log-safe reason plus the payload's **top-level key names**
 * — never any value, so no message text, user data, or secret can reach the
 * log through this path. Key names alone are what identify an unknown shape.
 */
export function describeCliqPayloadRejection(raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `payload is not a JSON object (received ${raw === null ? "null" : typeof raw})`;
  }
  const payload = raw as CliqWebhookPayload & Record<string, unknown>;
  const source =
    payload.params && typeof payload.params === "object" && !Array.isArray(payload.params)
      ? { ...(payload as Record<string, unknown>), ...(payload.params as Record<string, unknown>) }
      : (payload as Record<string, unknown>);
  const keys = Object.keys(source).sort().join(",") || "<none>";
  const reason = !(source.user as { id?: string } | undefined)?.id
    ? "no user.id"
    : hasCliqForwardMarker(raw)
      ? "a forwarded message carried no readable text"
      : "no usable message text, attachment, or form values";
  return `${reason}; top-level keys: ${keys}`;
}

/**
 * Build the mention facts that `resolveInboundMentionDecision` consumes.
 * For DMs the bot is always "mentioned" (directed); for groups we require an
 * explicit mention unless the account relaxes that.
 */
export function resolveCliqMentionFacts(
  parsed: ParsedCliqInbound,
  account: ResolvedCliqAccount,
  opts: { isReplyToBot?: boolean; isQuoteOfBot?: boolean } = {},
): InboundMentionFacts {
  if (!parsed.isGroup) {
    return { canDetectMention: true, wasMentioned: true, hasAnyMention: true };
  }
  const mentionsBot = isCliqExplicitBotMention(parsed, account);
  const implicitKinds: InboundImplicitMentionKind[] = [];
  if (opts.isReplyToBot) implicitKinds.push("reply_to_bot");
  if (opts.isQuoteOfBot) implicitKinds.push("quoted_bot");
  return {
    canDetectMention: true,
    wasMentioned: mentionsBot,
    hasAnyMention:
      parsed.isMention ||
      parsed.mentionIds.length > 0 ||
      (parsed.mentionNames?.length ?? 0) > 0,
    implicitMentionKinds: implicitKinds,
  };
}

/**
 * Whether this group turn explicitly addresses THIS configured bot.
 *
 * `parsed.isMention` is reserved for account-scoped signals (this bot's
 * Mention handler, forms and button responses). Mentions forwarded by a
 * generic Message/Participation handler are matched by id OR display name
 * against the bot's own identities, trimmed and case-insensitively. Other
 * bots listed only in `selfSenderIds` are deliberately excluded: their posts
 * are dropped, but `@Paula` must never count as `@Zora`.
 */
export function isCliqExplicitBotMention(
  parsed: Pick<ParsedCliqInbound, "isMention" | "mentionIds" | "mentionNames">,
  account: Pick<ResolvedCliqAccount, "botId" | "botName" | "ownSenderIds">,
): boolean {
  if (parsed.isMention) return true;
  const own = resolveCliqOwnBotIdentities(account);
  if (own.size === 0) return false;
  return [...parsed.mentionIds, ...(parsed.mentionNames ?? [])].some((value) =>
    own.has(value.trim().toLowerCase()),
  );
}

export interface CliqMentionPolicyInput {
  requireMention?: boolean;
  allowTextCommands?: boolean;
  hasControlCommand?: boolean;
  commandAuthorized?: boolean;
  allowImplicitMentionKinds?: readonly InboundImplicitMentionKind[];
}

/**
 * Whether the inbound message is a reply to / quote of a message the bot sent
 * (this bot's own identities: `botId` / `botName` / `ownSenderIds`). Used to mark the turn
 * as an implicit `reply_to_bot` / `quoted_bot` mention so a group reply to the
 * bot is admitted even without a fresh @mention. Returns false when no quote
 * context was parsed or the quoted sender is not a known bot id.
 */
export function isReplyToBot(
  parsed: ParsedCliqInbound,
  account: ResolvedCliqAccount,
): boolean {
  const senderId = parsed.replyTo?.senderId?.trim();
  const senderName = parsed.replyTo?.senderName?.trim();
  if (!senderId && !senderName) return false;
  const botIds = resolveCliqOwnBotIdentities(account);
  if (senderId && botIds.has(senderId.toLowerCase())) return true;
  if (senderName && botIds.has(senderName.toLowerCase())) return true;
  return false;
}

/**
 * System-prompt guidance attached to unmentioned always-on group turns
 * (issue #283). Core's own group chat context does NOT advertise the silent
 * token by default (`silentReply` policy `group` defaults to `disallow`), so
 * an always-on Cliq channel must state the contract itself: a message that
 * is not directed at the bot is consumed with an exact-`NO_REPLY` payload —
 * the same Core contract bundled channels use for ambient/heartbeat silence
 * (`SILENT_REPLY_TOKEN`, suppressed by the reply dispatcher before any
 * `deliver` call). This is guidance, not a custom Cliq keyword.
 */
export const CLIQ_UNMENTIONED_GROUP_PROMPT = [
  "This Zoho Cliq channel is always-on: you also receive channel chatter that is not addressed to you.",
  "If the message is not an actionable request or question directed at this bot, your ENTIRE final answer must be exactly NO_REPLY - no greeting, no sentence, no emoji, no punctuation.",
  "Answer visibly only when the message explicitly @mentions you, replies to one of your messages, or clearly asks you or the team for help or an action.",
].join(" ");

/**
 * Whether this inbound is an unmentioned always-on group turn: a group
 * message that neither explicitly mentions the bot nor is a reply/quote of
 * one of the bot's messages (issue #283). These turns are admitted by
 * `requireMention: false` + the participation handler, are woken on chatter
 * that is not directed at the bot, and therefore get two treatments:
 *
 *  1. No eager thinking placeholder / status card is posted before the
 *     agent runs (the model must be able to complete silently; a placeholder
 *     would force a visible artifact or a failure notice).
 *  2. The {@link CLIQ_UNMENTIONED_GROUP_PROMPT} guidance is attached via the
 *     trusted Core `GroupSystemPrompt` context field so the model can answer
 *     non-actionable chatter with an exact `NO_REPLY`.
 *
 * DMs, explicit @mentions, form/button turns (all marked `isMention`), and
 * implicit `reply_to_bot` / `quoted_bot` turns are directed and keep today's
 * placeholder behavior.
 */
export function isCliqUnmentionedGroupTurn(
  parsed: ParsedCliqInbound,
  account: ResolvedCliqAccount,
): boolean {
  if (!parsed.isGroup) return false;
  if (isCliqExplicitBotMention(parsed, account)) return false;
  // Abort intents and confirm-card callbacks are direct interactions with
  // this bot even when Cliq did not attach an @mention. Keep today's
  // acknowledgement and failure lifecycle for stop intents and confirm
  // callbacks. Slash commands are deliberately NOT listed here (#285): on an
  // always-on channel, unaddressed "/model" chatter from any room member is
  // ambient noise, and authorizing it as a native command would let anyone
  // execute session-level commands without ever addressing the bot.
  const cleanText = stripCliqMentions(parsed.text, account);
  if (isCliqAbortIntent(cleanText, account.botName)) return false;
  if (parsed.confirmAction) return false;
  if (isReplyToBot(parsed, account)) return false;
  return true;
}

/**
 * Whether the thinking placeholder (and progress draft) may be posted for an
 * unmentioned always-on group turn (issue #311).
 *
 * `thinking.unmentioned: "allowlist"` re-admits the placeholder only for a
 * trusted HUMAN sender: on `allowFrom` (incl. `*`), the SDK allow-from
 * store, or pairing-approved. Bot senders never qualify: the full
 * self/ignore set (`botId` / `botName` / `ownSenderIds` / `selfSenderIds`)
 * is checked first and always stays silent (#283 / #285 ping-pong guard).
 * The default `"silent"` keeps today's #283 behavior: nothing is posted for
 * ANY unmentioned turn. Callers keep the benign-silent lifecycle either way:
 * a Core `NO_REPLY` completion deletes a posted placeholder instead of
 * rewriting it to the failure notice.
 */
export function resolveCliqThinkingUnmentioned(
  parsed: Pick<ParsedCliqInbound, "channelUniqueName" | "channelId" | "chatId">,
  account: Pick<ResolvedCliqAccount, "groups" | "thinking">,
): "silent" | "allowlist" {
  const groups = account.groups ?? {};
  const wanted = (
    parsed.channelUniqueName ?? parsed.channelId ?? parsed.chatId ?? ""
  )
    .trim()
    .toLowerCase();
  const entryFor = (key: string): Record<string, unknown> | undefined => {
    const hit = Object.keys(groups).find((k) => k.trim().toLowerCase() === key);
    const value = hit === undefined ? undefined : groups[hit];
    return value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : undefined;
  };
  const override =
    (wanted ? entryFor(wanted)?.thinkingUnmentioned : undefined) ??
    entryFor("*")?.thinkingUnmentioned;
  if (override === "allowlist" || override === "silent") return override;
  return account.thinking?.unmentioned === "allowlist" ? "allowlist" : "silent";
}

export function cliqUnmentionedPlaceholderAdmitted(
  parsed: ParsedCliqInbound,
  account: ResolvedCliqAccount,
  options?: { sdkAllowFrom?: Array<string | number> },
): boolean {
  if (!isCliqUnmentionedGroupTurn(parsed, account)) return false;
  if (resolveCliqThinkingUnmentioned(parsed, account) !== "allowlist") return false;
  // A bot sender never gets a placeholder, regardless of any allowlist hit
  // (a listed other bot stays ambient noise; this bot stays silent).
  if (isCliqSelfMessage(parsed, account).self) return false;
  return (
    isCliqSenderAllowed(parsed.senderId, account.allowFrom) ||
    isCliqSenderAllowed(parsed.senderId, options?.sdkAllowFrom) ||
    isCliqSenderApproved(parsed.senderId, account)
  );
}

/**
 * Whether a lazy live progress draft may be activated for an unmentioned
 * always-on group turn without posting an eager thinking placeholder (#382).
 *
 * Unlike {@link cliqUnmentionedPlaceholderAdmitted} (which re-admits the eager
 * `💭 …` placeholder only under `thinking.unmentioned: "allowlist"`, #311),
 * this enables Core's progress-draft compositor by default for trusted
 * HUMAN senders: on `allowFrom` (incl. `*`), the SDK allow-from store, or
 * pairing-approved. Combined with `deferUntilCommitment: true`, screening
 * stays completely silent — tool calls, non-preamble items, and reasoning
 * alone never post anything. The draft is created only on the first
 * answer-directed commitment event (plan, approval, command output, patch
 * summary, narration, or complete preamble) and is edited in place into the
 * final reply. Bot senders (`botId` / `botName` / `ownSenderIds` /
 * `selfSenderIds`) and unlisted senders never qualify (#283 / #285 ping-pong
 * guard).
 */
export function cliqUnmentionedProgressAdmitted(
  parsed: ParsedCliqInbound,
  account: ResolvedCliqAccount,
  options?: { sdkAllowFrom?: Array<string | number> },
): boolean {
  if (!isCliqUnmentionedGroupTurn(parsed, account)) return false;
  if (isCliqSelfMessage(parsed, account).self) return false;
  return (
    isCliqSenderAllowed(parsed.senderId, account.allowFrom) ||
    isCliqSenderAllowed(parsed.senderId, options?.sdkAllowFrom) ||
    isCliqSenderApproved(parsed.senderId, account)
  );
}

/**
 * Resolve the effective #316 / #406 policy: per-channel `commandUnmentioned`
 * wins, then the `*` entry, then explicit account-level `commands.unmentioned`,
 * then `"allowlist"` when `allowFrom` lists explicit non-wildcard ids (not
 * `"*"`), otherwise `"off"`. Mirrors {@link resolveCliqThinkingUnmentioned}.
 */
export function resolveCliqCommandUnmentioned(
  parsed: Pick<ParsedCliqInbound, "channelUniqueName" | "channelId" | "chatId">,
  account: Pick<ResolvedCliqAccount, "groups" | "commands"> & {
    allowFrom?: ReadonlyArray<string | number>;
  },
): "off" | "allowlist" {
  const groups = account.groups ?? {};
  const wanted = (
    parsed.channelUniqueName ?? parsed.channelId ?? parsed.chatId ?? ""
  )
    .trim()
    .toLowerCase();
  const entryFor = (key: string): Record<string, unknown> | undefined => {
    const hit = Object.keys(groups).find((k) => k.trim().toLowerCase() === key);
    const value = hit === undefined ? undefined : groups[hit];
    return value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : undefined;
  };
  const override =
    (wanted ? entryFor(wanted)?.commandUnmentioned : undefined) ??
    entryFor("*")?.commandUnmentioned;
  if (override === "allowlist" || override === "off") return override;
  if (
    account.commands?.unmentioned === "allowlist" ||
    account.commands?.unmentioned === "off"
  ) {
    return account.commands.unmentioned;
  }
  return hasExplicitCliqAllowFrom(account.allowFrom) ? "allowlist" : "off";
}

/**
 * Whether a native slash command on an UNMENTIONED always-on group turn may be
 * authorized (issues #316, #406).
 *
 * When `commands.unmentioned` is unset, explicit non-wildcard `allowFrom` ids
 * default to `"allowlist"`; empty or wildcard (`*`) `allowFrom` stays `"off"`
 * (#285 guard). Explicit `"off"` (account-level or per-channel
 * `commandUnmentioned`) always disables authorization. `"allowlist"`
 * authorizes it only for a trusted HUMAN sender: on `allowFrom` (incl. `*`),
 * the SDK allow-from store, or pairing-approved. The full self/ignore set
 * (`botId` / `botName` / `ownSenderIds` / `selfSenderIds`) is checked first
 * and is never authorized in any mode, so bot ping-pong protection (#283 /
 * #285) holds.
 */
export function cliqUnmentionedCommandAuthorized(
  parsed: ParsedCliqInbound,
  account: ResolvedCliqAccount,
  options?: { sdkAllowFrom?: Array<string | number> },
): boolean {
  if (resolveCliqCommandUnmentioned(parsed, account) !== "allowlist") return false;
  if (!isCliqUnmentionedGroupTurn(parsed, account)) return false;
  if (isCliqSelfMessage(parsed, account).self) return false;
  return (
    isCliqSenderAllowed(parsed.senderId, account.allowFrom) ||
    isCliqSenderAllowed(parsed.senderId, options?.sdkAllowFrom) ||
    isCliqSenderApproved(parsed.senderId, account)
  );
}

/**
 * Evaluate the inbound mention decision using the shared SDK helper. Returns
 * the decision the webhook handler uses to skip or proceed.
 */
export function resolveCliqMentionDecision(
  parsed: ParsedCliqInbound,
  account: ResolvedCliqAccount,
  policy: CliqMentionPolicyInput = {},
): InboundMentionDecision {
  const facts = resolveCliqMentionFacts(parsed, account, {
    isReplyToBot: isReplyToBot(parsed, account),
    isQuoteOfBot: isReplyToBot(parsed, account),
  });
  return resolveInboundMentionDecision({
    facts,
    policy: {
      isGroup: parsed.isGroup,
      requireMention: policy.requireMention ?? parsed.isGroup,
      allowedImplicitMentionKinds:
        policy.allowImplicitMentionKinds ?? ["reply_to_bot", "quoted_bot"],
      allowTextCommands: policy.allowTextCommands ?? false,
      hasControlCommand: policy.hasControlCommand ?? false,
      commandAuthorized: policy.commandAuthorized ?? false,
    },
  });
}

import {
  readCliqWebhookBody,
  normalizeFormUrlencodedBody,
} from "./inbound-webhook-body.js";

export { normalizeFormUrlencodedBody };

/** Preserve the historical 1 MiB JSON-reader limit for callers and tests. */
export function readJsonBody(
  req: Pick<IncomingMessage, "on" | "removeAllListeners" | "destroy"> & {
    headers?: IncomingMessage["headers"];
  },
  maxBytes = 1024 * 1024,
) {
  return readCliqWebhookBody(req, maxBytes);
}

/**
 * The webhook body reader lives separately from message normalization so it
 * can preserve binary multipart attachments without putting bytes into a
 * JSON-shaped payload. Re-export the historical names for API/test stability.
 */

/**
 * Detect a Cliq / SDK "reply session initialization conflicted" error. This
 * is thrown when an inbound message arrives while a previous turn for the
 * same session is still initializing (a Cliq redelivery during the
 * initialization window — the dedupe claim races the first dispatch). A
 * genuine concurrent-turn conflict is transient; surfacing it to Cliq as a
 * 5xx triggers an immediate retry which trips the same conflict again → a
 * retry storm. The webhook acks these with 200 so Cliq stops retrying (the
 * dedupe layer already serialized the redeliveries).
 */
export function isCliqSessionConflictError(err: unknown): boolean {
  const msg =
    typeof err === "object" && err && "message" in err
      ? String((err as { message?: unknown }).message ?? "")
      : String(err);
  return /reply session initialization conflicted/i.test(msg);
}

export function cliqThinkingAbortSignal(
  accountSignal: AbortSignal | undefined,
  claimSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (accountSignal && claimSignal) return AbortSignal.any([accountSignal, claimSignal]);
  return accountSignal ?? claimSignal;
}

export interface CliqQueuedFollowupBatch {
  originatingChannel?: string;
  payloads?: {
    text?: string;
    mediaUrl?: string;
    mediaUrls?: string[];
    channelData?: unknown;
  }[];
  completion?: { kind?: string };
}

export async function deliverCliqQueuedFollowupBatch(
  batch: CliqQueuedFollowupBatch,
  deliver: (
    payload: {
      text?: string;
      mediaUrl?: string;
      mediaUrls?: string[];
      channelData?: unknown;
    },
    info: { kind: string; final: boolean },
  ) => Promise<void>,
): Promise<void> {
  if (
    batch?.originatingChannel !== undefined &&
    batch.originatingChannel !== "cliq"
  ) return;
  const payloads = Array.isArray(batch?.payloads) ? batch.payloads : [];
  const progress = batch?.completion?.kind === "progress";
  for (const payload of payloads) {
    const text = typeof payload?.text === "string" ? payload.text.trim() : "";
    const hasMedia = Boolean(payload?.mediaUrl || payload?.mediaUrls?.length);
    if (!text && !hasMedia && !payload?.channelData) continue;
    await deliver(
      {
        text: payload?.text,
        mediaUrl: payload?.mediaUrl,
        mediaUrls: payload?.mediaUrls,
        channelData: payload?.channelData,
      },
      progress ? { kind: "block", final: false } : { kind: "final", final: true },
    );
  }
}

/**
 * Decide whether to post an instant ack reaction for this inbound turn,
 * honoring the Cliq-only `channels.cliq.ackReactionScope` override when set,
 * else the global `messages.ackReactionScope` (`all` | `direct` |
 * `group-all` | `group-mentions` | `off` | `none`). When both are unset,
 * defaults to DMs and
 * directed channel turns (mentions / replies to bot), plus unmentioned turns
 * where the placeholder itself was admitted.
 */
export function shouldSendCliqAckReaction(params: {
  scope?: string;
  isDirect: boolean;
  isGroup: boolean;
  effectiveWasMentioned: boolean;
  isReplyToBot: boolean;
  unmentionedPlaceholderAdmitted?: boolean;
}): boolean {
  const raw = typeof params.scope === "string" ? params.scope.trim().toLowerCase() : "";
  if (!raw) {
    return (
      params.isDirect ||
      params.effectiveWasMentioned ||
      params.isReplyToBot ||
      params.unmentionedPlaceholderAdmitted === true
    );
  }
  if (raw === "off" || raw === "none") return false;
  if (raw === "all") return true;
  if (raw === "direct") return params.isDirect;
  if (raw === "group-all") return params.isGroup;
  if (raw === "group-mentions") {
    return params.isGroup && (params.effectiveWasMentioned || params.isReplyToBot);
  }
  return false;
}

/**
 * Dispatch a parsed inbound Cliq message into the OpenClaw inbound pipeline
 * via `runtime.channel.inbound.run`. Builds the normalized turn context from
 * the legacy `runtime.channel.reply.*` + `runtime.channel.routing.*` helpers
 * and hands delivery back to the `CliqClient`.
 */
export async function dispatchCliqInbound(params: {
  runtime: CliqRuntime;
  cfg: OpenClawConfig;
  account: ResolvedCliqAccount;
  parsed: ParsedCliqInbound;
  onError?: (err: unknown, info: { kind: string }) => void;
  /**
   * Durable-ingress adoption lifecycle (issue #261). When present it is
   * threaded into the reply options so the claim the Core monitor holds is
   * completed exactly when the turn is durably adopted (never merely when
   * this function returns). Absent on the pre-queue fallback paths.
   */
  turnAdoptionLifecycle?: CliqTurnAdoptionLifecycle;
  accountAbortSignal?: AbortSignal;
  /**
   * Optional client override (tests). Production callers resolve the client
   * through {@link resolveCliqClient} from the shared registry so the OAuth
   * token cache is reused across requests.
   */
   client?: Pick<
     CliqClient,
     | "sendMessage"
     | "sendCard"
     | "sendMediaMessage"
     | "editMessage"
     | "resolveChannelChatId"
     | "listChatMessages"
     | "deleteMessage"
     | "downloadAttachment"
    > & Partial<Pick<CliqClient, "downloadAttachmentUrl" | "deletePlaceholderCleanup" | "addMessageReaction">>;
}): Promise<void> {
  const { runtime, cfg, account, parsed, onError, turnAdoptionLifecycle, accountAbortSignal } = params;
  const peerKind = parsed.isGroup ? "group" : "dm";
  const peerId = parsed.isGroup
    ? (parsed.channelUniqueName ?? parsed.chatId)
    : `dm:${parsed.senderId}`;

  const route = runtime.channel.routing.resolveAgentRoute({
    cfg,
    channel: "cliq",
    accountId: account.accountId ?? undefined,
    peer: { kind: peerKind, id: peerId },
  });

  // Build the outbound response target. The prefix encodes chat type so the
  // outbound `sendText`/`sendMedia` path (which only sees `ctx.to`) can decide
  // `userids` + /bots/{botId}/message (DM) vs channelsbyname (channel) without
  // a chatType field:
  //   - DM            → `user:<senderId>`    (delivered via `userids`)
  //   - group/channel → `channel:<channelUniqueName>` (preferred — the
  //                     channelsbyname endpoint needs the unique name in the
  //                     URL path), falling back to `chat:<chatId>` when the
  //                     inbound payload carried no unique name (a rare edge
  //                     case where the channel send will likely fail).
  const responseTarget = parsed.isGroup
    ? parsed.channelUniqueName
      ? `channel:${parsed.channelUniqueName}`
      : `chat:${parsed.chatId}`
    : `user:${parsed.senderId}`;
  const fromLabel = parsed.isGroup
    ? (parsed.channelName ?? `channel:${parsed.channelUniqueName}`)
    : (parsed.senderName ?? `user:${parsed.senderId}`);

  const storePath = runtime.channel.session.resolveStorePath(
    (cfg as { session?: { store?: unknown } })?.session?.store,
    { agentId: route.agentId },
  );
  const envelopeOptions = runtime.channel.reply.resolveEnvelopeFormatOptions(cfg);
  const previousTimestamp = runtime.channel.session.readSessionUpdatedAt?.({
    storePath,
    sessionKey: route.sessionKey,
  });
  // Strip the bot @handle from the text the agent sees so the agent doesn't
  // echo it back and so command detection operates on the clean instruction.
  let cleanText = stripCliqMentions(parsed.text, account);
  // Stop / abort intent (issue #51): recognize `stop` / `/stop` / `esc` +
  // common localized equivalents and let the SDK's fast-abort dispatch path
  // cancel the in-flight run for this session + send the "Stopped." reply,
  // instead of queueing another agent turn. We mark the turn as an authorized
  // text command (`CommandSource: "text"` + `CommandAuthorized: true`) so the
  // SDK's abort authorization gate (`resolveCommandSenderAuthorization`)
  // honors it; the SDK re-detects the abort via the shared
  // `isAbortRequestText` and does the actual run cancellation + reply.
  const isAbort = isCliqAbortIntent(cleanText, account.botName);

  // The inbound `From` is the originating conversation id: the sender for
  // DMs, the group for group/channel messages. Setting `From` to
  // `cliq:group:<uniqueName>` for groups lets the runtime's
  // `extractExplicitGroupId` resolve the channel unique name so the `groups`
  // adapter (per-group `requireMention` + tool policy) can look up
  // `channels.cliq.groups` entries. `GroupChannel`/`GroupSubject` carry the
  // display name as a fallback for Deluge payloads that omit the unique name.
  const groupIdForCtx = parsed.isGroup
    ? (parsed.channelUniqueName ?? parsed.chatId)
    : parsed.senderId;
  const fromField = parsed.isGroup
    ? `cliq:group:${groupIdForCtx}`
    : `cliq:${parsed.senderId}`;
  const groupLabel = parsed.isGroup
    ? (parsed.channelName ?? parsed.channelUniqueName ?? parsed.chatId)
    : undefined;

  const client = params.client ?? resolveCliqClient(account);
  // Catch-up is handled by the top-level webhook flow after the live turn.
  // Recovered records re-enter this function with handler="catchup", but never
  // inspect history themselves, so recovery cannot turn into a polling loop.
  const deliverTo = parsed.isGroup
    ? (parsed.channelUniqueName ?? parsed.chatId)
    : parsed.senderId;
  // Only the chat ID of this authenticated inbound group turn may seed its
  // outgoing drafts; a channel id or a DM sender id is not a chat ID.
  const inboundGroupChatId = parsed.isGroup && isCliqChatId(parsed.chatId)
    ? parsed.chatId.trim()
    : undefined;
  rememberCliqChatId({
    accountId: account.accountId,
    chatId: parsed.chatId,
    senderId: parsed.senderId,
    channelUniqueName: parsed.channelUniqueName,
    isGroup: parsed.isGroup,
  });

  // Guard against a concurrent Deluge handler re-execution minting a fresh
  // `evt:` id for the exact same message while turn 1 is still in flight
  // (issue #363). Claimed synchronously before the first await so there is no
  // race window before placeholder send or inbound.run; always released in the
  // outer finally so sequential identical turns (#196/#204) stay independent.
  const inFlightEventTurn =
    !isAbort && parsed.confirmAction !== "cancel"
      ? beginCliqInFlightEventTurn(parsed, account, { cleanText })
      : null;
  if (inFlightEventTurn?.duplicateOfInFlight) {
    getCliqDefaultLogger()?.warn?.(
      formatCliqInboundSkip({
        reason: "inflight",
        messageId: parsed.messageId,
        senderId: parsed.senderId,
        detail: "equivalent_event_inflight",
      }),
    );
    return;
  }

  let activeConversationTurn: CliqActiveConversationTurn | null = null;
  try {

  // Confirm gate — cancel short-circuit (Phase 3). When the inbound message
  // is a Cancel button click (sentinel posted by `invoke.bot`), post the
  // cancelled reply and return WITHOUT dispatching the agent. The user
  // explicitly declined the gated action; no agent turn runs.
  if (parsed.confirmAction === "cancel") {
    try {
      await client.sendMessage({
        to: deliverTo,
        text: account.thinking.cancelledText ?? DEFAULT_CLIQ_CANCELLED_TEXT,
        isDm: !parsed.isGroup,
      });
    } catch (err) {
      onError?.(err, { kind: "confirm-cancel-reply" });
    }
    return;
  }

  // Confirm gate — sensitive action prompt (Phase 3). When the gate is armed
  // (`thinking.mode === "card"` + `thinking.confirm` set) and the cleaned
  // inbound text is sensitive (and this is NOT a confirm re-dispatch or an
  // abort intent), post a `prompt`-theme Message Card with Confirm / Cancel
  // buttons and return WITHOUT dispatching the agent. The user must tap
  // Confirm (which re-posts the original message with a sentinel) to run the
  // action. A failed confirm-card post is swallowed + reported and falls
  // through to a normal dispatch (the gate is a UX guardrail, not a security
  // boundary — the agent's own tool / permission policy still applies).
  if (
    isSensitiveInbound(parsed, account) &&
    !isAbort &&
    parsed.confirmAction !== "confirm"
  ) {
    const buttons = buildConfirmCardButtons({
      botId: account.botId,
      originalText: cleanText,
      confirmLabel: account.thinking.confirmLabel,
      cancelLabel: account.thinking.cancelLabel,
    });
    if (buttons) {
      try {
        await client.sendCard({
          to: deliverTo,
          text: account.thinking.confirmText ?? DEFAULT_CLIQ_CONFIRM_TEXT,
          isDm: !parsed.isGroup,
          theme: "prompt",
          buttons: [buttons.confirm, buttons.cancel],
        });
        return;
      } catch (err) {
        onError?.(err, { kind: "confirm-card-post" });
        // Fall through to a normal dispatch (best-effort gate).
      }
    }
  }

  // Inbound quote / reply context (issue #49): when the message is a reply to
  // or quote of another message, carry the referenced message's id + text +
  // sender into the agent context. The parser already extracted whatever the
  // Deluge handler forwarded (often just the parent message id). When only an
  // id is present and a user-context refresh token is configured (reading chat
  // messages needs a user-consented scope the `client_credentials` grant
  // cannot obtain), best-effort fetch the parent text via the chat-messages
  // list endpoint. A fetch failure degrades to "no quote text" and never
  // breaks the turn. The resolved text is then prepended to the agent envelope
  // body so the agent sees what the user is replying to.
  // The deployed handler forwards neither a parent reference nor a forward
  // marker, so on a real reply/forward `parsed.replyTo` / `parsed.forward` are
  // empty. Cliq stores both on the message itself (`replied_to`,
  // `forward_info`) — verified live 2026-09-07 — reachable only through chat
  // ...opt-in via `channels.cliq.replyContextRecovery`, off by default.
  // The gate is SYNCHRONOUS on purpose: an await on a disabled feature still
  // costs a microtask, which was enough to flip the ackPolicy=immediate
  // ack-vs-dispatch race in the durable-ingest route tests.
  const recoveryEnabled =
    account.replyContextRecovery?.enabled === true && Boolean(account.refreshToken);
  // Issue #412: if an attachment arrived with no caption (synthesized
  // `<media:...>` / `<file:...>` placeholder) and history-read recovery is
  // enabled, best-effort recover the caption from chat history.
  if (
    recoveryEnabled &&
    parsed.handler !== "catchup" &&
    parsed.attachments.length > 0 &&
    isCliqMediaPlaceholderText(cleanText, parsed.attachments)
  ) {
    const recoveredCaption = await resolveCliqCaptionFromHistory({
      client,
      chatId: parsed.chatId || undefined,
      messageId: parsed.nativeMessageId ?? parsed.messageId,
      senderId: parsed.senderId,
      timestamp: parsed.timestamp,
      messageDetailsTimeMs: parsed.messageDetailsTimeMs,
      attachments: parsed.attachments,
      onError,
    });
    if (recoveredCaption) {
      const strippedCaption = stripCliqMentions(recoveredCaption, account).trim();
      if (strippedCaption) {
        cleanText = isCliqNameOnlyFilePlaceholder(cleanText)
          ? `${cleanText}\n${strippedCaption}`
          : strippedCaption;
      }
    }
  }
  const recoveredContext = recoveryEnabled && !parsed.replyTo?.text
    ? await recoverCliqInboundContextFromHistory({
      client,
      chatId: parsed.chatId || undefined,
      text: cleanText,
      senderId: parsed.senderId,
      messageId: parsed.messageId,
      timestamp: parsed.timestamp,
      // History stores the message as Cliq received it (mentions, original
      // whitespace); the live body arrives mention-stripped and collapsed.
      // Normalize both sides identically or the match silently fails.
      normalizeText: (text) => stripCliqMentions(text, account),
      enabled: true,
      onError,
    })
    : undefined;
  // A handler-provided parent id may be combined with a recovered parent
  // only if they identify the same message; otherwise keep the handler id
  // and try the direct parent lookup rather than attach an unrelated quote.
  const replyToBase = mergeCliqReplyToContexts(parsed.replyTo, recoveredContext?.replyTo);
  const replyTo = await resolveCliqReplyToContext(replyToBase, {
    client,
    chatId: parsed.chatId || undefined,
    canReadChatMessages: Boolean(account.refreshToken),
    onError,
  });
  const quoteBlock =
    replyTo && (replyTo.text || replyTo.senderName)
      ? formatCliqReplyToBlock(replyTo)
      : "";
  // Forwarded message (issue #223): prepend the attribution block so the agent
  // sees who wrote the original and when, and can tell a forward apart from
  // the user's own words. When the forward carried no caption the parser
  // already promoted the original text to the body, so guard against
  // rendering it twice.
  // Forward attribution recovery (issue #223).
  //
  // The deployed Deluge handler forwards no forward fields (doctor:
  // `forwarded-message fields: [none]`), so `parsed.forward` is empty on a
  // real forward and the block below would never render. The metadata is
  // recoverable from Cliq's own history, but that is an extra API read, so it
  // must never run for ordinary traffic: gate it on positive evidence that
  // this turn is a forward.
  //
  // Known limitation: a forward that carries its own caption text is
  // indistinguishable from an ordinary message in the handler payload, so it
  // gets no attribution. Closing that gap needs a verified handler field and
  // is tracked in #223 rather than paid for by every message.
  const forwardNeedsLookup =
    !recoveredContext?.forward &&
    (Boolean(parsed.forward) || parsed.messageType === "forwarded" || !cleanText.trim());
  const forward = recoveredContext?.forward ?? (forwardNeedsLookup
    ? await resolveCliqForwardContext(parsed.forward, {
      client,
      chatId: parsed.chatId || undefined,
      // Deluge event ids and content hashes are not Cliq message ids.
      // Never match them against an unrelated history record.
      messageId: /^(?:evt|syn):/.test(parsed.messageId) ? undefined : parsed.messageId,
      text: cleanText,
      canReadChatMessages: Boolean(account.refreshToken),
      onError: (err, info) => reportCliqHistoryReadError(err, info, onError),
    })
    : parsed.forward);
  const forwardBlock =
    forward && (forward.text || forward.senderName)
      ? formatCliqForwardBlock(
          forward.text && forward.text.trim() === cleanText.trim()
            ? { ...forward, text: undefined }
            : forward,
        )
      : "";
  // Never guess a parent from unrelated chat history. If Cliq did not send
  // actionable text, keep any verified quote but explicitly ask for missing
  // context rather than dispatching an empty prompt or silently dropping it.
  const textlessHint = !cleanText && parsed.attachments.length === 0 && !parsed.forward
    ? (quoteBlock
        ? "[The user replied or mentioned the bot without additional text. Ask what they need about the quoted message.]"
        : "[Cliq provided no readable message text. A quoted or forwarded message may be missing. Ask the user to resend the content or explain what they need; do not guess.]")
    : "";
  const bodyText = [quoteBlock, forwardBlock, cleanText, textlessHint]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  const body = runtime.channel.reply.formatAgentEnvelope({
    channel: "Cliq",
    from: fromLabel,
    timestamp: parsed.timestamp ? Date.parse(parsed.timestamp) : undefined,
    previousTimestamp,
    envelope: envelopeOptions,
    body: bodyText,
  });

  // Inbound media (issue #48): when the message carries a file attachment
  // (image / file / voice), download each via the Cliq Files API and write it
  // to a per-turn temp directory, then attach the local paths to the inbound
  // context as `MediaPath`/`MediaUrl`/`MediaType` (+ the plural arrays) so the
  // runtime media-understanding pipeline can hand them to the agent (audio is
  // transcribed by the configured media-understanding provider). A per-file
  // download failure is swallowed + reported via `onError` so the turn still
  // dispatches with whatever attachments did download — a failed fetch never
  // breaks the agent turn. Voice (`audio/*`) entries are marked
  // `transcribed: false`; the runtime handles transcription.
  //
  // Issue #84: a Cliq bot Message handler delivers `attachments` as bare
  // file-name strings (no file id). Before downloading, best-effort resolve
  // the file id via the chat-messages list endpoint (scope `Messages.READ`,
  // refresh-token grant — same constraint as the quote/reply fetch). A failed
  // or no-op resolution degrades to "no media for that attachment" and never
  // breaks the turn; the file name still surfaces in the body.
  let inboundMedia: CliqInboundMediaFacts[] = [];
  if (parsed.attachments.length > 0) {
    const resolvedAttachments = await resolveInboundAttachmentFileIds({
      attachments: parsed.attachments,
      client,
      chatId: parsed.chatId || undefined,
      canReadChatMessages: Boolean(account.refreshToken),
      onError: (err, info) => reportCliqHistoryReadError(err, info, onError),
    });
    const prepared = await prepareInboundMedia({
      attachments: resolvedAttachments,
      client,
      messageId: parsed.messageId || undefined,
      maxBytes: account.media?.maxInboundBytes,
      onError: (err, info) => onError?.(err, { kind: info.kind }),
    });
    inboundMedia = prepared.media;
  }
  const mediaPaths = inboundMedia
    .map((m) => m.path)
    .filter((v): v is string => typeof v === "string" && v.length > 0);
  const mediaTypes = inboundMedia
    .map((m) => m.contentType)
    .filter((v): v is string => typeof v === "string" && v.length > 0);
  const mediaFields: Record<string, unknown> =
    mediaPaths.length > 0
      ? {
          MediaPath: mediaPaths[0],
          MediaUrl: mediaPaths[0],
          MediaType: mediaTypes[0],
          MediaPaths: mediaPaths,
          MediaUrls: mediaPaths,
          MediaTypes:
            mediaTypes.length === mediaPaths.length
              ? mediaTypes
              : mediaPaths.map((_, i) => mediaTypes[i] ?? "application/octet-stream"),
        }
      : {};

  // Issue #316 / #406: native-command authorization for unmentioned always-on
  // turns from trusted humans. The SDK allow-from store is only read when the
  // policy resolves to "allowlist" and this is actually an unmentioned slash
  // command, so ordinary traffic and off-mode turns pay nothing. When the
  // policy resolves to "off" for an allowlisted human's unmentioned slash
  // command, emit one redacted info line so the cause is visible in logs.
  let unmentionedCommandAuthorized = false;
  if (
    !isAbort &&
    parsed.isGroup &&
    cleanText.startsWith("/") &&
    isCliqUnmentionedGroupTurn(parsed, account)
  ) {
    if (resolveCliqCommandUnmentioned(parsed, account) === "allowlist") {
      let sdkAllowFrom: string[] = [];
      try {
        sdkAllowFrom =
          (await runtime.channel.pairing?.readAllowFromStore?.({
            channel: "cliq",
            accountId: account.accountId ?? "",
          })) ?? [];
      } catch (err) {
        onError?.(err, { kind: "commands-unmentioned-allowfrom" });
      }
      unmentionedCommandAuthorized = cliqUnmentionedCommandAuthorized(
        parsed,
        account,
        { sdkAllowFrom },
      );
    } else if (
      !isCliqSelfMessage(parsed, account).self &&
      (isCliqSenderAllowed(parsed.senderId, account.allowFrom) ||
        isCliqSenderApproved(parsed.senderId, account))
    ) {
      getCliqDefaultLogger()?.info?.(
        `[cliq] unmentioned slash command not authorized (reason=commands.unmentioned=off, handler=${parsed.handler ?? "unknown"}; @mention the bot or set channels.cliq.commands.unmentioned="allowlist" or groups.<ch>.commandUnmentioned="allowlist")`,
      );
    }
  }

  const ctxPayload = runtime.channel.reply.finalizeInboundContext({
    Body: body,
    // Core defaults agent text to CommandBody, not Body. Preserve quote,
    // forward and textless context without changing command interpretation.
    BodyForAgent: bodyText,
    RawBody: cleanText || textlessHint,
    CommandBody: cleanText,
    From: fromField,
    To: `cliq:${responseTarget}`,
    SessionKey: route.sessionKey,
    AccountId: account.accountId ?? undefined,
    ChatType: parsed.isGroup ? "channel" : "direct",
    ConversationLabel: fromLabel,
    SenderName: parsed.senderName,
    SenderId: parsed.senderId,
    SenderUsername: parsed.senderEmail,
    ChannelContext: {
      sender: { id: parsed.senderId },
      ...(parsed.chatId.trim() ? { chat: { id: parsed.chatId } } : {}),
    },
    GroupChannel: groupLabel,
    GroupSubject: groupLabel,
    WasMentioned:
      parsed.isGroup ? isCliqExplicitBotMention(parsed, account) : undefined,
    Provider: "cliq",
    Surface: "cliq",
    // Recovery uses this same inbound model but marks the context so agents
    // and observability can distinguish a bounded history catch-up from a
    // live webhook turn. It never carries chat history in a log.
    ...(parsed.handler === "catchup" ? { InboundRecovered: true } : {}),
    MessageSid: parsed.messageId,
    MessageSidFull: parsed.messageId,
    // Object-form Chat API messages can carry a type/rte/revision marker.
    // Preserve only safe labels and the supplied revision value; never put
    // card/location/contact payload objects into the agent context. A real
    // message id remains the sole revision correlation key, so the dedupe
    // layer sees a re-delivered edit as the same message unless Zoho provides
    // a distinct event identity.
    ...(parsed.messageType ? { CliqMessageType: parsed.messageType } : {}),
    ...(parsed.richText ? { CliqRichText: true } : {}),
    ...(parsed.revision ? { CliqRevision: parsed.revision } : {}),
    ...(parsed.isEdited ? { CliqIsEdited: true } : {}),
    ReplyToId: replyTo?.messageId ?? parsed.threadId,
    ReplyToIdFull: replyTo?.messageId ?? parsed.threadId,
    ReplyToMessageId: replyTo?.messageId,
    ReplyToText: replyTo?.text,
    ReplyToSenderId: replyTo?.senderId,
    ReplyToSenderName: replyTo?.senderName,
    OriginatingChannel: "cliq",
    OriginatingTo: `cliq:${responseTarget}`,
    ...mediaFields,
    // Cliq Form submission (Phase 3): surface the raw structured field map +
    // form name on the inbound context so an agent tool or downstream flow
    // can read them as structured data, not just the synthesized body text.
    ...(parsed.formValues
      ? { FormValues: parsed.formValues, ...(parsed.formName ? { FormName: parsed.formName } : {}) }
      : {}),
    // Mark a stop-intent turn as an authorized text command so the SDK's
    // fast-abort path cancels the in-flight run + sends the "Stopped." reply.
    ...(isAbort ? cliqAbortCtxFields() : {}),
    // Native slash-command authorization (issue #91): when the inbound text
    // starts with "/" (and is not an abort intent), signal to the SDK that
    // this is an authorized native command. Without these fields the SDK's
    // `resolveCommandTurnContext` defaults to `kind: "normal"` — the message
    // is treated as plain text, the native command handler never fires,
    // `build*ChannelData` is never called, and `deliver` is never invoked.
    // The result: no reply block, the thinking placeholder is cleaned up to
    // the failure notice, and the DM session wedges until stuck-session
    // recovery (~127 s). Setting `CommandSource: "native"` +
    // `CommandAuthorized: true` makes the SDK resolve the turn as
    // `{ kind: "native", authorized: true }`, which bypasses the plugin
    // binding and routes through the native command handler — the
    // `build*ChannelData` builders produce interactive buttons and the reply
    // flows through `deliver` → `sendCard`.
    // #285: authorization is scoped to DIRECTED turns — DMs (where #91
    // was diagnosed), explicit mentions of this bot, and replies to this
    // bot. On an always-on group, unaddressed "/model" chatter is ambient
    // noise and must never execute a session-level command.
    // #316 / #406: `commands.unmentioned` resolves to `"allowlist"` when
    // explicitly set or when `allowFrom` lists explicit non-wildcard ids
    // (not `"*"`), authorizing an unmentioned slash command from a trusted
    // HUMAN sender (allowFrom / pairing-approved); bot identities are never
    // authorized.
    ...(!isAbort &&
    cleanText.startsWith("/") &&
    (!parsed.isGroup ||
      isCliqExplicitBotMention(parsed, account) ||
      isReplyToBot(parsed, account) ||
      unmentionedCommandAuthorized)
      ? {
          CommandSource: "native" as const,
          CommandAuthorized: true,
        }
      : {}),
    // Issue #283: state the Core silent-turn contract for unmentioned
    // always-on group turns on the official plugin-settable system-prompt
    // field. Core folds `GroupSystemPrompt` into the group turn's extra
    // system prompt; the guidance tells the model to answer non-actionable
    // chatter with an exact `NO_REPLY` payload, which the Core reply
    // dispatcher then suppresses before any deliver call. There is no
    // per-turn plugin prompt hook in the SDK (`agentPrompt` is static), so
    // this trusted context field is the supported surface.
    ...(isCliqUnmentionedGroupTurn(parsed, account)
      ? { GroupSystemPrompt: CLIQ_UNMENTIONED_GROUP_PROMPT }
      : {}),
  });
  // Instant acknowledgement / "thinking" placeholder (issue #47 / #175):
  // when opted in (`thinking.mode` is `"placeholder"` OR `"card"`) and a
  // `refreshToken` is configured (editing a message needs the user-context
  // token), post a lightweight placeholder immediately so the user sees the
  // bot is working. The first `deliver` then EDITS that same message into
  // the reply (or the first streaming preview block), so only one progress
  // surface is visible. `placeholder` mode posts plain text (`�� …`);
  // `card` mode posts a v3 Message Card status indicator via `sendCard` —
  // a real card on `apiVersion: "v3"`, degrading to plain text on v2. The
  // placeholder post is swallowed on failure so a rejected post never
  // breaks or delays the agent turn. DMs and channel posts both support
  // this; the group case carries no chatId in the send response, so
  // `createLiveEditDeliver` resolves it lazily on the first edit.
  const turnAbortSignal = cliqThinkingAbortSignal(
    accountAbortSignal,
    turnAdoptionLifecycle?.abortSignal,
  );
  let initialDraft: { messageId: string; chatId?: string; text?: string } | undefined;
  let uneditableGroupPlaceholderSent = false;
  // Animated "thinking" placeholder (issue #86): held so the reply deliver
  // and the no-reply cleanup can stop a late frame edit before the final
  // edit-into-reply. `null` when no animation is running.
  let thinkingAnimation: ThinkingAnimation | null = null;
  // Issue #311: trusted-human re-admission for unmentioned always-on turns.
  // Issue #382: lazy live progress drafts (no eager placeholder) for trusted
  // human senders on v3 channel posts when `streaming.mode === "progress"`.
  // The SDK allow-from store (CLI pairing approvals) is read at most once and
  // only when the sender is not already admitted by config or pairing (and
  // never for bot identities), so ordinary traffic pays nothing.
  const isUnmentionedGroupTurn = isCliqUnmentionedGroupTurn(parsed, account);
  const needsUnmentionedPlaceholderAllowFrom =
    parsed.isGroup &&
    isUnmentionedGroupTurn &&
    resolveCliqThinkingUnmentioned(parsed, account) === "allowlist";
  const needsUnmentionedProgressAllowFrom =
    parsed.isGroup &&
    isUnmentionedGroupTurn &&
    account.streaming.mode === "progress" &&
    account.thinking?.mode !== "card" &&
    Boolean(account.refreshToken) &&
    resolveCliqApiVersion(account.apiVersion, "channelPost") === "v3";
  let unmentionedPlaceholderAdmitted = false;
  let unmentionedProgressAdmitted = false;
  if (
    needsUnmentionedPlaceholderAllowFrom ||
    needsUnmentionedProgressAllowFrom
  ) {
    let sdkAllowFrom: string[] = [];
    const alreadyAdmittedOrBot =
      isCliqSelfMessage(parsed, account).self ||
      isCliqSenderAllowed(parsed.senderId, account.allowFrom) ||
      isCliqSenderApproved(parsed.senderId, account);
    if (!alreadyAdmittedOrBot) {
      try {
        sdkAllowFrom =
          (await runtime.channel.pairing?.readAllowFromStore?.({
            channel: "cliq",
            accountId: account.accountId ?? "",
          })) ?? [];
      } catch (err) {
        onError?.(err, {
          kind: needsUnmentionedPlaceholderAllowFrom
            ? "thinking-unmentioned-allowfrom"
            : "progress-unmentioned-allowfrom",
        });
      }
    }
    if (needsUnmentionedPlaceholderAllowFrom) {
      unmentionedPlaceholderAdmitted = cliqUnmentionedPlaceholderAdmitted(
        parsed,
        account,
        { sdkAllowFrom },
      );
    }
    if (needsUnmentionedProgressAllowFrom) {
      unmentionedProgressAdmitted = cliqUnmentionedProgressAdmitted(
        parsed,
        account,
        { sdkAllowFrom },
      );
    }
  }
  const contentTurn = beginCliqContentTurn(parsed, account);
  const isLikelyRedelivery = contentTurn?.hadInFlightTurn ?? false;
  // Issues #385 and #411: do not post a second eager thinking placeholder for
  // a message arriving while another turn is already active on the same
  // conversation lane. Core may accept the new message as a steer into the
  // active run or as a deferred follow-up; either way it will never consume a
  // second placeholder. Dispatch still proceeds normally so steers and
  // follow-ups are delivered.
  activeConversationTurn =
    !isAbort && !isLikelyRedelivery
      ? beginCliqActiveConversationTurn({
          accountId: account.accountId,
          sessionKey: route.sessionKey,
          target: deliverTo,
        })
      : null;
  const hasActiveConversationTurn = activeConversationTurn?.hadActiveTurn ?? false;
  // Ack reaction (issues #390, #407, #411): when a native Cliq message id, a
  // usable refresh token, and a non-empty `channels.cliq.ackReaction` are
  // present, post one reaction to the user's message at turn start (honoring
  // the Cliq-only `channels.cliq.ackReactionScope` override, else the global
  // `messages.ackReactionScope`). When another DM or channel turn is already
  // active on the same conversation lane (`hasActiveConversationTurn`,
  // issue #411), use `channels.cliq.ackReactionActiveTurn` instead (add-only;
  // empty string disables only the overlapping-turn reaction). On success,
  // suppress the thinking placeholder for this turn; on any failure or skip,
  // never fail the turn and keep `!hasActiveConversationTurn` guarding
  // placeholder posting.
  const ackReactionClass: CliqAckReactionClass = hasActiveConversationTurn
    ? "active_turn"
    : "fresh";
  const normalAckReactionEmoji =
    typeof account.ackReaction === "string" ? account.ackReaction.trim() : "";
  const activeTurnAckReactionEmoji =
    typeof account.ackReactionActiveTurn === "string"
      ? account.ackReactionActiveTurn.trim()
      : "";
  const ackReactionEmoji = hasActiveConversationTurn
    ? normalAckReactionEmoji
      ? activeTurnAckReactionEmoji
      : ""
    : normalAckReactionEmoji;
  const globalAckReactionScope = (
    cfg as unknown as { messages?: { ackReactionScope?: unknown } }
  ).messages?.ackReactionScope;
  let ackReactionSent = false;
  let ackOutcome: CliqAckReactionOutcome;
  const ackDecisionInput = {
    emoji: ackReactionEmoji,
    isAbort,
    isLikelyRedelivery,
    hasChatId: Boolean(parsed.chatId.trim()),
    hasRefreshToken: Boolean(account.refreshToken),
    canAddReaction: typeof client.addMessageReaction === "function",
    scopeAllowed: shouldSendCliqAckReaction({
      scope: account.ackReactionScope ?? (
        typeof globalAckReactionScope === "string" ? globalAckReactionScope : undefined
      ),
      isDirect: !parsed.isGroup,
      isGroup: parsed.isGroup,
      effectiveWasMentioned: parsed.isGroup
        ? isCliqExplicitBotMention(parsed, account)
        : false,
      isReplyToBot: parsed.isGroup ? isReplyToBot(parsed, account) : false,
      unmentionedPlaceholderAdmitted,
    }),
  };
  let resolvedNativeMessageId = parsed.nativeMessageId;
  let resolvedNativeMessageIdSource: CliqNativeMessageIdSource =
    parsed.nativeMessageIdSource ?? "none";
  let historyIdDiag: CliqHistoryIdDiagnostics | undefined;
  // Issue #398: when the payload carries no native id, look up chat history
  // once per inbound event — ONLY when an ack reaction would otherwise be
  // attempted (and never on catch-up re-entry).
  if (
    !resolvedNativeMessageId &&
    parsed.handler !== "catchup" &&
    resolveCliqAckReactionDecision({
      ...ackDecisionInput,
      hasNativeMessageId: true,
    }).attempt
  ) {
    const historyResolution = await resolveCliqNativeMessageIdFromHistory({
      client,
      chatId: parsed.chatId.trim(),
      senderId: parsed.senderId,
      text: parsed.text,
      messageDetailsTimeMs: parsed.messageDetailsTimeMs,
      onError,
    });
    historyIdDiag = {
      candidatesConsidered: historyResolution.candidatesConsidered,
      rejectReason: historyResolution.rejectReason,
    };
    if (historyResolution.source === "chat.history.id" && historyResolution.messageId) {
      resolvedNativeMessageId = historyResolution.messageId;
      resolvedNativeMessageIdSource = "chat.history.id";
      recordCliqInboundIdObservation({
        accountId: account.accountId,
        source: "chat.history.id",
      });
      updateCliqCaptureNativeMessageIdSource({
        accountId: account.accountId,
        messageId: parsed.messageId,
        source: "chat.history.id",
      });
    }
  }
  const ackDecision = resolveCliqAckReactionDecision({
    ...ackDecisionInput,
    hasNativeMessageId: Boolean(resolvedNativeMessageId),
  });
  if (ackDecision.attempt) {
    try {
      const ok = await client.addMessageReaction!({
        chatId: parsed.chatId.trim(),
        messageId: resolvedNativeMessageId!,
        emoji: ackReactionEmoji,
      });
      ackReactionSent = ok === true;
      ackOutcome = ackReactionSent ? { status: "sent" } : { status: "failed" };
    } catch (err) {
      ackReactionSent = false;
      ackOutcome = { status: "failed" };
      onError?.(err, { kind: "ack-reaction" });
    }
  } else {
    ackOutcome = { status: "skipped", reason: ackDecision.reason };
  }
  getCliqDefaultLogger()?.info?.(
    formatCliqInboundEventDiag({
      handler: parsed.handler,
      handlerSchema: parsed.handlerSchema,
      handlerSchemaVersion: parsed.handlerSchemaVersion,
      chatType: peerKind,
      nativeMessageIdSource: resolvedNativeMessageIdSource,
      hasNativeId: Boolean(resolvedNativeMessageId),
      messageDetails: parsed.messageDetailsDiag,
      historyId: historyIdDiag,
      ackClass: ackReactionClass,
      ack: ackOutcome,
    }),
  );
  if (
    !ackReactionSent &&
    (account.thinking?.mode === "placeholder" ||
      account.thinking?.mode === "card") &&
    account.refreshToken &&
    !isAbort &&
    !isLikelyRedelivery &&
    !hasActiveConversationTurn &&
    // Issue #283: an unmentioned always-on group turn must be able to end
    // silently. A placeholder posted before the agent runs would either leak
    // as a stray `💭 …` or be rewritten into a failure bubble for chatter
    // that never addressed the bot — exactly the second-bot ping-pong
    // trigger this ticket removes. DMs, mentions, and implicit replies keep
    // the placeholder.
    // Issue #311: `thinking.unmentioned: "allowlist"` re-admits the
    // placeholder for trusted HUMAN senders only (allowFrom /
    // pairing-approved); bot senders and unlisted chatter stay silent.
    // A re-admitted placeholder keeps the benign-silent lifecycle below
    // (delete on NO_REPLY, never the failure notice).
    (!isCliqUnmentionedGroupTurn(parsed, account) ||
      unmentionedPlaceholderAdmitted)
  ) {
    try {
      const cardMode = account.thinking?.mode === "card";
      const placeholderText = account.thinking?.text
        ?? (cardMode ? "Generating…" : "💭 …");
      // `card` mode posts a v3 Message Card status indicator (a
      // `modern-inline` card) instead of plain text — a richer "generating…"
      // cue than the `💭 …` string. On v2 (or when the v3 card renderer
      // yields no payload) `sendCard` degrades to the same plain-text
      // bot-message send as `sendMessage`, so `card` mode is a no-op upgrade
      // on v2. The card becomes the `initialDraft` the live-edit flow
      // replaces: edit-into-reply when the edit API accepts a card→text swap,
      // or delete + fresh send on edit failure (the existing fallback). DM
      // cards post as the bot (v3 bot-message endpoint, `Webhooks.CREATE`);
      // channel cards post as the authenticated user (`Channels.CREATE` —
      // both need the refresh-token grant, which the gate above already
      // requires for the edit path).
      //
      // Phase transitions (issue #78): in `card` mode the card is first
      // posted with the "thinking" phase title (`thinkingText`, default
      // `💭 thinking…`), then edited in place to the "generating" phase
      // title (`placeholderText`, default `Generating…`) right before the
      // agent turn dispatches — giving the user a visible phase progression
      // as the turn runs. The final reply is the "done" phase, handled by
      // the live-edit deliver's edit-into-reply. The thinking→generating
      // edit is best-effort (swallowed on failure) so a phase transition
      // never breaks the turn; the chat id is resolved lazily for group
      // posts (the card send response carries no chatId).
      const ref = cardMode
        ? await client.sendCard({
            to: deliverTo,
            text: account.thinking?.thinkingText ?? "💭 thinking…",
            isDm: !parsed.isGroup,
            theme: "modern-inline",
          })
        : await client.sendMessage({
            to: deliverTo,
            text: placeholderText,
            isDm: !parsed.isGroup,
          });
      uneditableGroupPlaceholderSent = parsed.isGroup && !ref.messageId;
      if (ref.messageId) {
        initialDraft = {
          messageId: ref.messageId,
          chatId: ref.chatId ?? inboundGroupChatId,
          text: placeholderText,
        };
        // Card mode: transition the status card thinking → generating
        // before dispatching the agent turn.
        if (cardMode) {
          await editStatusCardPhase({
            client,
            draft: initialDraft,
            to: deliverTo,
            isDm: !parsed.isGroup,
            text: placeholderText,
            onError: (err, info) => onError?.(err, info),
          });
        }
        // Animated "thinking" placeholder (issue #86): cycle the placeholder
        // through text frames on an interval while the turn runs. Stopped the
        // moment the reply (or failure text) arrives so a late frame edit can
        // never clobber the reply. The interval is hard-floored and the total
        // duration capped (see `thinking-animate.ts`). A failed frame edit
        // stops the animation but never breaks the turn. Only runs when the
        // preconditions for the placeholder are already met (a message id, a
        // refreshToken) — the gate above enforces those.
        //
        // Issues #184/#211: this is the same draft the live-edit path grows
        // in place. Animate it during a silent tool/reasoning phase, then
        // quench and drain the animator before the first real
        // partial/block/progress edit so a late frame cannot overwrite text.
        if (
          account.thinking?.animate &&
          account.thinking.animate !== "off"
        ) {
          thinkingAnimation = startThinkingAnimation({
            client,
            draft: initialDraft,
            to: deliverTo,
            isDm: !parsed.isGroup,
            mode: account.thinking.animate,
            frames: account.thinking.animateFrames,
            intervalMs: account.thinking.animateIntervalMs,
            signal: turnAbortSignal,
            onError: (err, info) => onError?.(err, info),
          });
        }
      }
    } catch (err) {
      // Swallow + log: a failed placeholder post must never break the turn.
      onError?.(err, { kind: "thinking-placeholder" });
    }
  }
  // Live-edit-in-place: block streaming is on by default for the account, so
  // the buffered block dispatcher delivers the agent's reply as progressive
  // blocks. Instead of sending each block as a separate message, edit a
  // single draft message in place as the reply grows (overflowing to a new
  // message at the 5000-char cap). When block streaming is opted out
  // (`streaming.mode: "off"`), the single final reply is chunked and sent
  // (the live-edit loop's disabled path). When `initialDraft` is set (thinking placeholder), the
  // first deliver EDITS that placeholder into the reply instead of sending
  // a new message. See `live-edit.ts` for chatId-resolution caveats.
  const deliver = createLiveEditDeliver({
    client,
    to: deliverTo,
    isDm: !parsed.isGroup,
    inboundGroupChatId,
    enabled: account.blockStreaming,
    initialDraft,
    uneditableGroupPlaceholderSent,
    allowUneditableGroupProgress:
      uneditableGroupPlaceholderSent && !isCliqUnmentionedGroupTurn(parsed, account),
    initialDraftEditable:
      account.streaming.mode !== "progress" || account.thinking?.mode !== "card",
    minEditIntervalMs:
      account.streamingMinEditIntervalMs ?? DEFAULT_CLIQ_STREAMING_MIN_EDIT_INTERVAL_MS,
    finalDelivery: account.streaming.finalDelivery,
    signal: turnAbortSignal,
    progressDraftRotation: activeConversationTurn
      ? {
          isPending: () => activeConversationTurn!.hasProgressDraftRotation(),
          consume: () => activeConversationTurn!.consumeProgressDraftRotation(),
        }
      : undefined,
    logger: getCliqDefaultLogger(),
  });
  const handleOnError =
    onError ??
    ((err: unknown, info: { kind: string }) => {
      if (isCliqHistoryReadErrorKind(info.kind)) {
        console.warn(
          formatCliqHistoryReadFailure(err, {
            kind: info.kind,
            chatType: parsed.isGroup ? "group" : "dm",
          }),
        );
        return;
      }
      console.error(formatCliqDeliveryFailure(err, info));
    });
  const reasoningLevel = (() => {
    const configured =
      resolveAgentConfig(cfg, route.agentId)?.reasoningDefault ??
      cfg.agents?.defaults?.reasoningDefault;
    const configDefault =
      configured === "on" || configured === "stream" ? configured : "off";
    try {
      const sessionLevel = getSessionEntry({
        agentId: route.agentId,
        sessionKey: route.sessionKey,
        storePath,
      })?.reasoningLevel;
      return sessionLevel === "on" ||
        sessionLevel === "stream" ||
        sessionLevel === "off"
        ? sessionLevel
        : configDefault;
    } catch {
      return configDefault;
    }
  })();
  const progressController = createCliqProgressDraftController({
    mode: account.streaming.mode,
    entry: { streaming: account.streaming },
    seed: `${account.accountId ?? "default"}:${route.sessionKey}:${parsed.messageId}`,
    // Issue #382: on unmentioned always-on turns with no eager placeholder,
    // keep screening completely silent — tool calls, non-preamble items, and
    // reasoning alone never start the draft. Create the draft only on the
    // first answer-directed commitment event (plan, approval, command output,
    // patch summary, narration, or complete preamble).
    deferUntilCommitment:
      isUnmentionedGroupTurn && !initialDraft && unmentionedProgressAdmitted,
    active:
      account.thinking?.mode !== "card" &&
      (Boolean(initialDraft) ||
        // Issue #283: without the placeholder gate an unmentioned always-on
        // group turn in progress mode would create its own draft message —
        // the same visible artifact the placeholder gate just removed.
        // Issue #382: for trusted human senders on v3 channel posts, activate
        // the progress compositor with `deferUntilCommitment` (no eager
        // placeholder): screening stays completely silent even across tool
        // calls, while the first answer-directed commitment event creates the
        // draft and edits it in place into the final reply.
        ((!isUnmentionedGroupTurn ||
          unmentionedPlaceholderAdmitted ||
          unmentionedProgressAdmitted) &&
          Boolean(
            account.refreshToken &&
            // Editable drafts need a message id: v3 DM/channel posts send
            // `sync_message: true` (issue #379). On v2 channel posts keep
            // progress active only when an uneditable placeholder was already
            // posted so live-edit's bounded single-progress fallback still runs.
            (parsed.isGroup
              ? uneditableGroupPlaceholderSent ||
                resolveCliqApiVersion(account.apiVersion, "channelPost") === "v3"
              : resolveCliqApiVersion(account.apiVersion, "dmPost") === "v3"),
          ))),
    reasoningVisible: reasoningLevel === "stream",
    update: async (text, options) => {
      await thinkingAnimation?.stop();
      try {
        if (!text) {
          await clearLiveEditProgressDraft(deliver);
          return true;
        }
        await deliver(
          { text: renderCliqProgressDraftText(text, options?.lines) },
          { progress: true, flush: options?.flush === true, rendered: true },
        );
        return getLiveEditProgressDraftActive(deliver);
      } catch (err) {
        handleOnError(err, { kind: "progress-draft" });
        return false;
      }
    },
    deleteCurrent: async () => {
      await thinkingAnimation?.stop();
      await clearLiveEditProgressDraft(deliver);
    },
    onPartialReply: async (payload) => {
      const text = payload?.text;
      if (!text) return;
      await thinkingAnimation?.stop();
      return deliver({ text }, { snapshot: true }).catch((err) => {
        handleOnError(err, { kind: "partial-preview" });
      });
    },
  });
  const progressReplyOptions = progressController.buildReplyOptions();
  const onTurnAbort = (): void => {
    progressController.cancel();
  };
  if (turnAbortSignal?.aborted) {
    progressController.cancel();
  } else {
    turnAbortSignal?.addEventListener("abort", onTurnAbort, { once: true });
  }

  const deliverQueuedFollowup = createLiveEditDeliver({
    client,
    to: deliverTo,
    isDm: !parsed.isGroup,
    inboundGroupChatId,
    enabled: false,
    signal: turnAbortSignal,
    logger: getCliqDefaultLogger(),
  });
  const onQueuedFollowupReplyBatch = async (
    batch: CliqQueuedFollowupBatch,
  ): Promise<void> => {
    try {
      await deliverCliqQueuedFollowupBatch(batch, deliverQueuedFollowup);
    } catch (err) {
      handleOnError(err, { kind: "queued-followup-reply" });
      if (batch?.completion?.kind === "progress") return;
      throw err;
    }
  };

  // When a thinking placeholder was posted, clean it up if the agent turn
  // ended WITHOUT touching it (the dispatcher flushed no blocks — e.g. the
  // turn threw, or the model produced no reply). An untouched placeholder
  // would otherwise linger as a stray `💭 …`. Route the failure notice
  // through the live-edit `deliver` callback (not a raw `editMessage`) so
  // that (a) `placeholderConsumed` is set and (b) the delivery lifecycle
  // completes — without this, a no-block turn leaves the DM session stuck
  // because the SDK's dispatch machinery never sees a deliver call for the
  // turn (issue #91, Part 2). The live-edit deliver handles chatId
  // resolution, edit failure → delete + fresh send fallback, and chunking
  // transparently. A failed cleanup is swallowed + reported — it must never
  // break or delay the turn.
  const cleanupStrayPlaceholder = async (
    turnResult?: { skippedBenignly: boolean },
  ): Promise<void> => {
    // Stop the animation first so a late frame edit cannot clobber the
    // cleanup edit (or race with the reply deliver).
    await thinkingAnimation?.stop();
    const progressDraftActive = getLiveEditProgressDraftActive(deliver);
    if (!initialDraft && !progressDraftActive) return;
    // A turn may answer through the `message` TOOL instead of the reply
    // delivery path. That send never touches the live-edit deliver, so the
    // placeholder still looks untouched here even though the user was
    // answered — rewriting it to the failure notice puts an error bubble
    // next to a delivered reply (issue #240). Any successful outbound send
    // to this conversation during the turn proves the user got something.
    const answeredOutsideDeliver = observedOutboundSends > 0;
    if (turnResult?.skippedBenignly) {
      if (progressDraftActive) {
        if (isUnmentionedGroupTurn) {
          await deleteLiveEditProgressDraft(deliver);
          return;
        }
        await clearLiveEditProgressDraft(deliver);
        return;
      }
      if (getLiveEditPlaceholderConsumed(deliver) || !initialDraft) return;
      try {
        await deletePlaceholderDraft({
          client,
          draft: initialDraft,
          to: deliverTo,
          isDm: !parsed.isGroup,
          onError: (err, info) => onError?.(err, info),
          logger: getCliqDefaultLogger(),
        });
      } catch (err) {
        onError?.(err, { kind: "thinking-placeholder-cleanup" });
      }
      return;
    }
    if (getLiveEditPlaceholderConsumed(deliver) && !getLiveEditProgressDraftActive(deliver)) return;
    if (answeredOutsideDeliver) {
      // Delete the now-redundant placeholder rather than turning it into an
      // error: the reply itself was delivered by the tool send.
      if (progressDraftActive) {
        await clearLiveEditProgressDraft(deliver);
        return;
      }
      if (!initialDraft) return;
      try {
        await deletePlaceholderDraft({
          client,
          draft: initialDraft,
          to: deliverTo,
          isDm: !parsed.isGroup,
          onError: (err, info) => onError?.(err, info),
          logger: getCliqDefaultLogger(),
        });
      } catch (err) {
        onError?.(err, { kind: "thinking-placeholder-cleanup" });
      }
      return;
    }
    const noticeText =
      account.thinking?.failureText ?? "⚠️ Couldn't process that message.";
    try {
      // Route through deliver so the live-edit path edits the placeholder
      // into the failure notice (or deletes + re-sends on edit failure),
      // `placeholderConsumed` is set true, and the delivery lifecycle
      // completes. This prevents the DM session from wedging when the
      // turn produced no reply block.
      await deliver({ text: noticeText }, { failureNotice: true });
    } catch (err) {
      onError?.(err, { kind: "thinking-placeholder-cleanup" });
    }
  };

  // Count successful outbound sends addressed to THIS conversation for the
  // duration of the turn (issue #240). The subscription is turn-scoped and
  // always released in the `finally` below.
  let observedOutboundSends = 0;
  const unobserveOutboundSends = observeCliqOutboundSends((event) => {
    // Placeholder posts/edits from this very turn must not count as an
    // answer: only sends whose target matches this conversation and that
    // originate outside the live-edit deliver are evidence of a reply. The
    // live-edit path marks the placeholder consumed itself, so a deliver-
    // routed send never reaches the failure-notice branch anyway.
    if (event.to && event.to !== deliverTo) return;
    observedOutboundSends++;
  });

  let turnOutcome: { skippedBenignly: boolean } | undefined;
  try {
    const runResult = await runtime.channel.inbound.run({
      channel: "cliq",
      accountId: account.accountId ?? undefined,
      raw: parsed,
      adapter: {
        ingest: (raw) => ({
          id: raw.messageId,
          timestamp: raw.timestamp ? Date.parse(raw.timestamp) : undefined,
          rawText: raw.text,
          raw,
        }),
        resolveTurn: () => ({
          cfg,
          channel: "cliq",
          accountId: account.accountId ?? undefined,
          agentId: route.agentId,
          routeSessionKey: route.sessionKey,
          storePath,
          ctxPayload,
          recordInboundSession: runtime.channel.session.recordInboundSession,
          dispatchReplyWithBufferedBlockDispatcher:
            runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
          replyOptions: {
            disableBlockStreaming:
              account.streaming.mode === "progress" || !account.blockStreaming,
            ...progressReplyOptions,
            onQueuedFollowupReplyBatch,
            // Durable-ingress adoption (issue #261): the Core monitor's
            // claim completes on durable turn adoption, not when dispatch
            // returns. Absent on the pre-queue fallback path.
            ...(turnAdoptionLifecycle ? { turnAdoptionLifecycle } : {}),
          },
          delivery: {
            deliver: async (
              replyPayload: {
                text?: string;
                mediaUrl?: string;
                mediaUrls?: string[];
                channelData?: unknown;
              },
              info?: { kind?: string; final?: boolean },
            ) => {
              // Stop the animation the moment the reply arrives so a late
              // frame edit cannot clobber the final edit-into-reply.
              await thinkingAnimation?.stop();
              // Forward the FULL reply payload — `channelData.cliqCard`
              // carries interactive command menus (/model, /models); the
              // live-edit deliver routes cards through `sendCard`. Stripping
              // it here (the pre-fix behavior) dropped command card replies
              // whenever the thinking placeholder was active (issue #90).
              // `mediaUrl` / `mediaUrls` carry the agent's `MEDIA:` directive
              // on the final block; stripping them dropped the file while
              // the text still claimed it was attached (issue #237).
              const isFinal = info?.final === true || info?.kind === "final";
              if (isFinal) progressController.markFinalReplyStarted();
              try {
                await deliver(
                  {
                    text: replyPayload?.text,
                    mediaUrl: replyPayload?.mediaUrl,
                    mediaUrls: replyPayload?.mediaUrls,
                    channelData: replyPayload?.channelData,
                  },
                  {
                    kind: info?.kind,
                    final: isFinal,
                  },
                );
                if (isFinal) progressController.markFinalReplyDelivered();
              } catch (err) {
                progressController.cancel();
                throw err;
              }
            },
            onError: handleOnError,
          },
          record: { createIfMissing: true },
          admission: { kind: "dispatch" },
        }),
      },
    });
    if (hasCliqDeferredToActiveRun(runResult)) {
      activeConversationTurn?.requestPeerProgressDraftRotation();
    }
    turnOutcome = {
      skippedBenignly:
        isLikelyRedelivery ||
        (await isBenignlySkippedTurn(runResult, parsed.messageId)) ||
        // Issue #283: an unmentioned always-on group turn whose dispatch
        // ended in deliberate Core silence (exact `NO_REPLY` suppressed
        // before any deliver call — the typed `deliberateSilentTerminalReply`
        // marker, or the zero-count dispatched shape as a fallback) is
        // benign. The placeholder (if one ever got posted) is deleted
        // instead of being rewritten to the failure notice. Directed turns
        // (mention, DM, reply-to-bot) keep today's failure-notice behavior
        // (#88, #91, #123, #240), and a genuine runtime error still throws.
        (isCliqUnmentionedGroupTurn(parsed, account) &&
          isCliqSilentDispatchResult(runResult)),
    };
  } catch (err) {
    progressController.cancel();
    if (isLikelyRedelivery && isCliqSessionConflictError(err)) {
      turnOutcome = { skippedBenignly: true };
      return;
    }
    throw err;
  } finally {
    turnAbortSignal?.removeEventListener("abort", onTurnAbort);
    progressController.cancel();
    contentTurn?.finish();
    unobserveOutboundSends();
    await cleanupStrayPlaceholder(turnOutcome);
  }
  } finally {
    activeConversationTurn?.finish();
    inFlightEventTurn?.finish();
  }
}

const CLIQ_BENIGN_SKIP_REASONS = new Set([
  "duplicate",
  "inflight",
  "in-flight",
  "reply-operation-active",
  "deferred-to-active-run",
  "deferred",
]);

function isCliqDeferredToActiveRun(value: unknown): boolean {
  return value === "steer" || value === "followup" || value === true;
}

function hasCliqDeferredToActiveRun(runResult: unknown): boolean {
  if (!runResult || typeof runResult !== "object" || Array.isArray(runResult)) {
    return false;
  }
  const dispatchResult = (runResult as { dispatchResult?: unknown }).dispatchResult;
  return Boolean(
    dispatchResult &&
      typeof dispatchResult === "object" &&
      !Array.isArray(dispatchResult) &&
      isCliqDeferredToActiveRun(
        (dispatchResult as { deferredToActiveRun?: unknown }).deferredToActiveRun,
      ),
  );
}

/**
 * Whether a plugin-visible `inbound.run` result reports an intentionally
 * quiet turn (#283). Two signals, strongest first:
 *
 *  1. `dispatchResult.deliberateSilentTerminalReply === true` — the typed
 *     Core contract on `DispatchFromConfigResult` (present on the 2026.8.2
 *     SDK floor): Core marked the terminal reply as deliberately silent —
 *     an exact `NO_REPLY` payload suppressed in the reply dispatcher before
 *     any `deliver` call, or a no-reply terminal Core itself classified as
 *     deliberate. Genuine crashes/timeouts resolve through `error` and
 *     never set this flag.
 *  2. The zero-count dispatched shape (admission dispatch, no queued or
 *     deferred final, all dispatcher counts zero) — the shape-only fallback
 *     for runtimes where the marker is absent.
 *
 * Neither signal is by itself proof of intent — the caller must scope it by
 * turn directedness ({@link isCliqUnmentionedGroupTurn}) before treating it
 * as benign, and a genuine runtime failure still rejects instead of
 * resolving (#283).
 */
export function isCliqSilentDispatchResult(runResult: unknown): boolean {
  if (!runResult || typeof runResult !== "object" || Array.isArray(runResult)) {
    return false;
  }
  const record = runResult as {
    admission?: { kind?: unknown };
    dispatched?: unknown;
    dispatchResult?: unknown;
  };
  if (record.admission?.kind !== "dispatch" || record.dispatched !== true) {
    return false;
  }
  const dispatchResult = record.dispatchResult;
  if (!dispatchResult || typeof dispatchResult !== "object" || Array.isArray(dispatchResult)) {
    return false;
  }
  const result = dispatchResult as {
    deliberateSilentTerminalReply?: unknown;
    queuedFinal?: unknown;
    deferredToActiveRun?: unknown;
    counts?: { tool?: unknown; block?: unknown; final?: unknown };
    failedCounts?: { tool?: unknown; block?: unknown; final?: unknown };
  };
  // Explicit Core silence marker — the primary signal.
  if (result.deliberateSilentTerminalReply === true) {
    return true;
  }
  if (result.queuedFinal === true || isCliqDeferredToActiveRun(result.deferredToActiveRun)) {
    return false;
  }
  const counts = result.counts;
  if (!counts || typeof counts !== "object") return false;
  const failed = result.failedCounts;
  if (failed && typeof failed === "object") {
    const hasFailure = [failed.tool, failed.block, failed.final].some(
      (value) => typeof value === "number" && value > 0,
    );
    if (hasFailure) return false;
  }
  return [counts.tool, counts.block, counts.final].every(
    (value) => value === 0 || value === undefined,
  );
}

function isCoreSilentSkip(runResult: unknown, messageId: string): boolean {
  // Issue #204 scope: without a durable event id (a content-derived `syn:`
  // identity) a zero-count dispatch is the documented duplicate-shaped
  // silence; durable `evt:`/real ids are handled by the readInboundProcessedOutcome
  // path above and, since #283, by the directedness-scoped silence check.
  return messageId.startsWith("syn:") && isCliqSilentDispatchResult(runResult);
}

async function isBenignlySkippedTurn(
  runResult: unknown,
  messageId: string,
): Promise<boolean> {
  if (!runResult || typeof runResult !== "object" || Array.isArray(runResult)) {
    return false;
  }
  if (hasCliqDeferredToActiveRun(runResult)) {
    return true;
  }
  const processed = await readInboundProcessedOutcome(runResult);
  if (processed?.outcome === "skipped") {
    const reason = processed.reason?.trim().toLowerCase();
    return Boolean(reason && CLIQ_BENIGN_SKIP_REASONS.has(reason));
  }
  return isCoreSilentSkip(runResult, messageId);
}
