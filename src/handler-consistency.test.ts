import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkCliqHandlerConsistency,
  classifyCliqHandlerReadProblem,
  createCliqHandlerScriptReader,
  extractDelugeStringAssignment,
  fingerprintCliqSecret,
  inspectCliqHandlerContentShapeCoverage,
  proposeCliqHandlerUrlAdoption,
} from "./handler-consistency.js";
import {
  CLIQ_HANDLER_SCHEMA_FIELD,
  CLIQ_HANDLER_SCHEMA_VERSION,
  extractDelugePayloadPutStringLiteral,
} from "./handler-schema.js";
import { formatCliqPreflightReport } from "./webhook-preflight.js";

const HOOK_URL = "https://agent.example.com/cliq/webhook";
const SECRET = "configured-secret-value";

function script(
  secret = SECRET,
  url = HOOK_URL,
  extra = `payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "${CLIQ_HANDLER_SCHEMA_VERSION}");\npayload.put("eventId", eventId);\npayload.put("message_details", message_details);\npayload.put("data", data);\npayload.put("time", data.get("time"));\nresponse.put("eventId", eventId);\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];\nif (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}\ntry\n{\n}\ncatch (e)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}`,
): string {
  return `webhookUrl = "${url}";\nwebhookSecret = "${secret}";\n${extra}\npayload = Map();`;
}

function handlers(messageScript: string, mentionScript = messageScript, participationScript = messageScript) {
  return [
    { type: "message_handler", script: messageScript },
    { type: "mention_handler", script: mentionScript },
    { type: "participation_handler", script: participationScript },
  ];
}

describe("inspectCliqHandlerContentShapeCoverage (issue #225)", () => {
  it("reports reply/quote and forwarded-message fields as uncovered when the generated-shape handler omits them", () => {
    const result = inspectCliqHandlerContentShapeCoverage(handlers(script()));

    expect(result.status).toBe("uncovered");
    // The fixture only declares eventId, which proves the extractor reports
    // only literal `payload.put` keys rather than inferring a full handler.
    expect(result.detail).toContain("base fields [eventId]");
    expect(result.detail).toContain("reply/quote fields [none]");
    expect(result.detail).toContain("forwarded-message fields [none]");
    expect(result.detail).toMatch(/cannot synthesize native Cliq reply\/quote or forward metadata/i);
    expect(result.detail).not.toContain(SECRET);
  });

  it("names static declarations without upgrading them to live coverage", () => {
    const contentFields = [
      'payload.put("reply_to", reply_to);',
      'payload.put("forwarded_message", forwarded_message);',
    ].join("\n");
    const result = inspectCliqHandlerContentShapeCoverage(
      handlers(script(SECRET, HOOK_URL, `${contentFields}\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);`)),
    );

    expect(result.status).toBe("declared_unexercised");
    expect(result.detail).toContain("reply/quote fields [reply_to]");
    expect(result.detail).toContain("forwarded-message fields [forwarded_message]");
    expect(result.detail).toMatch(/static only/i);
    expect(result.detail).toMatch(/does not claim native reply\/quote or forward delivery/i);
  });

  it("reports history_recovery_configured only when history recovery is requested and every handler was read", () => {
    const recovered = inspectCliqHandlerContentShapeCoverage(handlers(script()), { historyRecovery: true });
    expect(recovered.status).toBe("history_recovery_configured");
    expect(recovered.detail).toContain("reply/quote fields [none]");
    expect(recovered.detail).not.toContain(SECRET);

    const unreadable = inspectCliqHandlerContentShapeCoverage(
      [
        { type: "message_handler", script: script() },
        { type: "mention_handler", error: "HTTP 403" },
      ],
      { historyRecovery: true },
    );
    expect(unreadable.status).toBe("unknown");
  });

  it("keeps content-shape coverage unknown when a handler cannot be read", () => {
    const result = inspectCliqHandlerContentShapeCoverage([
      { type: "message_handler", script: script() },
      { type: "mention_handler", error: "HTTP 403" },
    ]);

    expect(result.status).toBe("unknown");
    expect(result.detail).toMatch(/mention handler could not be read/i);
    expect(result.detail).not.toContain(SECRET);
  });
});

describe("checkCliqHandlerConsistency (issue #124)", () => {
  it("passes when both handler secrets and URLs match config", () => {
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script()),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("pass");
    expect(result.detail).toContain(fingerprintCliqSecret(SECRET));
    expect(result.detail).not.toContain(SECRET);
  });

  it("fails a generated Message Handler that reduces attachments to JSON names only", () => {
    const message = [
      script(),
      'payload.put("attachments", attachments);',
    ].join("\n");
    const result = checkCliqHandlerConsistency({
      handlers: handlers(message, script()),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/does not forward.*multipart files/i);
    expect(result.detail).not.toContain(SECRET);
  });

  it("passes a generated Message Handler with Zoho-formatted Deluge whitespace", () => {
    const zohoFormattedMessage = [
      `webhookUrl = "${HOOK_URL}";`,
      `webhookSecret = "${SECRET}";`,
      'payload = Map();',
      'payload.put("handler","message");',
      'payload.put("handlerSchema","v7");',
      'payload.put("message_details",message_details);',
      'payload.put("eventId",eventId);',
      'response = Map();',
      'response.put("eventId",eventId);',
      'partHandler = Map();',
      'partHandler.put("stringPart","true");',
      'partHandler.put("paramName","handler");',
      'partHandler.put("content","message");',
      'requestFiles = List();',
      'requestFiles.add(partHandler);',
      'invokeurl',
      '[',
      '\turl :webhookUrl',
      '\ttype :POST',
      '\theaders:{"x-cliq-webhook-secret":webhookSecret}',
      '\tfiles:requestFiles',
      ']',
      'delivery = invokeUrl [url: webhookUrl type: POST files: requestFiles headers: headers detailed: true];',
      'if (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299) { response = Map(); response.put("text", "Ref " + eventId); }',
      'try { } catch (e) { response = Map(); response.put("text", "Ref " + eventId); }',
      'return response;',
    ].join("\n");
    const result = checkCliqHandlerConsistency({
      handlers: handlers(zohoFormattedMessage, script(), script()),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(result.status).toBe("pass");
  });

  it("rejects an unrenderable fallback with eventId and text in the same map", () => {
    const unrenderable = script().replace(/response = Map\(\);\s*(?=response\.put\("text")/g, "");
    const result = checkCliqHandlerConsistency({
      handlers: handlers(unrenderable),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/lacks the webhook status\/exception fallback/i);
  });

  it("fails a generated handler whose v7 marker lacks the delivery fallback", () => {
    const noFallback = script().split("\ndelivery = invokeUrl")[0]!;
    const result = checkCliqHandlerConsistency({
      handlers: handlers(noFallback),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/lacks the webhook status\/exception fallback/i);
    expect(result.detail).not.toContain(SECRET);
  });

  it("fails and names the handler when config and handler secrets differ", () => {
    const handlerSecret = "zoho-held-different-secret";
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script(handlerSecret), script()),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/message handler holds a different webhook secret/i);
    expect(result.detail).toContain(fingerprintCliqSecret(SECRET));
    expect(result.detail).toContain(fingerprintCliqSecret(handlerSecret));
    expect(result.detail).not.toContain(SECRET);
    expect(result.detail).not.toContain(handlerSecret);
  });

  it("fails when the two handlers hold different secrets", () => {
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script("message-secret"), script("mention-secret")),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/handlers do not agree with each other/i);
    expect(result.detail).toMatch(/message handler=sha256:/i);
    expect(result.detail).toMatch(/mention handler=sha256:/i);
  });

  it("fails when a matching handler still omits eventId (issue #204)", () => {
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script(SECRET, HOOK_URL, "")),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/eventId/i);
    expect(result.detail).not.toContain(SECRET);
  });

  it("fails when an otherwise-current handler omits the schema marker and names the repair (#228)", () => {
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script(SECRET, HOOK_URL, 'payload.put("eventId", eventId);\nresponse.put("eventId", eventId);')),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/no recognisable handlerSchema literal/i);
    expect(result.detail).toMatch(new RegExp(`expected handlerSchema "${CLIQ_HANDLER_SCHEMA_VERSION}"`));
    expect(result.detail).toMatch(/openclaw setup|confirmation-gated handler repair/i);
    expect(result.detail).not.toContain(SECRET);
  });

  it("fails an unsupported schema marker without exposing secrets (#228)", () => {
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script(SECRET, HOOK_URL, 'payload.put("handlerSchema", "v999");\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);')),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("fail");
    expect(result.detail).toContain('handlerSchema "v999"');
    expect(result.detail).toContain(`handlerSchema "${CLIQ_HANDLER_SCHEMA_VERSION}"`);
    expect(result.detail).not.toContain(SECRET);
  });

  it("fails when a matching handler forwards eventId but still returns a bare map (issue #231)", () => {
    // The pre-#231 generated script: it posts eventId, then returns a bare map.
    const result = checkCliqHandlerConsistency({
      handlers: handlers(
        script(SECRET, HOOK_URL, 'payload.put("eventId", eventId);'),
      ),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/does not return its eventId/i);
    expect(result.detail).not.toContain(SECRET);
  });

  it("fails and names the handler when its webhook URL differs", () => {
    const oldUrl = "https://old-agent.example.com/cliq/webhook";
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script(SECRET, oldUrl), script()),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/message handler posts to/i);
    expect(result.detail).toContain(oldUrl);
    expect(result.detail).toContain(HOOK_URL);
  });

  it("skips when Bots.READ could not read the handlers", () => {
    const result = checkCliqHandlerConsistency({
      handlers: [
        { type: "message_handler", error: "HTTP 403 — missing ZohoCliq.Bots.READ" },
        { type: "mention_handler", error: "HTTP 403 — missing ZohoCliq.Bots.READ" },
      ],
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("skipped");
    expect(result.detail).toMatch(/could not be (completely )?compared/i);
    expect(result.detail).toMatch(/Bots\.READ/i);
  });

  it("skips when the handler scripts use an unrecognised shape", () => {
    const result = checkCliqHandlerConsistency({
      handlers: handlers(`secret = zoho.vault.get("hook");\nurl = "${HOOK_URL}";`),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("skipped");
    expect(result.detail).toMatch(/unrecognised|recognisable/i);
    expect(result.detail).not.toContain(SECRET);
  });

  it("skips when no botId is configured", () => {
    const reader = createCliqHandlerScriptReader({
      account: { botId: "" },
      readHandlerScript: vi.fn(),
      listBots: vi.fn(async () => []),
    });

    expect(reader).toBeNull();
  });

  it("resolves a configured unique name to the internal bot id before reading handlers (issue #149)", async () => {
    const readHandlerScript = vi.fn(
      async (_type: string, _botId?: string) => ({ script: script() }),
    );
    const listBots = vi.fn(async () => [
      { id: "b-464329000000074001", unique_name: "franzi" },
    ]);
    const reader = createCliqHandlerScriptReader({
      account: { botId: "franzi" },
      readHandlerScript,
      listBots,
    });

    const first = await reader!();
    const second = await reader!();
    expect(first.every((record) => typeof record.script === "string")).toBe(true);
    expect(second.every((record) => typeof record.script === "string")).toBe(true);
    expect(readHandlerScript).toHaveBeenCalledTimes(6);
    for (const call of readHandlerScript.mock.calls) {
      expect(call[1]).toBe("b-464329000000074001");
    }
    expect(listBots).toHaveBeenCalledTimes(1);
  });

  it("passes an already-internal bot id straight through without a lookup", async () => {
    const readHandlerScript = vi.fn(
      async (_type: string, _botId?: string) => ({ script: script() }),
    );
    const listBots = vi.fn(async () => []);
    const reader = createCliqHandlerScriptReader({
      account: { botId: "b-464329000000074001" },
      readHandlerScript,
      listBots,
    });

    await reader!();
    expect(listBots).not.toHaveBeenCalled();
    expect(readHandlerScript.mock.calls[0][1]).toBe("b-464329000000074001");
  });

  it("degrades to a skipped comparison, never a pass, when the bot id cannot be resolved", async () => {
    const readHandlerScript = vi.fn(async () => ({ script: script() }));
    const reader = createCliqHandlerScriptReader({
      account: { botId: "franzi" },
      readHandlerScript,
      listBots: vi.fn(async () => []),
    });

    const records = await reader!();
    expect(readHandlerScript).not.toHaveBeenCalled();
    expect(records).toHaveLength(3);
    expect(records[0].error).toMatch(/unique name/i);
    const diagnostic = checkCliqHandlerConsistency({
      handlers: records,
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(diagnostic.status).toBe("skipped");
  });

  it("never leaks a raw Zoho body when bot id resolution fails", async () => {
    const leaked = '{"webhookSecret":"live-secret","access_token":"tok-123"}';
    const reader = createCliqHandlerScriptReader({
      account: { botId: "franzi" },
      readHandlerScript: vi.fn(async () => ({ script: script() })),
      listBots: vi.fn(async () => {
        throw new Error(`GET /api/v3/bots failed (500): ${leaked}`);
      }),
    });

    const records = await reader!();
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain("live-secret");
    expect(serialized).not.toContain("tok-123");
    expect(serialized).not.toContain(leaked);
  });

  it("skips when the configured secret is unavailable", () => {
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script()),
      configSecret: undefined,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("skipped");
    expect(result.detail).toMatch(/no webhookSecret/i);
  });

  it("accepts equivalent URLs with a trailing slash", () => {
    const result = checkCliqHandlerConsistency({
      handlers: handlers(script(SECRET, `${HOOK_URL}/`)),
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });

    expect(result.status).toBe("pass");
  });

  it("extracts only a line-level quoted Deluge assignment", () => {
    expect(extractDelugeStringAssignment(script(), "webhookSecret")).toBe(SECRET);
    expect(
      extractDelugeStringAssignment(`// webhookSecret = "fake";\nvalue = "x";`, "webhookSecret"),
    ).toBeNull();
    expect(extractDelugeStringAssignment("webhookSecret = zoho.vault.get();", "webhookSecret")).toBeNull();
    expect(extractDelugePayloadPutStringLiteral(script(), CLIQ_HANDLER_SCHEMA_FIELD)).toBe(CLIQ_HANDLER_SCHEMA_VERSION);
    expect(extractDelugePayloadPutStringLiteral('// payload.put("handlerSchema", "v999");', CLIQ_HANDLER_SCHEMA_FIELD)).toBeNull();
    expect(extractDelugePayloadPutStringLiteral('payload.put("handlerSchema", schema);', CLIQ_HANDLER_SCHEMA_FIELD)).toBeNull();
  });

  it("reads Message and Mention handlers without leaking thrown error text", async () => {
    const leaked = "secret leaked from a thrown Zoho body";
    const readHandlerScript = vi.fn(async (type: string) => {
      if (type === "message_handler") return { script: script() };
      throw new Error(leaked);
    });
    const reader = createCliqHandlerScriptReader({
      account: { botId: "b-1" },
      readHandlerScript,
      listBots: vi.fn(async () => []),
    });

    const result = await reader!();
    expect(readHandlerScript).toHaveBeenCalledTimes(3);
    expect(result[0]).toEqual({ type: "message_handler", script: script(), error: undefined });
    expect(result[1]).toEqual({
      type: "mention_handler",
      error: "the handler read threw an unexpected error",
    });
    expect(JSON.stringify(result[1])).not.toContain(leaked);
    const diagnostic = checkCliqHandlerConsistency({
      handlers: result,
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(diagnostic.status).toBe("skipped");
    expect(diagnostic.detail).not.toContain(SECRET);
    expect(diagnostic.detail).not.toContain(leaked);
  });

  it("warns that a green preflight with a skipped check does not prove Zoho has the same secret", () => {
    const lines = formatCliqPreflightReport({
      ok: true,
      url: HOOK_URL,
      nonce: "n",
      dispatched: false,
      stages: [
        {
          id: "handler_secret",
          label: "Zoho handler secret and URL consistency",
          status: "skipped",
          detail: "not read",
        },
      ],
    });

    expect(lines.join("\n")).toMatch(/does NOT prove Zoho holds the same webhook secret/i);
    const readme = readFileSync(join(new URL(".", import.meta.url).pathname, "..", "README.md"), "utf8");
    expect(readme).toMatch(/does \*\*not\*\* prove Zoho holds/i);
  });
});

describe("proposeCliqHandlerUrlAdoption (issue #172)", () => {
  it("proposes the URL when both handlers agree on one valid HTTPS /cliq/webhook and matching secrets", () => {
    const result = proposeCliqHandlerUrlAdoption({
      handlers: handlers(script()),
      configSecret: SECRET,
    });
    expect(result).toEqual({ ok: true, url: HOOK_URL });
  });

  it("canonicalizes a trailing slash and host case without guessing a different host", () => {
    const result = proposeCliqHandlerUrlAdoption({
      handlers: handlers(
        script(SECRET, "https://AGENT.example.com/cliq/webhook/"),
        script(SECRET, "https://agent.example.com/cliq/webhook"),
      ),
      configSecret: SECRET,
    });
    expect(result).toEqual({ ok: true, url: HOOK_URL });
  });

  it("refuses when the two handlers post to different URLs", () => {
    const other = "https://other.example.com/cliq/webhook";
    const result = proposeCliqHandlerUrlAdoption({
      handlers: handlers(script(SECRET, other), script()),
      configSecret: SECRET,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/do not agree/i);
    expect(result.reason).toContain(other);
    expect(result.reason).toContain(HOOK_URL);
    expect(result.reason).not.toContain(SECRET);
  });

  it("refuses handler URLs that differ by query string", () => {
    const result = proposeCliqHandlerUrlAdoption({
      handlers: handlers(
        script(SECRET, `${HOOK_URL}?source=message`),
        script(SECRET, `${HOOK_URL}?source=mention`),
      ),
      configSecret: SECRET,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/do not agree/i);
  });

  it("refuses when a handler URL is missing or unrecognised", () => {
    const result = proposeCliqHandlerUrlAdoption({
      handlers: handlers(`webhookSecret = "${SECRET}";\npayload = Map();`),
      configSecret: SECRET,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/webhookUrl/i);
    expect(result.reason).not.toContain(SECRET);
  });

  it("refuses an http or non-/cliq/webhook handler URL", () => {
    const http = proposeCliqHandlerUrlAdoption({
      handlers: handlers(script(SECRET, "http://agent.example.com/cliq/webhook")),
      configSecret: SECRET,
    });
    const path = proposeCliqHandlerUrlAdoption({
      handlers: handlers(script(SECRET, "https://agent.example.com/hooks/cliq")),
      configSecret: SECRET,
    });
    expect(http.ok).toBe(false);
    expect(path.ok).toBe(false);
    if (!http.ok) expect(http.reason).toMatch(/https/i);
    if (!path.ok) expect(path.reason).toMatch(/\/cliq\/webhook/);
  });

  it("refuses when handler secret fingerprints do not match the configured webhookSecret", () => {
    const handlerSecret = "zoho-held-different-secret";
    const result = proposeCliqHandlerUrlAdoption({
      handlers: handlers(script(handlerSecret)),
      configSecret: SECRET,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/secret/i);
    expect(result.reason).toContain(fingerprintCliqSecret(SECRET));
    expect(result.reason).toContain(fingerprintCliqSecret(handlerSecret));
    expect(result.reason).not.toContain(SECRET);
    expect(result.reason).not.toContain(handlerSecret);
  });

  it("refuses when only one inbound handler could be read", () => {
    const result = proposeCliqHandlerUrlAdoption({
      handlers: [{ type: "message_handler", script: script() }],
      configSecret: SECRET,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/mention/i);
  });
});

describe("handler-read classification (issue #249)", () => {
  const notProvisioned = {
    error: "Zoho answered HTTP 400",
    errorCode: "execution_handler_not_found",
    errorStatus: 400,
  };

  it("classifies execution_handler_not_found as an unprovisioned handler, not a scope failure", () => {
    expect(classifyCliqHandlerReadProblem(notProvisioned)).toBe("handler_not_provisioned");
  });

  it("classifies a 401 and an explicit scope code as a consent failure", () => {
    expect(
      classifyCliqHandlerReadProblem({ error: "Zoho refused the read with HTTP 401", errorStatus: 401 }),
    ).toBe("missing_scope");
    expect(
      classifyCliqHandlerReadProblem({
        error: "could not mint a ZohoCliq.Bots.READ access token",
        errorCode: "missing_scope",
      }),
    ).toBe("missing_scope");
  });

  it("leaves any other failure unreadable rather than guessing a cause", () => {
    expect(classifyCliqHandlerReadProblem({ error: "Zoho answered HTTP 500", errorStatus: 500 })).toBe(
      "unreadable",
    );
  });

  it("reports an unprovisioned handler as such and never as a missing script body", () => {
    const result = checkCliqHandlerConsistency({
      handlers: [
        { type: "message_handler", ...notProvisioned },
        { type: "mention_handler", ...notProvisioned },
      ],
      configSecret: SECRET,
    });
    expect(result.status).toBe("skipped");
    expect(result.readProblem).toBe("handler_not_provisioned");
    expect(result.detail).toMatch(/not provisioned yet/i);
    expect(result.detail).toMatch(/execution_handler_not_found/);
  });

  it("keeps the scope diagnosis when the read is genuinely unauthorized", () => {
    const result = checkCliqHandlerConsistency({
      handlers: [
        { type: "message_handler", error: "Zoho refused the read with HTTP 401", errorStatus: 401 },
        { type: "mention_handler", error: "Zoho refused the read with HTTP 401", errorStatus: 401 },
      ],
      configSecret: SECRET,
    });
    expect(result.status).toBe("skipped");
    expect(result.readProblem).toBe("missing_scope");
    expect(result.detail).not.toMatch(/not provisioned yet/i);
  });

  it("reports installed serialization/failure-response contract evidence on pass (issue #262)", () => {
    const script = (type: string) =>
      type === "message_handler" || type === "mention_handler"
        ? `webhookUrl = "${HOOK_URL}";\nwebhookSecret = "${SECRET}";\npayload.put("handlerSchema", "v7");\npayload.put("message_details", message_details);\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];\nif (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}\ntry\n{\n}\ncatch (e)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}`
        : "";
    const result = checkCliqHandlerConsistency({
      handlers: [
        { type: "message_handler", script: script("message_handler") },
        { type: "mention_handler", script: script("mention_handler") },
      ],
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(result.status).toBe("pass");
    expect(result.detail).toMatch(/serialization\/failure-response contract: present \(handlerSchema v7, failure fallback present, full payload fields present\)/);
    // The evidence names contracts, never script bodies or secrets.
    expect(result.detail).not.toContain("invokeUrl [url:");
    expect(result.detail).not.toContain(SECRET);
  });

  it("never reports pass when the failure-response contract is stale (issue #262)", () => {
    // Schema is current but the v6 fallback constructs are absent.
    const staleScript = `webhookUrl = "${HOOK_URL}";\nwebhookSecret = "${SECRET}";\npayload.put("handlerSchema", "v7");\npayload.put("message_details", message_details);\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];`;
    const result = checkCliqHandlerConsistency({
      handlers: [{ type: "message_handler", script: staleScript }],
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(result.status).not.toBe("pass");
  });

  it("reports unreadable contract evidence as skipped, not pass (issue #262)", () => {
    const okScript = `webhookUrl = "${HOOK_URL}";\nwebhookSecret = "${SECRET}";\npayload.put("handlerSchema", "v7");\npayload.put("message_details", message_details);\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];\nif (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}\ntry\n{\n}\ncatch (e)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}`;
    const result = checkCliqHandlerConsistency({
      handlers: [
        { type: "message_handler", script: okScript },
        { type: "mention_handler", error: "read failed: execution_handler_not_found" },
      ],
      configSecret: SECRET,
      expectedWebhookUrl: HOOK_URL,
    });
    expect(result.status).toBe("skipped");
    expect(result.detail).toMatch(/could not be completely compared/);
  });

  it("prefers the unprovisioned diagnosis when one handler exists and the other does not", () => {
    const result = checkCliqHandlerConsistency({
      handlers: [
        { type: "message_handler", script: script() },
        { type: "mention_handler", ...notProvisioned },
      ],
      configSecret: SECRET,
    });
    expect(result.status).toBe("skipped");
    expect(result.readProblem).toBe("handler_not_provisioned");
  });

  it("points the preflight note at provisioning instead of re-consent", () => {
    const lines = formatCliqPreflightReport({
      ok: true,
      url: HOOK_URL,
      nonce: "nonce-value",
      dispatched: false,
      stages: [
        {
          id: "handler_secret",
          status: "skipped",
          label: "Handler secret",
          detail:
            "the Zoho-held webhook secret could not be completely compared: message handler is not provisioned yet (Zoho returned execution_handler_not_found).",
        },
      ],
    }).join(" ");
    expect(lines).toMatch(/not provisioned/i);
    expect(lines).not.toMatch(/Grant ZohoCliq\.Bots\.READ and rerun/);
  });
});
