import { describe, it, expect, vi } from "vitest";
import {
  inspectCliqBot,
  resolveCliqSubscriptionState,
  toCliqDoctorBotInspection,
  describeCliqBotInspection,
  type CliqBotReader,
  type CliqBotRecord,
  type CliqBotSubscriberPage,
  type CliqBotReadFailure,
} from "./bot-inspect.js";

const WEBHOOK_SECRET = "webhook-secret-value";

function account(overrides: Record<string, unknown> = {}) {
  return {
    botId: "openclaw-bot",
    botName: "OpenClaw",
    webhookSecret: WEBHOOK_SECRET,
    ...overrides,
  } as Parameters<typeof inspectCliqBot>[0]["account"];
}

function botRecord(overrides: Partial<CliqBotRecord> = {}): CliqBotRecord {
  return {
    id: "b-2500338000009392001",
    unique_name: "openclaw-bot",
    name: "OpenClaw",
    status: "enabled",
    scope: "organization",
    execution_type: "deluge",
    channel_participation: ["listen_message", "send_message"],
    handlers: [{ type: "message_handler" }, { type: "mention_handler" }],
    subscriber_count: 3,
    ...overrides,
  };
}

function handlerScript(
  secret: string,
  url = "https://cliq.example.com/cliq/webhook",
  extra = 'payload.put("handlerSchema", "v7");\npayload.put("message_details", message_details);\npayload.put("data", data);\npayload.put("time", data.get("time"));\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];\nif (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}\ntry\n{\n}\ncatch (e)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}',
): string {
  return [
    'webhookUrl = "' + url + '";',
    'webhookSecret = "' + secret + '";',
    extra,
    "response = invokeurl[url: webhookUrl type: POST];",
  ].join("\n");
}

function reader(overrides: Partial<CliqBotReader> = {}): CliqBotReader {
  return {
    listBots: vi.fn(async () => [botRecord()]),
    getBot: vi.fn(async () => botRecord()),
    listSubscribers: vi.fn(
      async (): Promise<CliqBotSubscriberPage> => ({
        subscribers: [{ user_id: "user-1", name: "Ada", email_id: "ada@example.com" }],
        complete: true,
      }),
    ),
    readHandlerScript: vi.fn(async () => ({ script: handlerScript(WEBHOOK_SECRET) })),
    ...overrides,
  };
}

const MISSING_SCOPE: CliqBotReadFailure = {
  kind: "missing_scope",
  detail: "Zoho refused the read with HTTP 403",
};

describe("inspectCliqBot — organization-visible, active, subscribed", () => {
  it("reads active state, visibility, and subscription from the documented bot fields", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      reader: reader(),
    });
    expect(result.exists).toEqual({ state: "known", value: true });
    expect(result.active).toEqual({ state: "known", value: "active" });
    expect(result.visibility).toEqual({ state: "known", value: "organization" });
    expect(result.botId).toMatchObject({ state: "known", value: "b-2500338000009392001" });
    expect(result.subscriberCount).toEqual({ state: "known", value: 3 });
    expect(resolveCliqSubscriptionState(result, "user-1")).toEqual({
      state: "known",
      value: "subscribed",
    });
    // A readable handler can prove its URL/secret shape, but the API-driven
    // doctor cannot synthesize a native forward or reply relationship.
    expect(toCliqDoctorBotInspection(result).status).toBe("warn");
    expect(describeCliqBotInspection(result).join(" ")).toMatch(/content-shape coverage/i);
    expect(describeCliqBotInspection(result).join(" ")).toMatch(/forwarded-message fields \[none\]/i);
  });

  it("resolves the internal bot id from the configured unique name before reading the bot", async () => {
    const dependencies = reader();
    await inspectCliqBot({ account: account(), reader: dependencies });
    expect(dependencies.getBot).toHaveBeenCalledWith("b-2500338000009392001");
  });
});

describe("inspectCliqBot — organization-visible, not subscribed", () => {
  it("reports not_subscribed only when the subscriber walk completed", async () => {
    const result = await inspectCliqBot({
      account: account(),
      reader: reader({
        listSubscribers: vi.fn(async () => ({
          subscribers: [{ user_id: "user-1", name: "Ada" }],
          complete: true,
        })),
      }),
    });
    expect(result.visibility).toEqual({ state: "known", value: "organization" });
    expect(resolveCliqSubscriptionState(result, "user-999")).toEqual({
      state: "known",
      value: "not_subscribed",
    });
  });

  it("never claims not_subscribed from a truncated subscriber walk", async () => {
    const result = await inspectCliqBot({
      account: account(),
      reader: reader({
        listSubscribers: vi.fn(async () => ({
          subscribers: [{ user_id: "user-1", name: "Ada" }],
          complete: false,
        })),
      }),
    });
    const state = resolveCliqSubscriptionState(result, "user-999");
    expect(state.state).toBe("unknown");
    expect(state.state === "unknown" ? state.reason : "").toMatch(/page|truncat|complete/i);
    // A user that WAS seen is still honestly subscribed.
    expect(resolveCliqSubscriptionState(result, "user-1")).toEqual({
      state: "known",
      value: "subscribed",
    });
  });
});

describe("inspectCliqBot — reply/forward context via history recovery", () => {
  const url = "https://cliq.example.com/cliq/webhook";

  it("reports history_recovery_configured and passes without manual-test instructions when replyContextRecovery is enabled with a user-context refresh token (#339, #381)", async () => {
    const result = await inspectCliqBot({
      account: account({ replyContextRecovery: { enabled: true }, refreshToken: "refresh-token-value" }),
      publicWebhookUrl: url,
      reader: reader(),
    });
    expect(result.handlerContentShapes.status).toBe("history_recovery_configured");
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("pass");
    expect(doctor.remediation).toBeUndefined();
    expect(doctor.evidence.join(" ")).toMatch(/history read is best-effort/i);
    expect(doctor.evidence.join(" ")).not.toMatch(/isolated test bot|real-client|manual/i);
    expect(JSON.stringify(doctor)).not.toContain("refresh-token-value");
  });

  it("passes when handlers declare reply/quote and forwarded-message fields without asking for a manual check (#381)", async () => {
    const declaredScript = handlerScript(
      WEBHOOK_SECRET,
      url,
      'payload.put("handlerSchema", "v7");\npayload.put("message_details", message_details);\npayload.put("data", data);\npayload.put("time", data.get("time"));\npayload.put("eventId", eventId);\npayload.put("reply_to", reply_to);\npayload.put("forwarded_message", forwarded_message);\nresponse.put("eventId", eventId);\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];\nif (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}\ntry\n{\n}\ncatch (e)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}',
    );
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: url,
      reader: reader({ readHandlerScript: vi.fn(async () => ({ script: declaredScript })) }),
    });
    expect(result.handlerContentShapes.status).toBe("declared_unexercised");
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("pass");
    expect(doctor.remediation).toBeUndefined();
    expect(doctor.evidence.join(" ")).toMatch(/static only/i);
    expect(doctor.evidence.join(" ")).not.toMatch(/isolated test bot|real-client|manual/i);
  });

  it("stays degraded when recovery is enabled but no refresh token exists (runtime gate would be off)", async () => {
    const result = await inspectCliqBot({
      account: account({ replyContextRecovery: { enabled: true } }),
      publicWebhookUrl: url,
      reader: reader(),
    });
    expect(result.handlerContentShapes.status).toBe("uncovered");
    expect(toCliqDoctorBotInspection(result).status).toBe("warn");
  });

  it("stays degraded when recovery is not enabled and points at replyContextRecovery without manual-test instructions", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: url,
      reader: reader(),
    });
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("warn");
    const remediation = doctor.remediation?.join(" ") ?? "";
    expect(remediation).toMatch(/replyContextRecovery/);
    expect(remediation).not.toMatch(/ZohoCliq\.Bots\.READ/);
    expect(remediation).not.toMatch(/isolated test bot|real-client|manual/i);
  });

  it("does not let recovery hide a real handler failure or an unreadable handler", async () => {
    const mismatch = await inspectCliqBot({
      account: account({ replyContextRecovery: { enabled: true }, refreshToken: "t" }),
      publicWebhookUrl: url,
      reader: reader({ readHandlerScript: vi.fn(async () => ({ script: handlerScript("a-different-secret") })) }),
    });
    expect(toCliqDoctorBotInspection(mismatch).status).toBe("fail");

    const unreadable = await inspectCliqBot({
      account: account({ replyContextRecovery: { enabled: true }, refreshToken: "t" }),
      publicWebhookUrl: url,
      reader: reader({ readHandlerScript: vi.fn(async () => ({ error: "HTTP 403", errorStatus: 403 })) }),
    });
    expect(unreadable.handlerContentShapes.status).toBe("unknown");
    expect(toCliqDoctorBotInspection(unreadable).status).toBe("warn");
  });
});

describe("inspectCliqBot — unknown subscription state", () => {
  it("keeps bot state known while subscription is unknown when Zoho refuses the subscriber list", async () => {
    const result = await inspectCliqBot({
      account: account(),
      reader: reader({
        listSubscribers: vi.fn(async () => ({
          kind: "forbidden" as const,
          detail: "Zoho answered HTTP 403",
        })),
      }),
    });
    expect(result.exists.state).toBe("known");
    expect(result.active.state).toBe("known");
    expect(result.visibility.state).toBe("known");
    expect(result.subscribers.state).toBe("unknown");
    const state = resolveCliqSubscriptionState(result, "user-1");
    expect(state.state).toBe("unknown");
    const rendered = describeCliqBotInspection(result).join(" ");
    expect(rendered).toMatch(/unknown/i);
    expect(rendered).not.toMatch(/not.?subscribed/i);
    expect(toCliqDoctorBotInspection(result).status).toBe("warn");
  });

  it("reports an unrecognised status word as unknown rather than guessing inactive", async () => {
    const result = await inspectCliqBot({
      account: account(),
      reader: reader({ getBot: vi.fn(async () => botRecord({ status: "something_new" })) }),
    });
    expect(result.active.state).toBe("unknown");
    expect(toCliqDoctorBotInspection(result).status).toBe("warn");
  });
});

describe("inspectCliqBot — wrong scope", () => {
  it("reports every bot fact as unknown without claiming the bot is missing", async () => {
    const result = await inspectCliqBot({
      account: account(),
      reader: reader({
        listBots: vi.fn(async () => MISSING_SCOPE),
        getBot: vi.fn(async () => MISSING_SCOPE),
        listSubscribers: vi.fn(async () => MISSING_SCOPE),
        readHandlerScript: vi.fn(async () => ({
          error: "could not mint a ZohoCliq.Bots.READ access token",
        })),
      }),
    });
    expect(result.exists.state).toBe("unknown");
    expect(result.active.state).toBe("unknown");
    expect(result.visibility.state).toBe("unknown");
    expect(result.subscribers.state).toBe("unknown");
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("warn");
    expect(doctor.evidence.join(" ")).toContain("ZohoCliq.Bots.READ");
    expect(doctor.evidence.join(" ")).not.toMatch(/bot does not exist|bot is missing/i);
  });

  it("distinguishes a missing scope from the subscriber-list permission refusal", async () => {
    const refused = await inspectCliqBot({
      account: account(),
      reader: reader({
        listSubscribers: vi.fn(async () => ({ kind: "forbidden" as const, detail: "HTTP 403" })),
      }),
    });
    expect(refused.visibility.state).toBe("known");
    expect(refused.subscribers.state).toBe("unknown");

    const unscoped = await inspectCliqBot({
      account: account(),
      reader: reader({
        listBots: vi.fn(async () => MISSING_SCOPE),
        getBot: vi.fn(async () => MISSING_SCOPE),
        listSubscribers: vi.fn(async () => MISSING_SCOPE),
      }),
    });
    expect(unscoped.visibility.state).toBe("unknown");
    expect(unscoped.subscribers.state).toBe("unknown");
  });

  it("reports a narrower bot scope as known, not unknown", async () => {
    const result = await inspectCliqBot({
      account: account(),
      reader: reader({
        getBot: vi.fn(async () => botRecord({ scope: "team", team_ids: ["t-1"] })),
      }),
    });
    expect(result.visibility).toEqual({ state: "known", value: "team" });
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("warn");
    expect(doctor.evidence.join(" ")).toMatch(/team/);
    expect(doctor.remediation?.join(" ") ?? "").not.toMatch(/Grant and re-consent ZohoCliq\.Bots\.READ/);
  });
});

describe("toCliqDoctorBotInspection — visibility remediation (issue #443)", () => {
  const url = "https://cliq.example.com/cliq/webhook";

  it.each([
    { scope: "team" as const, extra: { team_ids: ["t-1"] } },
    { scope: "personal" as const, extra: {} },
  ])("gives visibility remediation for scope $scope without Bots.READ re-consent text", async ({ scope, extra }) => {
    const result = await inspectCliqBot({
      account: account({ replyContextRecovery: { enabled: true }, refreshToken: "refresh-token-value" }),
      publicWebhookUrl: url,
      reader: reader({
        getBot: vi.fn(async () => botRecord({ scope, ...extra })),
      }),
    });
    expect(result.visibility).toEqual({ state: "known", value: scope });
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("warn");
    expect(doctor.remediation).toHaveLength(1);
    const remediation = doctor.remediation?.join(" ") ?? "";
    expect(remediation).toContain(`"${scope}"`);
    expect(remediation).toMatch(/Bots & Tools/);
    expect(remediation).toMatch(/organization/);
    expect(remediation).toMatch(/openclaw cliq doctor/);
    expect(remediation).not.toMatch(/Grant and re-consent ZohoCliq\.Bots\.READ/);
    expect(remediation).not.toMatch(/replyContextRecovery/);
  });

  it("reports both visibility and reply-context remediations when both warn without re-consent text", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: url,
      reader: reader({
        getBot: vi.fn(async () => botRecord({ scope: "personal" })),
      }),
    });
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("warn");
    expect(doctor.remediation).toHaveLength(2);
    const remediation = doctor.remediation?.join(" ") ?? "";
    expect(remediation).toMatch(/Bots & Tools/);
    expect(remediation).toMatch(/replyContextRecovery/);
    expect(remediation).not.toMatch(/Grant and re-consent ZohoCliq\.Bots\.READ/);
  });

  it("reports both provisioning and visibility remediations for a new personal-scope bot", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: url,
      reader: reader({
        getBot: vi.fn(async () => botRecord({ scope: "personal", handlers: [] })),
        readHandlerScript: vi.fn(async () => ({
          error: "Zoho answered HTTP 400",
          errorCode: "execution_handler_not_found",
          errorStatus: 400,
        })),
      }),
    });
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("warn");
    expect(doctor.remediation).toHaveLength(2);
    const remediation = doctor.remediation?.join(" ") ?? "";
    expect(remediation).toMatch(/provision/i);
    expect(remediation).toMatch(/Bots & Tools/);
    expect(remediation).not.toMatch(/Grant and re-consent ZohoCliq\.Bots\.READ/);
  });

  it("keeps the consent/subscriber-permission remediation alongside visibility when a facet is unknown", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: url,
      reader: reader({
        getBot: vi.fn(async () => botRecord({ scope: "personal" })),
        listSubscribers: vi.fn(async () => ({ kind: "forbidden" as const, detail: "HTTP 403" })),
      }),
    });
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("warn");
    expect(doctor.remediation).toHaveLength(2);
    const remediation = doctor.remediation?.join(" ") ?? "";
    expect(remediation).toMatch(/Grant and re-consent ZohoCliq\.Bots\.READ/);
    expect(remediation).toMatch(/Bots & Tools/);
  });

  it("does not emit Bots.READ re-consent text when only handlerContentShapes is unknown", async () => {
    const result = await inspectCliqBot({
      account: account({ replyContextRecovery: { enabled: true }, refreshToken: "refresh-token-value" }),
      publicWebhookUrl: url,
      reader: reader(),
    });
    const doctor = toCliqDoctorBotInspection({
      ...result,
      handlerContentShapes: { status: "unknown", detail: "synthetic unknown content shapes" },
    });
    expect(doctor.status).toBe("warn");
    expect(doctor.remediation?.join(" ") ?? "").not.toMatch(/Grant and re-consent ZohoCliq\.Bots\.READ/);
  });
});

describe("inspectCliqBot — absent bot and handler conflicts", () => {
  it("reports a bot that is genuinely absent from the readable listing as a failure", async () => {
    const result = await inspectCliqBot({
      account: account(),
      reader: reader({
        listBots: vi.fn(async () => [botRecord({ unique_name: "someone-else" })]),
        getBot: vi.fn(async () => ({ kind: "not_found" as const, detail: "bot_not_found" })),
      }),
    });
    expect(result.exists).toEqual({ state: "known", value: false });
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("fail");
    const remediation = doctor.remediation?.join(" ") ?? "";
    expect(remediation).toContain("openclaw cliq provision --create-bot --handlers --yes");
    expect(remediation).toContain("POST /api/v3/bots");
    expect(remediation).toContain("channel_participation");
    expect(remediation).toMatch(/do not send `type`/);
  });

  it("includes channel participation in doctor bot inspection evidence", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      reader: reader({
        getBot: vi.fn(async () =>
          botRecord({ channel_participation: ["listen_message", "send_message", "auto_follow_thread"] }),
        ),
      }),
    });
    expect(describeCliqBotInspection(result)).toContain(
      "channel participation: listen_message, send_message, auto_follow_thread",
    );
  });

  it("fails when a matching handler still omits eventId (issue #204)", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          script: handlerScript(WEBHOOK_SECRET, "https://cliq.example.com/cliq/webhook", ""),
        })),
      }),
    });
    expect(result.handlerConsistency.status).toBe("fail");
    expect(result.handlerConsistency.detail).toMatch(/eventId/i);
    expect(toCliqDoctorBotInspection(result).status).toBe("fail");
  });

  it("fails when the handler URL matches but the Zoho-held secret differs", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      reader: reader({
        readHandlerScript: vi.fn(async () => ({ script: handlerScript("a-different-secret") })),
      }),
    });
    expect(result.handlerConsistency.status).toBe("fail");
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("fail");
    expect(JSON.stringify(doctor)).not.toContain(WEBHOOK_SECRET);
    expect(JSON.stringify(doctor)).not.toContain("a-different-secret");
  });
});

describe("inspectCliqBot — disclosure", () => {
  it("never carries a handler script, a subscriber email, or a raw response body", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          script: handlerScript(WEBHOOK_SECRET) + '\nsentinel = "SCRIPT_SENTINEL";',
        })),
        listSubscribers: vi.fn(async () => ({
          subscribers: [{ user_id: "user-1", name: "Ada", email_id: "sentinel@example.com" }],
          complete: true,
        })),
      }),
    });
    const serialized = JSON.stringify([result, toCliqDoctorBotInspection(result), describeCliqBotInspection(result)]);
    expect(serialized).not.toContain("SCRIPT_SENTINEL");
    expect(serialized).not.toContain("sentinel@example.com");
    expect(serialized).not.toContain(WEBHOOK_SECRET);
  });
});

describe("toCliqDoctorBotInspection — handler remediation (issue #249)", () => {
  const notProvisioned = {
    error: "Zoho answered HTTP 400",
    errorCode: "execution_handler_not_found",
    errorStatus: 400,
  };

  it("sends an unprovisioned bot to provisioning, never to re-consenting Bots.READ", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      reader: reader({
        getBot: vi.fn(async () => botRecord({ handlers: [] })),
        readHandlerScript: vi.fn(async () => notProvisioned),
      }),
    });
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("warn");
    const remediation = doctor.remediation?.join(" ") ?? "";
    expect(remediation).toMatch(/provision/i);
    expect(remediation).not.toMatch(/Grant and re-consent ZohoCliq\.Bots\.READ/);
  });

  it("keeps the re-consent remediation when the read is genuinely unauthorized", async () => {
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          error: "Zoho refused the read with HTTP 401",
          errorStatus: 401,
        })),
      }),
    });
    const doctor = toCliqDoctorBotInspection(result);
    const remediation = doctor.remediation?.join(" ") ?? "";
    expect(remediation).toMatch(/Grant and re-consent ZohoCliq\.Bots\.READ/);
  });

  it("points a stale handlerSchema failure at `openclaw cliq provision --handlers` (issue #344)", async () => {
    const stale = handlerScript(
      WEBHOOK_SECRET,
      "https://cliq.example.com/cliq/webhook",
      'payload.put("handlerSchema", "v4");\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];\nif (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}\ntry\n{\n}\ncatch (e)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}',
    );
    const result = await inspectCliqBot({
      account: account(),
      publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          script: stale,
        })),
      }),
    });
    expect(result.handlerConsistency.status).toBe("fail");
    expect(result.handlerConsistency.detail).toMatch(/handlerSchema "v4"/);
    const doctor = toCliqDoctorBotInspection(result);
    expect(doctor.status).toBe("fail");
    expect(doctor.remediation?.join(" ") ?? "").toMatch(
      /openclaw cliq provision --handlers/,
    );
  });
});
