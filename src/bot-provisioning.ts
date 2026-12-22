import { resolveCliqInternalBotId, type CliqBotIdLister } from "./bot-id.js";
import {
  CLIQ_INBOUND_HANDLER_TYPES,
  extractDelugeStringAssignment,
  fingerprintCliqSecret,
  hasDelugeMultipartFiles,
  hasCliqDeliveryFailureFallback,
  hasCliqFullPayloadForwarding,
  type CliqInboundHandlerType,
} from "./handler-consistency.js";
import {
  CLIQ_HANDLER_SCHEMA_FIELD,
  CLIQ_HANDLER_SCHEMA_VERSION,
  extractDelugePayloadPutStringLiteral,
} from "./handler-schema.js";

/**
 * Idempotent bot/handler provisioning (issue #94).
 *
 * The planning half is deliberately **read-only**: it resolves the configured
 * unique name through the shared resolver (`src/bot-id.ts`, issue #149), reads
 * each handler back, and classifies what a mutation *would* have to do. No
 * request in this module changes Zoho state.
 *
 * Two rules come from live rollouts and are encoded as types, not comments:
 *
 * - **A matching unique name is not proof of ownership.** "Bot exists,
 *   handlers exist, URL matches, secret does NOT" is its own conflict
 *   (`secret_mismatch`), never "already configured, nothing to do" — that
 *   exact state shipped a deployment whose real inbound would have been 401
 *   while the preflight was green.
 * - **Absence of evidence is never consent.** An unreadable or unrecognised
 *   handler is `blocked` / `unrecognised_script`, so a hand-written handler is
 *   never silently overwritten.
 *
 * Every string this module produces is fingerprint-only: handler bodies, the
 * configured secret, and OAuth material never reach the plan (#113).
 */

export type CliqProvisionedHandlerType = CliqInboundHandlerType | "welcome_handler";

export type CliqHandlerPlanAction = "none" | "create" | "repair" | "blocked";

export type CliqHandlerPlanConflict =
  | "secret_mismatch"
  | "url_mismatch"
  | "unrecognised_script"
  | "stale_script"
  | "unreadable"
  | "missing";

export type CliqProvisioningStatus =
  | "in_sync"
  | "changes_required"
  | "conflict"
  | "blocked";

export interface CliqHandlerPlanItem {
  type: CliqProvisionedHandlerType;
  action: CliqHandlerPlanAction;
  conflict?: CliqHandlerPlanConflict;
  /** Redacted, human-readable justification. Never contains a secret. */
  reason: string;
  /** True when applying this item would mutate Zoho-held state. */
  requiresConfirmation: boolean;
}

export interface CliqProvisioningPlan {
  status: CliqProvisioningStatus;
  botId?: string;
  configuredUniqueName: string;
  items: CliqHandlerPlanItem[];
  /** Redacted lines suitable for CLI output and JSON reports. */
  evidence: string[];
}

export interface CliqProvisioningReader {
  listBots: CliqBotIdLister;
  readHandlerScript(
    handlerType: string,
    botId?: string,
  ): Promise<{ script?: string; error?: string; errorCode?: string }>;
}

/**
 * Render the Deluge handler script for one inbound handler type.
 *
 * The Message and Mention scripts must NOT be byte-identical: the Mention
 * Handler does not receive the `attachments` parameter, and a Mention script
 * that references it fails Zoho's validation with
 * `execution_handler_update_failed` — a script-validity fault, not a
 * transient error. Text-only payloads pass the Deluge Map itself to `body:`
 * so Zoho owns JSON serialization and escaping; `parameters:` would
 * form-encode the payload and break the webhook. The multipart attachment
 * branch cannot safely serialize the nested payload Map: `Map.toString()` is
 * a Deluge map literal whose unquoted scalars make commas and brackets in user
 * text ambiguous. It therefore emits one flat TEXT `stringPart` per required
 * scalar field and sends the original FILE objects beside them (#275).
 */
/*
 * Deluge source snippet, not a value: joined with the per-execution eventId
 * in Zoho so the fallback stays content-free (no status, no exception, no
 * request detail) while still giving the user a correlation reference (#260).
 */
const CLIQ_DELIVERY_FAILURE_TEXT =
  '"Your message could not be processed (Ref " + eventId + "). Please send it again."';

/**
 * Build the Deluge body for one provisioned bot handler.
 *
 * ## Why the handler returns its `eventId` (issue #231)
 *
 * The script used to end with a bare `response = Map(); return response;`, so
 * **every** execution row in the Zoho Bot execution log read `output: "{}"`.
 * A successful post, a rejected webhook, a transport failure and a handler
 * that returned before `invokeUrl` were therefore indistinguishable in the
 * only log Zoho exposes. The 2026-09-05 forward incident had four executions,
 * two agent turns and two missing turns, and `{}` could not explain the
 * difference (issue #227).
 *
 * Echoing the generated `eventId` makes each Zoho execution row correlatable
 * with the gateway's own `evt:` identity, which turns "did this execution
 * become a turn?" into a lookup instead of a guess.
 *
 * Since #260 the Message and Mention handlers capture the `invokeUrl`
 * result (`detailed: true`, reading `responseCode`, wrapped in
 * `try`/`catch`) and return one generic, content-free fallback `text` beside
 * the `eventId` when the status is outside 2xx or the call throws. A
 * successful 2xx stays silent. There is no retry here. `detailed`,
 * `responseCode` and `try`/`catch` are Deluge constructs that fail handler
 * validation permanently when Zoho rejects them, so an isolated bot must
 * accept the generated script before a production handler is repaired.
 * Welcome and Participation keep the fire-and-forget post: no user message
 * thread waits on their echo.
 *
 * ## Versioned payload contract (issue #228)
 *
 * A handler is separately stored in Zoho, so a plugin upgrade cannot change
 * the script that actually executes. Each generated variant therefore posts
 * the literal current `handlerSchema` marker. It is a static `payload.put` literal,
 * not a new Deluge variable or a read of undocumented Message-handler fields:
 * that gives read-back diagnostics a reliable contract marker without widening
 * the validation surface that can yield permanent, non-retryable
 * `execution_handler_update_failed`. The currently verified Message and
 * Mention contract remains the existing `message` string plus `user`, `chat`,
 * `eventId`, and Message-only `attachments`.
 *
 * Neither the response nor its generic fallback text carries the message
 * text, the webhook secret, HTTP response bodies, exception details, or any
 * token.
 */
export function buildCliqHandlerScript(params: {
  handlerType: CliqProvisionedHandlerType;
  webhookUrl: string;
  webhookSecret: string;
}): string {
  if (params.handlerType === "participation_handler") {
    return [
      `webhookUrl = "${params.webhookUrl}";`,
      `webhookSecret = "${params.webhookSecret}";`,
      "response = Map();",
      'if (operation == "message_sent")',
      "{",
      "    payload = Map();",
      '    payload.put("handler", "participation");',
      `    payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "${CLIQ_HANDLER_SCHEMA_VERSION}");`,
      '    payload.put("message", data.get("message"));',
      '    if (data.get("time") != null)',
      "    {",
      '        payload.put("time", data.get("time"));',
      "    }",
      '    payload.put("data", data);',
      '    payload.put("user", user);',
      '    payload.put("chat", chat);',
      '    eventId = zoho.currenttime.toString("yyyyMMddHHmmss") + "-" + randomNumber(100000,999999) + randomNumber(100000,999999);',
      '    payload.put("eventId", eventId);',
      "    headers = Map();",
      '    headers.put("Content-Type", "application/json");',
      '    headers.put("x-cliq-webhook-secret", webhookSecret);',
      "    invokeUrl",
      "    [",
      "        url    : webhookUrl",
      "        type   : POST",
      "        body   : payload",
      "        headers: headers",
      "    ];",
      '    response.put("eventId", eventId);',
      "}",
      "return response;",
      "",
    ].join("\n");
  }
  const discriminator = params.handlerType === "message_handler"
    ? "message"
    : params.handlerType === "mention_handler"
      ? "mention"
      : "welcome";
  if (params.handlerType === "welcome_handler") {
    return [
      `webhookUrl = "${params.webhookUrl}";`,
      `webhookSecret = "${params.webhookSecret}";`,
      "",
      "payload = Map();",
      'payload.put("handler", "welcome");',
      `payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "${CLIQ_HANDLER_SCHEMA_VERSION}");`,
      'payload.put("user", user);',
      'payload.put("newuser", newuser);',
      'eventId = zoho.currenttime.toString("yyyyMMddHHmmss") + "-" + randomNumber(100000,999999) + randomNumber(100000,999999);',
      'payload.put("eventId", eventId);',
      "",
      "headers = Map();",
      'headers.put("Content-Type", "application/json");',
      'headers.put("x-cliq-webhook-secret", webhookSecret);',
      "",
      "invokeUrl",
      "[",
      "    url    : webhookUrl",
      "    type   : POST",
      "    body   : payload",
      "    headers: headers",
      "];",
      "",
      "response = Map();",
      'response.put("eventId", eventId);',
      "return response;",
      "",
    ].join("\n");
  }
  const extendedAttributes =
    params.handlerType === "message_handler"
      ? [
          "if (message_details != null)",
          "{",
          '    payload.put("message_details", message_details);',
          "}",
          "if (mentions != null)",
          "{",
          '    payload.put("mentions", mentions);',
          "}",
          "if (links != null)",
          "{",
          '    payload.put("links", links);',
          "}",
          "if (location != null)",
          "{",
          '    payload.put("location", location);',
          "}",
        ].join("\n")
      : [
          "if (message_details != null)",
          "{",
          '    payload.put("message_details", message_details);',
          "}",
          "if (mentions != null)",
          "{",
          '    payload.put("mentions", mentions);',
          "}",
          "if (location != null)",
          "{",
          '    payload.put("location", location);',
          "}",
        ].join("\n");
  const attachments =
    params.handlerType === "message_handler"
      ? 'if (attachments != null)\n{\n    attachmentNames = List();\n    for each attachment in attachments\n    {\n        attachmentNames.add(attachment.getFileName());\n    }\n    payload.put("attachments", attachmentNames);\n}\n'
      : "";
  const multipartMessageDetailsParts = [
    "    if (message_details != null)",
    "    {",
    '        if (message_details.get("time") != null)',
    "        {",
    "            partMessageTime = Map();",
    '            partMessageTime.put("stringPart", "true");',
    '            partMessageTime.put("paramName", "messageTime");',
    '            partMessageTime.put("content", "" + message_details.get("time"));',
    "            requestFiles.add(partMessageTime);",
    "        }",
    '        if (message_details.get("message") != null)',
    "        {",
    '            if (message_details.get("message").get("id") != null)',
    "            {",
    "                partMessageId = Map();",
    '                partMessageId.put("stringPart", "true");',
    '                partMessageId.put("paramName", "messageId");',
    '                partMessageId.put("content", "" + message_details.get("message").get("id"));',
    "                requestFiles.add(partMessageId);",
    "            }",
    "        }",
    "    }",
  ];
  const requestPayload =
    params.handlerType === "message_handler"
      ? [
          "attachmentFiles = List();",
          "if (attachments != null)",
          "{",
          "    for each attachment in attachments",
          "    {",
          "        attachmentFiles.add(attachment);",
          "    }",
          "}",
          "if (attachmentFiles.size() == 0)",
          "{",
          "    delivery = invokeUrl",
          "    [",
          "        url    : webhookUrl",
          "        type   : POST",
          "        body   : payload",
          "        headers: headers",
          "        detailed: true",
          "    ];",
          "    if (delivery.get(\"responseCode\") < 200 || delivery.get(\"responseCode\") > 299)",
          "    {",
          "        response = Map();",
          "        response.put(\"text\", " + CLIQ_DELIVERY_FAILURE_TEXT + ");",
          "    }",
          "}",
          "else",
          "{",
          "    requestFiles = List();",
          "    partHandler = Map();",
          '    partHandler.put("stringPart", "true");',
          '    partHandler.put("paramName", "handler");',
          '    partHandler.put("content", "message");',
          "    requestFiles.add(partHandler);",
          "    partSchema = Map();",
          '    partSchema.put("stringPart", "true");',
          '    partSchema.put("paramName", "handlerSchema");',
          `    partSchema.put("content", "${CLIQ_HANDLER_SCHEMA_VERSION}");`,
          "    requestFiles.add(partSchema);",
          "    partMessage = Map();",
          '    partMessage.put("stringPart", "true");',
          '    partMessage.put("paramName", "message");',
          '    partMessage.put("content", "" + message);',
          "    requestFiles.add(partMessage);",
          "    partEvent = Map();",
          '    partEvent.put("stringPart", "true");',
          '    partEvent.put("paramName", "eventId");',
          '    partEvent.put("content", "" + eventId);',
          "    requestFiles.add(partEvent);",
          "    partUserId = Map();",
          '    partUserId.put("stringPart", "true");',
          '    partUserId.put("paramName", "userId");',
          '    partUserId.put("content", "" + user.get("id"));',
          "    requestFiles.add(partUserId);",
          "    if (user.get(\"name\") != null)",
          "    {",
          "        partUserName = Map();",
          '        partUserName.put("stringPart", "true");',
          '        partUserName.put("paramName", "userName");',
          '        partUserName.put("content", "" + user.get("name"));',
          "        requestFiles.add(partUserName);",
          "    }",
          "    partChatId = Map();",
          '    partChatId.put("stringPart", "true");',
          '    partChatId.put("paramName", "chatId");',
          '    partChatId.put("content", "" + chat.get("id"));',
          "    requestFiles.add(partChatId);",
          "    if (chat.get(\"type\") != null)",
          "    {",
          "        partChatType = Map();",
          '        partChatType.put("stringPart", "true");',
          '        partChatType.put("paramName", "chatType");',
          '        partChatType.put("content", "" + chat.get("type"));',
          "        requestFiles.add(partChatType);",
          "    }",
          ...multipartMessageDetailsParts,
          "    for each attachment in attachmentFiles",
          "    {",
          "        requestFiles.add(attachment);",
          "    }",
          "    delivery = invokeUrl",
          "    [",
          "        url    : webhookUrl",
          "        type   : POST",
          "        files  : requestFiles",
          '        headers: {"x-cliq-webhook-secret":webhookSecret}',
          "        detailed: true",
          "    ];",
          "    if (delivery.get(\"responseCode\") < 200 || delivery.get(\"responseCode\") > 299)",
          "    {",
          "        response = Map();",
          "        response.put(\"text\", " + CLIQ_DELIVERY_FAILURE_TEXT + ");",
          "    }",
          "}",
        ].join("\n")
      : [
          "delivery = invokeUrl",
          "[",
          "    url    : webhookUrl",
          "    type   : POST",
          "    body   : payload",
          "    headers: headers",
          "    detailed: true",
          "];",
          "if (delivery.get(\"responseCode\") < 200 || delivery.get(\"responseCode\") > 299)",
          "{",
          "    response = Map();",
          "    response.put(\"text\", " + CLIQ_DELIVERY_FAILURE_TEXT + ");",
          "}",
        ].join("\n");
  return [
    `webhookUrl = "${params.webhookUrl}";`,
    `webhookSecret = "${params.webhookSecret}";`,
    "",
    "payload = Map();",
    `payload.put("handler", "${discriminator}");`,
    `payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "${CLIQ_HANDLER_SCHEMA_VERSION}");`,
    'payload.put("message", message);',
    'payload.put("user", user);',
    'payload.put("chat", chat);',
    extendedAttributes,
    'eventId = zoho.currenttime.toString("yyyyMMddHHmmss") + "-" + randomNumber(100000,999999) + randomNumber(100000,999999);',
    'payload.put("eventId", eventId);',
    attachments,
    "headers = Map();",
    'headers.put("Content-Type", "application/json");',
    'headers.put("x-cliq-webhook-secret", webhookSecret);',
    "",
    "response = Map();",
    'response.put("eventId", eventId);',
    "try",
    "{",
    ...requestPayload.split("\n").map((line) => (line.length > 0 ? `    ${line}` : line)),
    "}",
    "catch (e)",
    "{",
    "    response = Map();",
    "    response.put(\"text\", " + CLIQ_DELIVERY_FAILURE_TEXT + ");",
    "}",
    "return response;",
    "",
  ].join("\n");
}

/**
 * Zoho's generic create failure. Live rollouts showed the Message Handler
 * accepting a full script while the Mention Handler answered `operation_failed`
 * for the same strategy; creating a minimal handler and then `PATCH`ing the
 * real script succeeded immediately. The fallback is deliberately keyed to
 * this one code so an unrelated failure (a scope problem, say) is reported
 * rather than retried through a different path.
 */
const CLIQ_GENERIC_CREATE_FAILURE = "operation_failed";

/**
 * `execution_handler_update_failed` is NOT reliably transient: the Mention
 * Handler does not expose `attachments`, so a script referencing it fails
 * validation on every attempt. Retrying alone never fixes it.
 */
const CLIQ_SCRIPT_VALIDITY_FAILURE = "execution_handler_update_failed";

export function isRetryableCliqProvisioningFailure(code: string | undefined): boolean {
  if (!code) return false;
  if (code === CLIQ_SCRIPT_VALIDITY_FAILURE) return false;
  return /timeout|rate_limit|temporarily|internal_error/i.test(code);
}

export type CliqHandlerApplyOutcome =
  | "created"
  | "created_via_patch_fallback"
  | "repaired"
  | "failed"
  | "skipped_unconfirmed"
  | "skipped_blocked"
  | "skipped_in_sync";

export interface CliqHandlerApplyResult {
  type: CliqProvisionedHandlerType;
  outcome: CliqHandlerApplyOutcome;
  /** Redacted explanation. Never contains a script body or secret. */
  detail: string;
  /** Whether the handler was read back and matched the intended values. */
  verified?: boolean;
  retryable?: boolean;
}

export interface CliqProvisioningApplyReport {
  ok: boolean;
  applied: boolean;
  results: CliqHandlerApplyResult[];
}

export interface CliqProvisioningWriter {
  createHandler(
    handlerType: string,
    botId: string,
    script: string,
  ): Promise<{ ok: boolean; code?: string; detail?: string }>;
  updateHandler(
    handlerType: string,
    botId: string,
    script: string,
  ): Promise<{ ok: boolean; code?: string; detail?: string }>;
  readHandlerScript(
    handlerType: string,
    botId?: string,
  ): Promise<{ script?: string; error?: string }>;
}

/** A syntactically valid placeholder used only by the create-then-PATCH fallback. */
function minimalHandlerScript(): string {
  return ["response = Map();", "return response;", ""].join("\n");
}

function sameWebhookUrl(a: string, b: string): boolean {
  const normalize = (raw: string): string => {
    try {
      const url = new URL(raw);
      return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
    } catch {
      return raw.trim().replace(/\/+$/, "");
    }
  };
  return normalize(a) === normalize(b);
}

function label(type: string): string {
  return type.replace(/_/g, " ");
}

function classifyHandler(params: {
  type: CliqProvisionedHandlerType;
  read: { script?: string; error?: string; errorCode?: string };
  configSecret: string;
  expectedUrl: string;
}): CliqHandlerPlanItem {
  const name = label(params.type);
  const { read } = params;
  if (read.error || typeof read.script !== "string" || read.script.length === 0) {
    // HTTP 404 and Zoho's stable execution_handler_not_found code both mean
    // the handler is absent. A bare HTTP 400 does not: other 400 codes leave
    // the stored state unknown and must not authorise a write.
    const missing = read.errorCode?.trim().toLowerCase() === "execution_handler_not_found"
      || /404|not[ _]found/i.test(read.error ?? "");
    return missing
      ? {
          type: params.type,
          action: "create",
          conflict: "missing",
          reason: `${name} does not exist on the bot and would be created`,
          requiresConfirmation: true,
        }
      : {
          type: params.type,
          action: "blocked",
          conflict: "unreadable",
          reason: `${name} could not be read (${read.error ?? "no script body was returned"}), so its state is unknown and no change is proposed`,
          requiresConfirmation: false,
        };
  }
  const handlerUrl = extractDelugeStringAssignment(read.script, "webhookUrl");
  const handlerSecret = extractDelugeStringAssignment(read.script, "webhookSecret");
  if (handlerUrl === null || handlerSecret === null) {
    return {
      type: params.type,
      action: "repair",
      conflict: "unrecognised_script",
      reason: `${name} does not declare recognisable webhookUrl/webhookSecret literals, so it looks hand-written and is never replaced without explicit confirmation`,
      requiresConfirmation: true,
    };
  }
  if (!sameWebhookUrl(handlerUrl, params.expectedUrl)) {
    return {
      type: params.type,
      action: "repair",
      conflict: "url_mismatch",
      reason: `${name} posts to a different webhook URL than the configured publicWebhookUrl`,
      requiresConfirmation: true,
    };
  }
  if (handlerSecret !== params.configSecret) {
    // The exact state observed on a real rollout: the bot and handlers looked
    // correct and the URL matched, but Zoho held a different secret, so every
    // real inbound message would have been rejected with 401.
    return {
      type: params.type,
      action: "repair",
      conflict: "secret_mismatch",
      reason: `${name} carries a webhook secret that differs from the configured one (handler ${fingerprintCliqSecret(handlerSecret)} vs config ${fingerprintCliqSecret(params.configSecret)}); a matching URL is not proof this handler belongs to this deployment`,
      requiresConfirmation: true,
    };
  }
  if (!read.script.includes('payload.put("eventId"')) {
    return {
      type: params.type,
      action: "repair",
      conflict: "stale_script",
      reason: `${name} does not forward a per-execution eventId, so repeated identical messages can be dropped by OpenClaw inbound dedupe`,
      requiresConfirmation: true,
    };
  }
  if (!read.script.includes('response.put("eventId"')) {
    // Issue #231: without the echo every Zoho execution row reads
    // `output: "{}"`, so a delivered message and a handler that returned
    // before `invokeUrl` look identical in the only log Zoho exposes.
    return {
      type: params.type,
      action: "repair",
      conflict: "stale_script",
      reason: `${name} does not return its eventId, so its Zoho execution rows stay "{}" and cannot be correlated with gateway logs when a message does not become a turn`,
      requiresConfirmation: true,
    };
  }
  const handlerSchema = extractDelugePayloadPutStringLiteral(
    read.script,
    CLIQ_HANDLER_SCHEMA_FIELD,
  );
  if (handlerSchema !== CLIQ_HANDLER_SCHEMA_VERSION) {
    const observed = handlerSchema === null ? "no handlerSchema marker" : `handlerSchema ${handlerSchema}`;
    return {
      type: params.type,
      action: "repair",
      conflict: "stale_script",
      reason: `${name} carries ${observed}; it must post handlerSchema ${CLIQ_HANDLER_SCHEMA_VERSION} so the gateway can identify the Zoho-held payload contract. Run the confirmation-gated handler repair; a plugin upgrade or gateway restart does not update Zoho's stored script`,
      requiresConfirmation: true,
    };
  }
  if (!hasCliqDeliveryFailureFallback(read.script, params.type)) {
    return {
      type: params.type,
      action: "repair",
      conflict: "stale_script",
      reason: `${name} lacks the webhook status/exception fallback, so a rejected or unreachable webhook leaves the user in silence. Run the confirmation-gated handler repair; a plugin upgrade or gateway restart does not update Zoho's stored script`,
      requiresConfirmation: true,
    };
  }
  if (!hasCliqFullPayloadForwarding(read.script, params.type)) {
    return {
      type: params.type,
      action: "repair",
      conflict: "stale_script",
      reason: `${name} does not forward the full ${CLIQ_HANDLER_SCHEMA_VERSION} handler payload (message_details for Message/Mention; data and time for Participation). Run the confirmation-gated handler repair; a plugin upgrade or gateway restart does not update Zoho's stored script`,
      requiresConfirmation: true,
    };
  }
  if (
    params.type === "message_handler" &&
    !hasDelugeMultipartFiles(read.script)
  ) {
    return {
      type: params.type,
      action: "repair",
      conflict: "stale_script",
      reason: `${name} serializes attachment objects into JSON only, so Cliq voice/file bytes can collapse to a display name; it must forward Message-handler attachments as multipart files`,
      requiresConfirmation: true,
    };
  }
  return {
    type: params.type,
    action: "none",
    reason: `${name} already posts to the configured URL with the configured secret`,
    requiresConfirmation: false,
  };
}

function blocked(
  configuredUniqueName: string,
  evidence: string[],
  botId?: string,
): CliqProvisioningPlan {
  return { status: "blocked", botId, configuredUniqueName, items: [], evidence };
}

/**
 * Produce a read-only provisioning plan. Performs no mutation and returns
 * only redacted evidence; applying a plan is a separate, confirmation-gated
 * step.
 */
export async function planCliqHandlerProvisioning(params: {
  account: { botId: string; webhookSecret?: string };
  publicWebhookUrl?: string;
  reader: CliqProvisioningReader;
  includeWelcome?: boolean;
}): Promise<CliqProvisioningPlan> {
  const configuredUniqueName = params.account.botId.trim();
  const configSecret = params.account.webhookSecret?.trim() ?? "";
  const expectedUrl = params.publicWebhookUrl?.trim() ?? "";
  if (!configSecret) {
    return blocked(configuredUniqueName, [
      "no webhookSecret is configured, so there is no value to provision into the Zoho handlers",
    ]);
  }
  if (!expectedUrl) {
    return blocked(configuredUniqueName, [
      "no publicWebhookUrl is configured, so the handler target URL is unknown",
    ]);
  }
  const resolved = await resolveCliqInternalBotId({
    configuredId: configuredUniqueName,
    listBots: params.reader.listBots,
  });
  if (!resolved.ok) {
    return blocked(configuredUniqueName, [resolved.reason]);
  }
  const items: CliqHandlerPlanItem[] = [];
  const handlerTypes: CliqProvisionedHandlerType[] = [
    ...CLIQ_INBOUND_HANDLER_TYPES,
    ...(params.includeWelcome ? (["welcome_handler"] as const) : []),
  ];
  for (const type of handlerTypes) {
    let read: { script?: string; error?: string };
    try {
      read = await params.reader.readHandlerScript(type, resolved.botId);
    } catch {
      read = { error: "the handler read threw an unexpected error" };
    }
    items.push(classifyHandler({ type, read, configSecret, expectedUrl }));
  }
  const status: CliqProvisioningStatus = items.some((item) => item.action === "blocked")
    ? "blocked"
    : items.some((item) => item.conflict && item.conflict !== "missing")
      ? "conflict"
      : items.some((item) => item.action !== "none")
        ? "changes_required"
        : "in_sync";
  return {
    status,
    botId: resolved.botId,
    configuredUniqueName,
    items,
    evidence: items.map((item) => `${item.type}: ${item.reason}`),
  };
}

/**
 * Apply a plan. Mutates Zoho only for items that need it AND only when the
 * caller passes explicit confirmation; a `blocked` item is never written,
 * because unknown handler state must not authorise an overwrite. Every
 * mutation is followed by a read-back so success means "Zoho stored what we
 * intended", not merely "the API returned 2xx".
 */
export async function applyCliqHandlerProvisioning(params: {
  plan: CliqProvisioningPlan;
  account: { botId: string; webhookSecret?: string };
  publicWebhookUrl?: string;
  confirmed: boolean;
  writer: CliqProvisioningWriter;
}): Promise<CliqProvisioningApplyReport> {
  const botId = params.plan.botId;
  const secret = params.account.webhookSecret?.trim() ?? "";
  const url = params.publicWebhookUrl?.trim() ?? "";
  const results: CliqHandlerApplyResult[] = [];
  let applied = false;

  for (const item of params.plan.items) {
    if (item.action === "none") {
      results.push({
        type: item.type,
        outcome: "skipped_in_sync",
        detail: `${label(item.type)} already matches the configured URL and secret`,
      });
      continue;
    }
    if (item.action === "blocked") {
      results.push({
        type: item.type,
        outcome: "skipped_blocked",
        detail: `${label(item.type)} was not changed because its current state could not be read`,
      });
      continue;
    }
    if (!params.confirmed) {
      results.push({
        type: item.type,
        outcome: "skipped_unconfirmed",
        detail: `${label(item.type)} needs an explicit confirmation before Zoho-held code is changed`,
      });
      continue;
    }
    if (!botId || !secret || !url) {
      results.push({
        type: item.type,
        outcome: "failed",
        detail: `${label(item.type)} could not be provisioned because the bot id, secret, or public URL was unavailable`,
        retryable: false,
      });
      continue;
    }

    const script = buildCliqHandlerScript({
      handlerType: item.type,
      webhookUrl: url,
      webhookSecret: secret,
    });
    let outcome: CliqHandlerApplyOutcome | undefined;
    let failureCode: string | undefined;

    if (item.action === "create") {
      const created = await params.writer.createHandler(item.type, botId, script);
      if (created.ok) {
        outcome = "created";
      } else if (created.code === CLIQ_GENERIC_CREATE_FAILURE) {
        // Known Zoho behaviour: full-script create can fail generically while
        // minimal-create followed by PATCH succeeds.
        const minimal = await params.writer.createHandler(item.type, botId, minimalHandlerScript());
        if (minimal.ok) {
          const patched = await params.writer.updateHandler(item.type, botId, script);
          if (patched.ok) outcome = "created_via_patch_fallback";
          else failureCode = patched.code;
        } else {
          failureCode = minimal.code;
        }
      } else {
        failureCode = created.code;
      }
    } else {
      const patched = await params.writer.updateHandler(item.type, botId, script);
      if (patched.ok) outcome = "repaired";
      else failureCode = patched.code;
    }

    if (!outcome) {
      const scriptValidity = failureCode === CLIQ_SCRIPT_VALIDITY_FAILURE;
      results.push({
        type: item.type,
        outcome: "failed",
        detail: scriptValidity
          ? `${label(item.type)} was rejected with ${CLIQ_SCRIPT_VALIDITY_FAILURE}; this usually means the script references a parameter this handler does not receive, so it is a script-validity fault rather than a transient error`
          : `${label(item.type)} could not be provisioned (Zoho reported ${failureCode ?? "an unspecified failure"})`,
        retryable: isRetryableCliqProvisioningFailure(failureCode),
      });
      continue;
    }

    applied = true;
    const readBack = await params.writer.readHandlerScript(item.type, botId);
    const storedUrl = readBack.script
      ? extractDelugeStringAssignment(readBack.script, "webhookUrl")
      : null;
    const storedSecret = readBack.script
      ? extractDelugeStringAssignment(readBack.script, "webhookSecret")
      : null;
    const storedSchema = readBack.script
      ? extractDelugePayloadPutStringLiteral(readBack.script, CLIQ_HANDLER_SCHEMA_FIELD)
      : null;
    const verified =
      storedUrl !== null &&
      storedSecret !== null &&
      sameWebhookUrl(storedUrl, url) &&
      storedSecret === secret &&
      storedSchema === CLIQ_HANDLER_SCHEMA_VERSION &&
      (readBack.script ? hasCliqDeliveryFailureFallback(readBack.script, item.type) : false) &&
      (readBack.script ? hasCliqFullPayloadForwarding(readBack.script, item.type) : false);
    results.push({
      type: item.type,
      outcome,
      detail: verified
        ? `${label(item.type)} was ${outcome === "created_via_patch_fallback" ? "created through the minimal-create-then-PATCH fallback" : outcome} and read back with the configured URL, secret, and handler schema ${CLIQ_HANDLER_SCHEMA_VERSION}`
        : `${label(item.type)} was written but the read-back did not match the configured URL, secret, and handler schema ${CLIQ_HANDLER_SCHEMA_VERSION}`,
      verified,
    });
  }

  const ok = results.every(
    (result) => result.outcome !== "failed" && result.verified !== false,
  );
  return { ok, applied, results };
}
