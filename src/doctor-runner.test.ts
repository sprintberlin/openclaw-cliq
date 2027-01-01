import { describe, it, expect, vi } from "vitest";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { CLIQ_CAPABILITIES } from "./capabilities.js";
import {
  CLIQ_DOCTOR_EXIT,
  CLIQ_DOCTOR_SCHEMA_VERSION,
  formatCliqDoctorReport,
  redactCliqDoctorText,
  runCliqDoctor,
  type CliqDoctorClient,
  type CliqDoctorDeps,
  type CliqDoctorOptions,
  type CliqDoctorReport,
  type CliqDoctorStageId,
} from "./doctor-runner.js";
import type { CliqPreflightReport } from "./webhook-preflight.js";
import { CliqClient } from "./client.js";
import { NOOP_LOGGER } from "./logger.js";

const WEBHOOK_URL = "https://cliq.example.com/cliq/webhook";
const CLIENT_SECRET = "client-secret-value";
const WEBHOOK_SECRET = "webhook-secret-value";
const REFRESH_TOKEN = "refresh-token-value";

function cfgWith(section: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): OpenClawConfig {
  return {
    session: { dmScope: "per-channel-peer" },
    ...extra,
    channels: {
      cliq: {
        clientId: "client-id",
        clientSecret: CLIENT_SECRET,
        botId: "openclaw-bot",
        botName: "OpenClaw",
        webhookSecret: WEBHOOK_SECRET,
        refreshToken: REFRESH_TOKEN,
        publicWebhookUrl: WEBHOOK_URL,
        dmPolicy: "allowlist",
        allowFrom: ["user-1"],
        thinking: { mode: "off" },
        replyContextRecovery: { enabled: true },
        ...section,
      },
    },
  } as unknown as OpenClawConfig;
}

function passingPreflight(): CliqPreflightReport {
  return {
    ok: true,
    url: WEBHOOK_URL,
    nonce: "preflight-nonce",
    dispatched: false,
    stages: [
      { id: "url", label: "URL syntax and HTTPS", status: "pass", detail: "https and /cliq/webhook" },
      { id: "reachability", label: "Public DNS, TLS, and transport", status: "pass", detail: "healthy" },
      { id: "method", label: "Route reachability", status: "pass", detail: "405 on GET" },
      { id: "secret", label: "Webhook secret enforcement", status: "pass", detail: "401 without a secret" },
      { id: "probe", label: "Authenticated non-dispatching probe", status: "pass", detail: "nonce echoed" },
    ],
  };
}

function createClient(overrides: Partial<CliqDoctorClient> = {}): CliqDoctorClient {
  return {
    getAccessToken: vi.fn(async () => "cc-token"),
    getRefreshedAccessToken: vi.fn(async () => "rt-token"),
    getApiBase: () => "https://cliq.zoho.eu",
    listUsers: vi.fn(async () => [{ kind: "user" as const, id: "user-1" }]),
    listChannels: vi.fn(async () => [{ kind: "group" as const, id: "chan-1", handle: "general" }]),
    sendMessage: vi.fn(async () => ({ messageId: "m-1", chatId: "CT_1" })),
    ...overrides,
  };
}

function createDeps(overrides: Partial<CliqDoctorDeps> = {}): Partial<CliqDoctorDeps> {
  const client = overrides.getClient ? undefined : createClient();
  return {
    getClient: () => client!,
    probeStatus: vi.fn(async () => ({ ok: true, reason: "ok" })),
    probeCapability: vi.fn(async (capability) => ({
      capabilityId: capability.id,
      scope: capability.scope,
      status: "ok" as const,
      httpStatus: 200,
    })),
    runPreflight: vi.fn(async () => passingPreflight()),
    // Baseline: a live gateway with the durable Core ingress surface. Tests
    // inject false/undefined to exercise the issue #344 failure/warning.
    hasDurableSurface: () => true,
    randomUUID: () => "nonce-1234",
    now: () => new Date("2026-08-27T10:00:00.000Z"),
    ...overrides,
  };
}

function stageOf(report: CliqDoctorReport, id: CliqDoctorStageId) {
  const found = report.stages.find((item) => item.id === id);
  if (!found) throw new Error(`stage ${id} missing`);
  return found;
}

async function runDefault(
  cfg: OpenClawConfig = cfgWith(),
  deps: Partial<CliqDoctorDeps> = createDeps(),
  options: CliqDoctorOptions = {},
): Promise<CliqDoctorReport> {
  return runCliqDoctor(cfg, options, deps);
}

const ALL_STAGES: CliqDoctorStageId[] = [
  "config",
  "runtime",
  "oauth",
  "capabilities",
  "bot_handlers",
  "public_webhook",
  "discovery",
  "outbound_test",
];

describe("cliq doctor — report contract (issue #97)", () => {
  it("produces one structured stage-by-stage report covering every diagnostic stage", async () => {
    const report = await runDefault();
    expect(report.stages.map((item) => item.id)).toEqual(ALL_STAGES);
    for (const item of report.stages) {
      expect(["pass", "warn", "fail", "skipped"]).toContain(item.status);
      expect(item.evidence.length).toBeGreaterThan(0);
      expect(item.label.length).toBeGreaterThan(0);
    }
  });

  it("emits only the documented optional invocation error", async () => {
    const invalid = await runDefault(cfgWith(), createDeps(), { outboundTest: true });
    expect(typeof invalid.invocationError).toBe("string");
    expect(invalid).not.toHaveProperty("correlation");

    const report = await runDefault();
    expect(report).not.toHaveProperty("correlation");
    expect(report.stages.map((item) => item.id)).not.toContain("roundtrip");
  });

  it("emits a stable JSON shape for machine consumers", async () => {
    const report = await runDefault();
    const parsed = JSON.parse(JSON.stringify(report)) as CliqDoctorReport;
    expect(CLIQ_DOCTOR_SCHEMA_VERSION).toBe(2);
    expect(parsed.schemaVersion).toBe(CLIQ_DOCTOR_SCHEMA_VERSION);
    expect(parsed.command).toBe("cliq doctor");
    expect(parsed.mode).toBe("read_only");
    expect(parsed.readOnly).toBe(true);
    expect(parsed.accountId).toBe("default");
    expect(parsed.startedAt).toBe("2026-08-27T10:00:00.000Z");
    expect(parsed.completedAt).toBe("2026-08-27T10:00:00.000Z");
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "accountId",
        "command",
        "completedAt",
        "exitCode",
        "mode",
        "outcome",
        "readOnly",
        "schemaVersion",
        "stages",
        "startedAt",
      ].sort(),
    );
    for (const item of parsed.stages) {
      expect(Object.keys(item).sort()).toEqual(
        expect.arrayContaining(["evidence", "id", "label", "remediation", "status"]),
      );
    }
  });

  it("renders a human-readable staged report by default", () => {
    const lines = formatCliqDoctorReport({
      schemaVersion: CLIQ_DOCTOR_SCHEMA_VERSION,
      command: "cliq doctor",
      mode: "read_only",
      accountId: "default",
      startedAt: "t",
      completedAt: "t",
      outcome: "degraded",
      exitCode: 1,
      readOnly: true,
      stages: [
        {
          id: "config",
          label: "Config schema and secret resolution",
          status: "warn",
          evidence: ["something"],
          remediation: ["fix it"],
          boundary: "config",
        },
      ],
    });
    const text = lines.join("\n");
    expect(text).toContain("Cliq doctor (read_only, account default)");
    expect(text).toContain("[WARN] Config schema and secret resolution");
    expect(text).toContain("Boundary: config");
    expect(text).toContain("Remediation: fix it");
    expect(text).toContain("Result: degraded (exit 1)");
  });
});

describe("cliq doctor — exit codes", () => {
  it("returns healthy with exit 0 when every available stage passes and the send stages exercise the unprobeable scopes", async () => {
    const report = await runDefault(
      cfgWith(),
      createDeps({
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["bot and handlers verified"] })),
      }),
      { outboundTest: true, target: "user-1", targetKind: "dm", confirmed: true },
    );
    expect(report.outcome).toBe("healthy");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.healthy);
  });

  it("returns degraded in default read-only mode when the token reports no scopes", async () => {
    const report = await runDefault(
      cfgWith(),
      createDeps({
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["bot and handlers verified"] })),
      }),
    );
    expect(report.outcome).toBe("degraded");
    expect(stageOf(report, "capabilities").status).toBe("warn");
  });

  it("returns healthy in read-only mode when Zoho reports the required send scopes", async () => {
    const client = createClient({
      getGrantedScopes: (grant, scope) => grant === "refresh_token"
        ? ["ZohoCliq.Channels.UPDATE", "ZohoCliq.Messages.UPDATE", "ZohoCliq.Chats.UPDATE"]
        : scope === "ZohoCliq.Webhooks.CREATE" ? ["ZohoCliq.Webhooks.CREATE"] : [],
    });
    const report = await runDefault(
      cfgWith(),
      createDeps({
        getClient: () => client,
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["bot and handlers verified"] })),
      }),
    );
    const capabilities = stageOf(report, "capabilities");
    expect(capabilities.status).toBe("pass");
    expect(capabilities.evidence.join(" ")).toMatch(/dm_send=granted/);
    expect(capabilities.evidence.join(" ")).toMatch(/channel_send=granted/);
    expect(capabilities.evidence.join(" ")).toMatch(/message_edit=granted/);
    expect(capabilities.evidence.join(" ")).not.toMatch(/dm_send=pass|channel_send=pass|message_edit=pass/);
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(report.outcome).toBe("healthy");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.healthy);
  });

  it("returns degraded while bot/handler inspection is unavailable", async () => {
    const report = await runDefault();
    expect(report.outcome).toBe("degraded");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.degraded);
  });

  it("returns degraded with exit 1 when a stage warns", async () => {
    const report = await runDefault(cfgWith({ refreshToken: undefined }));
    expect(report.outcome).toBe("degraded");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.degraded);
  });

  it("returns failed with exit 2 when a stage fails", async () => {
    const report = await runDefault(
      cfgWith(),
      createDeps({ probeStatus: vi.fn(async () => ({ ok: false, reason: "probe timeout after 8000ms" })) }),
    );
    expect(report.outcome).toBe("failed");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.failed);
  });

  it("returns invalid with exit 3 for an unusable invocation and runs nothing", async () => {
    const probeStatus = vi.fn(async () => ({ ok: true, reason: "ok" }));
    const report = await runDefault(cfgWith(), createDeps({ probeStatus }), {
      outboundTest: true,
      target: "user-1",
      targetKind: "dm",
    });
    expect(report.outcome).toBe("invalid");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.invalid);
    expect(report.invocationError).toContain("--confirm");
    expect(report.stages.every((item) => item.status === "skipped")).toBe(true);
    expect(probeStatus).not.toHaveBeenCalled();
  });


  it("rejects a target or confirmation without a send mode", async () => {
    const report = await runDefault(cfgWith(), createDeps(), { target: "user-1" });
    expect(report.invocationError).toContain("--outbound-test");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.invalid);
  });


});

describe("cliq doctor — default mode is read-only", () => {
  it("performs no sends, handler updates, config writes, or restarts", async () => {
    const client = createClient();
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(report.readOnly).toBe(true);
    expect(stageOf(report, "outbound_test").status).toBe("skipped");
  });

  it("only reads the directory with a minimal read-only page", async () => {
    const client = createClient();
    await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    expect(client.listUsers).toHaveBeenCalledWith(1);
    expect(client.listChannels).toHaveBeenCalledWith(1);
  });
});

describe("cliq doctor — stage 1 config and secret resolution", () => {
  it("fails when the channel section is absent and skips dependent stages", async () => {
    const report = await runDefault({ channels: {} } as unknown as OpenClawConfig, createDeps());
    expect(stageOf(report, "config").status).toBe("fail");
    expect(stageOf(report, "runtime").status).toBe("skipped");
    expect(stageOf(report, "oauth").status).toBe("skipped");
    expect(stageOf(report, "capabilities").status).toBe("skipped");
    expect(stageOf(report, "bot_handlers").status).toBe("skipped");
    expect(stageOf(report, "public_webhook").status).toBe("skipped");
    expect(stageOf(report, "discovery").status).toBe("skipped");
  });

  it("fails when a required secret cannot be resolved", async () => {
    const report = await runDefault(cfgWith({ clientSecret: undefined }), createDeps());
    const config = stageOf(report, "config");
    expect(config.status).toBe("fail");
    expect(config.boundary).toBe("secret_resolution");
    expect(config.remediation.join(" ")).toMatch(/secret provider/i);
  });

  it("warns about a shared main DM session on a multi-user bot (issue #104)", async () => {
    const report = await runDefault(
      cfgWith({ dmPolicy: "open", allowFrom: ["*"] }, { session: { dmScope: "main" } }),
      createDeps(),
    );
    const config = stageOf(report, "config");
    expect(config.status).toBe("warn");
    expect(config.evidence.join(" ")).toMatch(/share one OpenClaw session/i);
    expect(config.evidence.join(" ")).toMatch(/conversation-context leakage/i);
  });

  it("warns on a fresh install whose session block is absent (issue #104 live evidence)", async () => {
    const report = await runDefault(
      cfgWith({ dmPolicy: "open", allowFrom: ["*"] }, { session: undefined }),
      createDeps(),
    );
    const evidence = stageOf(report, "config").evidence.join(" ");
    expect(evidence).toMatch(/share one OpenClaw session/i);
    expect(evidence).toMatch(/falls back to the runtime default/i);
  });

  it("does not warn about dmScope for a single-sender allowlist bot", async () => {
    const report = await runDefault(
      cfgWith({ dmPolicy: "allowlist", allowFrom: ["only-user"] }, { session: { dmScope: "main" } }),
      createDeps(),
    );
    expect(stageOf(report, "config").evidence.join(" ")).not.toMatch(/session\.dmScope resolves to main/);
  });

  it("fails on ackPolicy immediate: the deprecated alias is never optimal (issue #344)", async () => {
    const report = await runDefault(cfgWith({ ackPolicy: "immediate" }), createDeps());
    const config = stageOf(report, "config");
    expect(config.status).toBe("fail");
    expect(config.boundary).toBe("optimal_config");
    expect(config.evidence.join(" ")).toMatch(/deprecated alias/);
    expect(config.evidence.join(" ")).toMatch(/after_receive_record/);
    expect(report.outcome).toBe("failed");
  });

  it("fails on ackPolicy after_dispatch without the allowBlockingAck override (issue #344)", async () => {
    const report = await runDefault(cfgWith({ ackPolicy: "after_dispatch" }), createDeps());
    const config = stageOf(report, "config");
    expect(config.status).toBe("fail");
    expect(config.boundary).toBe("optimal_config");
    expect(config.evidence.join(" ")).toMatch(/blocking compatibility mode/);
    expect(config.evidence.join(" ")).toMatch(/40 s/);
    expect(config.remediation.join(" ")).toMatch(/after_receive_record/);
    expect(report.outcome).toBe("failed");
  });

  it("keeps an explicit allowBlockingAck override at warning level (issue #344)", async () => {
    const report = await runDefault(
      cfgWith({ ackPolicy: "after_dispatch", allowBlockingAck: true }),
      createDeps(),
    );
    const config = stageOf(report, "config");
    expect(config.status).toBe("warn");
    expect(config.evidence.join(" ")).toMatch(/allowBlockingAck=true/);
    expect(report.outcome).not.toBe("failed");
  });

  it("never lets the allowBlockingAck override rescue ackPolicy immediate (issue #344)", async () => {
    const report = await runDefault(
      cfgWith({ ackPolicy: "immediate", allowBlockingAck: true }),
      createDeps(),
    );
    expect(stageOf(report, "config").status).toBe("fail");
  });

  it("fails when the webhookSecret is missing (issue #344)", async () => {
    const report = await runDefault(cfgWith({ webhookSecret: undefined }), createDeps());
    const config = stageOf(report, "config");
    expect(config.status).toBe("fail");
    expect(config.boundary).toBe("optimal_config");
    expect(config.evidence.join(" ")).toMatch(/webhookSecret is not configured/);
    expect(config.evidence.join(" ")).toMatch(/503/);
  });

  it("warns when replyContextRecovery is missing (issue #344)", async () => {
    const report = await runDefault(
      cfgWith({ replyContextRecovery: undefined }),
      createDeps(),
    );
    const config = stageOf(report, "config");
    expect(config.status).toBe("warn");
    expect(config.evidence.join(" ")).toMatch(/replyContextRecovery is not enabled/);
    expect(config.evidence.join(" ")).toMatch(/refreshToken/);
  });

  it("scopes config warnings to the selected account rather than the top-level section", async () => {
    const cfg = {
      channels: {
        cliq: {
          accounts: {
            team: {
              clientId: "client",
              clientSecret: CLIENT_SECRET,
              botId: "bot",
              botName: "OpenClaw",
              webhookSecret: WEBHOOK_SECRET,
              refreshToken: REFRESH_TOKEN,
              publicWebhookUrl: WEBHOOK_URL,
              dmPolicy: "allowlist",
              allowFrom: ["only-user"],
              replyContextRecovery: { enabled: true },
            },
          },
        },
      },
    } as unknown as OpenClawConfig;
    const report = await runCliqDoctor(cfg, { accountId: "team" }, createDeps());
    const config = stageOf(report, "config");
    expect(report.accountId).toBe("team");
    expect(config.evidence.join(" ")).not.toMatch(/clientId/);
    expect(config.status).toBe("pass");
  });

  it("reuses the existing static doctor warnings rather than reimplementing them", async () => {
    const report = await runDefault(cfgWith({ dmPolicy: "allowlist", allowFrom: [] }), createDeps());
    expect(stageOf(report, "config").evidence.join(" ")).toMatch(/allowFrom is empty/);
  });

  it("omits replyContextRecovery and dmScope remediation hints when those settings are already configured (issue #339)", async () => {
    const report = await runDefault(
      cfgWith({
        dmPolicy: "allowlist",
        allowFrom: [],
        replyContextRecovery: { enabled: true },
      }),
      createDeps(),
    );
    const config = stageOf(report, "config");
    expect(config.status).toBe("warn");
    expect(config.remediation).toEqual(["Review each warning before production use."]);
  });

  it("includes only the active dmScope and replyContextRecovery hints in config remediation (issue #339)", async () => {
    const replyOnly = await runDefault(
      cfgWith({ replyContextRecovery: undefined }),
      createDeps(),
    );
    expect(stageOf(replyOnly, "config").remediation).toEqual([
      "Review each warning before production use; set channels.cliq.replyContextRecovery.enabled=true (with a user-context refreshToken) to recover reply/quote context.",
    ]);

    const dmScopeOnlyCfg = cfgWith({
      dmPolicy: "open",
      allowFrom: ["*"],
      replyContextRecovery: { enabled: true },
    });
    (dmScopeOnlyCfg as unknown as { session: { dmScope: string } }).session = { dmScope: "main" };
    const dmScopeOnly = await runDefault(dmScopeOnlyCfg, createDeps());
    expect(stageOf(dmScopeOnly, "config").remediation).toEqual([
      "Review each warning before production use; use session.dmScope=per-channel-peer for multi-user DMs.",
    ]);

    const bothCfg = cfgWith({
      dmPolicy: "open",
      allowFrom: ["*"],
      replyContextRecovery: undefined,
    });
    (bothCfg as unknown as { session: { dmScope: string } }).session = { dmScope: "main" };
    const both = await runDefault(bothCfg, createDeps());
    expect(stageOf(both, "config").remediation).toEqual([
      "Review each warning before production use; use session.dmScope=per-channel-peer for multi-user DMs, and set channels.cliq.replyContextRecovery.enabled=true (with a user-context refreshToken) to recover reply/quote context.",
    ]);
  });
});

describe("cliq doctor — stage 2 runtime", () => {
  it("fails and names the runtime boundary when the status probe fails", async () => {
    const report = await runDefault(
      cfgWith(),
      createDeps({ probeStatus: vi.fn(async () => ({ ok: false, reason: "probe timeout after 8000ms" })) }),
    );
    const runtime = stageOf(report, "runtime");
    expect(runtime.status).toBe("fail");
    expect(runtime.boundary).toBe("runtime_status");
    expect(runtime.evidence[0]).toBe("request timed out");
  });

  it("fails when the status probe throws", async () => {
    const report = await runDefault(
      cfgWith(),
      createDeps({ probeStatus: vi.fn(async () => { throw new Error("boom"); }) }),
    );
    expect(stageOf(report, "runtime").status).toBe("fail");
  });

  it("reports the registered webhook route on success", async () => {
    const report = await runDefault();
    expect(stageOf(report, "runtime").evidence.join(" ")).toContain("/cliq/webhook");
  });

  it("fails the runtime stage when after_receive_record has no durable surface (issue #344)", async () => {
    const report = await runDefault(
      cfgWith(),
      createDeps({ hasDurableSurface: () => false }),
    );
    const runtime = stageOf(report, "runtime");
    expect(runtime.status).toBe("fail");
    expect(runtime.boundary).toBe("durable_surface");
    expect(runtime.evidence.join(" ")).toMatch(/runtime\.state\.openChannelIngressQueue/);
    expect(report.outcome).toBe("failed");
  });

  it("reports nothing for an unknown durable surface state (offline doctor run, issue #344, #381)", async () => {
    const report = await runDefault(
      cfgWith(),
      createDeps({ hasDurableSurface: () => undefined }),
    );
    const runtime = stageOf(report, "runtime");
    expect(runtime.status).toBe("pass");
    expect(runtime.boundary).toBeUndefined();
    expect(runtime.remediation).toEqual([]);
    expect(runtime.evidence.join(" ")).not.toMatch(/durable/i);
    expect(report.outcome).not.toBe("failed");
  });

  it("returns healthy with exit 0 offline when recovery is enabled and neither unactionable finding appears (#381)", async () => {
    const validHandlerScript = [
      `webhookUrl = "${WEBHOOK_URL}";`,
      `webhookSecret = "${WEBHOOK_SECRET}";`,
      'payload.put("handlerSchema", "v7");',
      'payload.put("message_details", message_details);',
      'payload.put("data", data);',
      'payload.put("time", data.get("time"));',
      'payload.put("eventId", eventId);',
      'response.put("eventId", eventId);',
      "delivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];",
      'if (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)',
      "{",
      "    response = Map();",
      '    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");',
      "}",
      "try",
      "{",
      "}",
      "catch (e)",
      "{",
      "    response = Map();",
      '    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");',
      "}",
    ].join("\n");
    const botRecord = {
      id: "b-2500338000009392001",
      unique_name: "openclaw-bot",
      name: "OpenClaw",
      status: "enabled",
      scope: "organization",
      execution_type: "deluge",
      channel_participation: ["listen_message", "send_message"],
      handlers: [{ type: "message_handler" }, { type: "mention_handler" }],
      subscriber_count: 3,
    };
    const client = createClient({
      getGrantedScopes: (grant, scope) => grant === "refresh_token"
        ? ["ZohoCliq.Channels.UPDATE", "ZohoCliq.Messages.UPDATE", "ZohoCliq.Chats.UPDATE"]
        : scope === "ZohoCliq.Webhooks.CREATE" ? ["ZohoCliq.Webhooks.CREATE"] : [],
      listBots: vi.fn(async () => [botRecord]),
      getBot: vi.fn(async () => botRecord),
      listBotSubscribers: vi.fn(async () => ({
        subscribers: [{ user_id: "user-1", name: "Ada" }],
        complete: true,
      })),
      readBotHandlerScript: vi.fn(async () => ({ script: validHandlerScript })),
    });
    const report = await runDefault(
      cfgWith({ replyContextRecovery: { enabled: true } }),
      createDeps({
        getClient: () => client,
        hasDurableSurface: () => undefined,
      }),
    );
    expect(report.outcome).toBe("healthy");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.healthy);
    const runtime = stageOf(report, "runtime");
    expect(runtime.status).toBe("pass");
    expect(runtime.boundary).toBeUndefined();
    expect(runtime.remediation).toEqual([]);
    expect(runtime.evidence.join(" ")).not.toMatch(/durable/i);
    const botHandlers = stageOf(report, "bot_handlers");
    expect(botHandlers.status).toBe("pass");
    expect(botHandlers.boundary).toBeUndefined();
    expect(botHandlers.remediation).toEqual([]);
    const rendered = formatCliqDoctorReport(report).join("\n");
    expect(rendered).not.toMatch(/\[WARN\]/);
    expect(rendered).not.toMatch(/isolated test bot|real-client check|real Cliq client/i);
    expect(Object.keys(report).sort()).toEqual([
      "accountId",
      "command",
      "completedAt",
      "exitCode",
      "mode",
      "outcome",
      "readOnly",
      "schemaVersion",
      "stages",
      "startedAt",
    ]);
  });

  it("passes the runtime stage with a durable surface and names it as evidence (issue #344)", async () => {
    const report = await runDefault(
      cfgWith(),
      createDeps({ hasDurableSurface: () => true }),
    );
    const runtime = stageOf(report, "runtime");
    expect(runtime.status).toBe("pass");
    expect(runtime.evidence.join(" ")).toMatch(/durable ingress surface/);
  });

  it("skips the durable-surface check for an overridden after_dispatch config (issue #344)", async () => {
    const report = await runDefault(
      cfgWith({ ackPolicy: "after_dispatch", allowBlockingAck: true }),
      createDeps({ hasDurableSurface: () => false }),
    );
    const runtime = stageOf(report, "runtime");
    expect(runtime.status).toBe("pass");
    expect(runtime.evidence.join(" ")).not.toMatch(/durable/);
  });
});

describe("cliq doctor — stage 3 OAuth grants", () => {
  it("fails when the client_credentials grant fails", async () => {
    const client = createClient({
      getAccessToken: vi.fn(async () => {
        throw new Error(`cliq: OAuth token request failed (401): {"error":"invalid_client","client_secret":"${CLIENT_SECRET}"}`);
      }),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    const oauth = stageOf(report, "oauth");
    expect(oauth.status).toBe("fail");
    expect(oauth.boundary).toBe("oauth_client_credentials");
    expect(JSON.stringify(oauth)).not.toContain(CLIENT_SECRET);
  });

  it("warns and skips the refresh grant when no refresh token is configured", async () => {
    const client = createClient();
    const report = await runDefault(cfgWith({ refreshToken: undefined }), createDeps({ getClient: () => client }));
    const oauth = stageOf(report, "oauth");
    expect(oauth.status).toBe("warn");
    expect(oauth.evidence.join(" ")).toMatch(/refresh_token grant skipped/);
    expect(client.getRefreshedAccessToken).not.toHaveBeenCalled();
  });

  it("fails when the configured refresh grant is rejected", async () => {
    const client = createClient({
      getRefreshedAccessToken: vi.fn(async () => {
        throw new Error("cliq: OAuth refresh token request failed (400): invalid_grant");
      }),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    const oauth = stageOf(report, "oauth");
    expect(oauth.status).toBe("fail");
    expect(oauth.boundary).toBe("oauth_refresh_token");
    expect(oauth.evidence.join(" ")).toContain("invalid_grant");
  });

  it("passes when both applicable grants succeed", async () => {
    const report = await runDefault();
    expect(stageOf(report, "oauth").status).toBe("pass");
  });
});

describe("cliq doctor — stage 4 capability probes", () => {
  it("reuses the shared capability matrix probes instead of reimplementing them", async () => {
    const probeCapability = vi.fn(async (capability) => ({
      capabilityId: capability.id,
      scope: capability.scope,
      status: "ok" as const,
    }));
    const report = await runDefault(cfgWith(), createDeps({ probeCapability }));
    expect(probeCapability).toHaveBeenCalled();
    expect(stageOf(report, "capabilities").status).toBe("warn");
  });

  it("fails when a required capability is missing its scope", async () => {
    const probeCapability = vi.fn(async (capability) => ({
      capabilityId: capability.id,
      scope: capability.scope,
      status: "missing_scope" as const,
      error: capability.missingHint,
    }));
    const report = await runDefault(cfgWith(), createDeps({ probeCapability }));
    const capabilities = stageOf(report, "capabilities");
    expect(capabilities.status).toBe("fail");
    expect(capabilities.boundary).toBe("api_capability");
    expect(capabilities.remediation.length).toBeGreaterThan(0);
  });

  it("warns rather than fails when a probe is inconclusive", async () => {
    const probeCapability = vi.fn(async (capability) => ({
      capabilityId: capability.id,
      scope: capability.scope,
      status: "probe_error" as const,
      error: "Probe returned 429: slow down",
    }));
    const report = await runDefault(cfgWith(), createDeps({ probeCapability }));
    expect(stageOf(report, "capabilities").status).toBe("warn");
  });

  it("warns rather than passing while required send scopes are not reported by the token", async () => {
    const report = await runDefault();
    const capabilities = stageOf(report, "capabilities");
    expect(capabilities.status).toBe("warn");
    expect(capabilities.evidence.join(" ")).toMatch(/REQUIRED capabilities have no safe read-only API probe/);
    expect(capabilities.remediation.join(" ")).toMatch(/--outbound-test/);
  });

  it("fails when a required send scope is missing from the scope set Zoho reported", async () => {
    const client = createClient({
      getGrantedScopes: (grant) => grant === "refresh_token"
        ? ["ZohoCliq.Channels.UPDATE", "ZohoCliq.Chats.UPDATE"]
        : ["ZohoCliq.Webhooks.CREATE"],
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    const capabilities = stageOf(report, "capabilities");
    expect(capabilities.status).toBe("fail");
    expect(capabilities.boundary).toBe("api_capability");
    expect(capabilities.evidence.join(" ")).toMatch(/message_edit=fail/);
    expect(capabilities.evidence.join(" ")).toMatch(/ZohoCliq.Messages.UPDATE/);
    expect(capabilities.remediation.join(" ")).toMatch(/ZohoCliq.Messages.UPDATE/);
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("reports which capabilities have no safe read-only probe", async () => {
    const report = await runDefault();
    expect(stageOf(report, "capabilities").evidence.join(" ")).toMatch(/no safe read-only API probe/);
  });

  it("skips capability probes when config resolution failed", async () => {
    const report = await runDefault(cfgWith({ botId: undefined }), createDeps());
    expect(stageOf(report, "capabilities").status).toBe("skipped");
  });
});

describe("cliq doctor — stage 5 bot and handler inspection", () => {
  it("skips explicitly when no inspection subsystem is wired, without guessing", async () => {
    const report = await runDefault();
    const bot = stageOf(report, "bot_handlers");
    expect(bot.status).toBe("skipped");
    expect(bot.evidence.join(" ")).toMatch(/were not guessed/);
  });

  it("delegates to the bot/handler inspection subsystem when available", async () => {
    const inspectBot = vi.fn(async () => ({
      status: "pass" as const,
      evidence: ["bot is active and organization-visible", "message and mention handlers post JSON to the configured URL"],
    }));
    const report = await runDefault(cfgWith(), createDeps({ inspectBot }));
    expect(inspectBot).toHaveBeenCalledWith(
      expect.objectContaining({ publicWebhookUrl: WEBHOOK_URL }),
    );
    expect(stageOf(report, "bot_handlers").status).toBe("pass");
  });

  it("fails when the Zoho-held handler secret diverges from config (issue #124)", async () => {
    const inspectBot = vi.fn(async () => ({
      status: "fail" as const,
      evidence: ["message_handler holds a webhook secret that differs from channels.cliq.webhookSecret"],
      remediation: ["Update the Deluge handler secret to match the configured webhookSecret."],
    }));
    const report = await runDefault(cfgWith(), createDeps({ inspectBot }));
    const bot = stageOf(report, "bot_handlers");
    expect(bot.status).toBe("fail");
    expect(bot.boundary).toBe("zoho_bot_or_handler");
  });

  it("fails safely when the inspection subsystem throws, with redacted evidence", async () => {
    const inspectBot = vi.fn(async () => {
      throw new Error(`GET /api/v3/bots failed (403): {"webhookSecret":"${WEBHOOK_SECRET}"}`);
    });
    const report = await runDefault(cfgWith(), createDeps({ inspectBot }));
    const bot = stageOf(report, "bot_handlers");
    expect(bot.status).toBe("fail");
    expect(JSON.stringify(bot)).not.toContain(WEBHOOK_SECRET);
  });

  it("redacts secrets returned by the inspection subsystem", async () => {
    const inspectBot = vi.fn(async () => ({
      status: "warn" as const,
      evidence: [`handler secret is ${WEBHOOK_SECRET}`],
    }));
    const report = await runDefault(cfgWith(), createDeps({ inspectBot }));
    expect(JSON.stringify(stageOf(report, "bot_handlers"))).not.toContain(WEBHOOK_SECRET);
  });

  it("uses the shared inspector from the doctor client when inspectBot is not injected", async () => {
    const client = createClient({
      listBots: vi.fn(async () => [{
        id: "b-1",
        unique_name: "openclaw-bot",
        status: "enabled",
        scope: "organization",
      }]),
      getBot: vi.fn(async () => ({
        id: "b-1",
        unique_name: "openclaw-bot",
        status: "enabled",
        scope: "organization",
        subscriber_count: 1,
      })),
      listBotSubscribers: vi.fn(async () => ({
        subscribers: [{ user_id: "user-1" }],
        complete: true,
      })),
      readBotHandlerScript: vi.fn(async () => ({
        script: 'webhookUrl = "https://cliq.example.com/cliq/webhook";\nwebhookSecret = "webhook-secret-value";\n',
      })),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    const bot = stageOf(report, "bot_handlers");
    expect(bot.status).not.toBe("skipped");
    expect(bot.evidence.join(" ")).toMatch(/organization|active/i);
  });
});

describe("cliq doctor — stage 6 public webhook preflight", () => {
  it("reuses the shared preflight with the configured URL and secret", async () => {
    const runPreflight = vi.fn(async () => passingPreflight());
    const report = await runDefault(cfgWith(), createDeps({ runPreflight }));
    expect(runPreflight).toHaveBeenCalledWith({ url: WEBHOOK_URL, secret: WEBHOOK_SECRET });
    expect(stageOf(report, "public_webhook").status).toBe("pass");
  });

  it("warns without sending a request when no public URL is configured", async () => {
    const runPreflight = vi.fn(async () => passingPreflight());
    const report = await runDefault(cfgWith({ publicWebhookUrl: undefined }), createDeps({ runPreflight }));
    const preflight = stageOf(report, "public_webhook");
    expect(preflight.status).toBe("warn");
    expect(preflight.boundary).toBe("public_url");
    expect(runPreflight).not.toHaveBeenCalled();
  });

  it("identifies the failing preflight boundary", async () => {
    const runPreflight = vi.fn(async () => ({
      ...passingPreflight(),
      ok: false,
      stages: [
        { id: "url" as const, label: "URL", status: "pass" as const, detail: "ok" },
        { id: "reachability" as const, label: "DNS", status: "fail" as const, detail: "DNS did not resolve" },
        { id: "method" as const, label: "Route", status: "skipped" as const, detail: "not reached" },
        { id: "secret" as const, label: "Secret", status: "skipped" as const, detail: "not reached" },
        { id: "probe" as const, label: "Probe", status: "skipped" as const, detail: "not reached" },
      ],
    }));
    const report = await runDefault(cfgWith(), createDeps({ runPreflight }));
    const preflight = stageOf(report, "public_webhook");
    expect(preflight.status).toBe("fail");
    expect(preflight.boundary).toBe("reachability");
  });

  it("degrades to warn on an inconclusive preflight", async () => {
    const runPreflight = vi.fn(async () => ({
      ...passingPreflight(),
      ok: false,
      stages: [
        { id: "url" as const, label: "URL", status: "pass" as const, detail: "ok" },
        { id: "secret" as const, label: "Secret", status: "warn" as const, detail: "429 rate limited" },
      ],
    }));
    const report = await runDefault(cfgWith(), createDeps({ runPreflight }));
    expect(stageOf(report, "public_webhook").status).toBe("warn");
  });

  it("fails safely and redacts when the preflight throws", async () => {
    const runPreflight = vi.fn(async () => {
      throw new Error(`preflight crashed with x-cliq-webhook-secret: ${WEBHOOK_SECRET}`);
    });
    const report = await runDefault(cfgWith(), createDeps({ runPreflight }));
    expect(stageOf(report, "public_webhook").status).toBe("fail");
    expect(JSON.stringify(report)).not.toContain(WEBHOOK_SECRET);
  });
});

describe("cliq doctor — adopt a verified handler URL (issue #172)", () => {
  const HANDLER_URL = "https://agent.example.com/cliq/webhook";

  function handlerScript(url = HANDLER_URL, secret = WEBHOOK_SECRET): string {
    return `webhookUrl = "${url}";\nwebhookSecret = "${secret}";\npayload.put("handlerSchema", "v7");\npayload.put("message_details", message_details);\npayload.put("data", data);\npayload.put("time", data.get("time"));\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);\npayload = Map();\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];\nif (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}\ntry\n{\n}\ncatch (e)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}`;
  }

  function handlerClient(scriptBody: string = handlerScript()): CliqDoctorClient {
    return createClient({
      listBots: vi.fn(async () => [{ id: "b-1", unique_name: "openclaw-bot" }]),
      readBotHandlerScript: vi.fn(async () => ({ script: scriptBody })),
    });
  }

  function passingAdoptPreflight(url = HANDLER_URL): CliqPreflightReport {
    return {
      ...passingPreflight(),
      url,
      stages: [
        ...passingPreflight().stages,
        {
          id: "handler_secret",
          label: "Zoho handler secret and URL consistency",
          status: "pass",
          detail: "both handler fingerprints and URLs match",
        },
      ],
    };
  }

  it("names a candidate in read-only mode and does not preflight, write, or mutate Zoho", async () => {
    const persistHandlerUrlAdoption = vi.fn(async () => ({ written: true, reason: "should not run", at: "t" }));
    const runPreflight = vi.fn(async () => passingAdoptPreflight());
    const client = handlerClient();
    const report = await runDefault(
      cfgWith({ publicWebhookUrl: undefined }),
      createDeps({
        getClient: () => client,
        runPreflight,
        persistHandlerUrlAdoption,
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["handlers agree"] })),
      }),
    );
    const preflight = stageOf(report, "public_webhook");
    expect(report.readOnly).toBe(true);
    expect(runPreflight).not.toHaveBeenCalled();
    expect(persistHandlerUrlAdoption).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(preflight.status).toBe("warn");
    expect(preflight.evidence.join(" ")).toContain(HANDLER_URL);
    expect(preflight.remediation.join(" ")).toMatch(/--adopt-handler-url/);
    expect(JSON.stringify(report)).not.toContain(WEBHOOK_SECRET);
    expect(JSON.stringify(report)).not.toContain("payload = Map()");
  });

  it("adopts the candidate after an explicit request and a passing preflight", async () => {
    const persistHandlerUrlAdoption = vi.fn(async () => ({
      written: true,
      at: "2026-08-27T10:00:00.000Z",
      reason: "recorded channels.cliq.publicWebhookUrl and inboundVerifiedAt",
    }));
    const runPreflight = vi.fn(async () => passingAdoptPreflight());
    const client = handlerClient();
    const report = await runDefault(
      cfgWith({ publicWebhookUrl: undefined }),
      createDeps({
        getClient: () => client,
        runPreflight,
        persistHandlerUrlAdoption,
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["handlers agree"] })),
      }),
      { adoptHandlerUrl: true },
    );
    const preflight = stageOf(report, "public_webhook");
    expect(report.readOnly).toBe(false);
    expect(runPreflight).toHaveBeenCalledWith(
      expect.objectContaining({ url: HANDLER_URL, secret: WEBHOOK_SECRET }),
    );
    expect(persistHandlerUrlAdoption).toHaveBeenCalledWith(
      expect.objectContaining({ url: HANDLER_URL, configuredUrl: undefined }),
    );
    expect(preflight.status).toBe("pass");
    expect(preflight.evidence.join(" ")).toMatch(/inboundVerifiedAt/);
    expect(JSON.stringify(report)).not.toContain(WEBHOOK_SECRET);
  });

  it("does not write when handlers disagree on the URL", async () => {
    const persistHandlerUrlAdoption = vi.fn(async () => ({ written: true, reason: "should not run" }));
    const runPreflight = vi.fn(async () => passingAdoptPreflight());
    const client = createClient({
      listBots: vi.fn(async () => [{ id: "b-1", unique_name: "openclaw-bot" }]),
      readBotHandlerScript: vi.fn(async (type: string) => ({
        script: handlerScript(
          type === "message_handler" ? HANDLER_URL : "https://other.example.com/cliq/webhook",
        ),
      })),
    });
    const report = await runDefault(
      cfgWith({ publicWebhookUrl: undefined }),
      createDeps({
        getClient: () => client,
        runPreflight,
        persistHandlerUrlAdoption,
        inspectBot: vi.fn(async () => ({ status: "warn" as const, evidence: ["handlers differ"] })),
      }),
      { adoptHandlerUrl: true },
    );
    expect(runPreflight).not.toHaveBeenCalled();
    expect(persistHandlerUrlAdoption).not.toHaveBeenCalled();
    expect(stageOf(report, "public_webhook").status).toBe("warn");
    expect(stageOf(report, "public_webhook").evidence.join(" ")).toMatch(/do not agree|differ/i);
  });

  it("does not write when handler secret fingerprints do not match config", async () => {
    const persistHandlerUrlAdoption = vi.fn(async () => ({ written: true, reason: "should not run" }));
    const runPreflight = vi.fn(async () => passingAdoptPreflight());
    const client = handlerClient(handlerScript(HANDLER_URL, "other-secret"));
    const report = await runDefault(
      cfgWith({ publicWebhookUrl: undefined }),
      createDeps({
        getClient: () => client,
        runPreflight,
        persistHandlerUrlAdoption,
        inspectBot: vi.fn(async () => ({ status: "fail" as const, evidence: ["secret mismatch"] })),
      }),
      { adoptHandlerUrl: true },
    );
    expect(runPreflight).not.toHaveBeenCalled();
    expect(persistHandlerUrlAdoption).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain("other-secret");
    expect(JSON.stringify(report)).not.toContain(WEBHOOK_SECRET);
  });

  it("does not write when the candidate URL is not a valid HTTPS /cliq/webhook", async () => {
    const persistHandlerUrlAdoption = vi.fn(async () => ({ written: true, reason: "should not run" }));
    const runPreflight = vi.fn(async () => passingAdoptPreflight());
    const client = handlerClient(handlerScript("http://agent.example.com/cliq/webhook"));
    await runDefault(
      cfgWith({ publicWebhookUrl: undefined }),
      createDeps({
        getClient: () => client,
        runPreflight,
        persistHandlerUrlAdoption,
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["ok"] })),
      }),
      { adoptHandlerUrl: true },
    );
    expect(runPreflight).not.toHaveBeenCalled();
    expect(persistHandlerUrlAdoption).not.toHaveBeenCalled();
  });

  it("leaves config unchanged when preflight does not pass", async () => {
    const persistHandlerUrlAdoption = vi.fn(async () => ({ written: true, reason: "should not run" }));
    const runPreflight = vi.fn(async () => ({
      ...passingAdoptPreflight(),
      ok: false,
      stages: [
        { id: "reachability" as const, label: "DNS", status: "fail" as const, detail: "DNS did not resolve" },
      ],
    }));
    const report = await runDefault(
      cfgWith({ publicWebhookUrl: undefined }),
      createDeps({
        getClient: () => handlerClient(),
        runPreflight,
        persistHandlerUrlAdoption,
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["ok"] })),
      }),
      { adoptHandlerUrl: true },
    );
    expect(persistHandlerUrlAdoption).not.toHaveBeenCalled();
    expect(stageOf(report, "public_webhook").status).toBe("fail");
  });

  it("leaves config unchanged when preflight handler verification is inconclusive", async () => {
    const persistHandlerUrlAdoption = vi.fn(async () => ({ written: true, reason: "should not run" }));
    const report = await runDefault(
      cfgWith({ publicWebhookUrl: undefined }),
      createDeps({
        getClient: () => handlerClient(),
        runPreflight: vi.fn(async () => ({
          ...passingAdoptPreflight(),
          ok: true,
          stages: [
            ...passingPreflight().stages,
            {
              id: "handler_secret" as const,
              label: "Zoho handler secret and URL consistency",
              status: "skipped" as const,
              detail: "handler read became unavailable",
            },
          ],
        })),
        persistHandlerUrlAdoption,
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["ok"] })),
      }),
      { adoptHandlerUrl: true },
    );
    expect(persistHandlerUrlAdoption).not.toHaveBeenCalled();
    expect(stageOf(report, "public_webhook").status).toBe("warn");
  });

  it("leaves config unchanged when the atomic write fails", async () => {
    const persistHandlerUrlAdoption = vi.fn(async () => ({
      written: false,
      reason: "the config changed before it could be written, so no verification state was recorded",
    }));
    const report = await runDefault(
      cfgWith({ publicWebhookUrl: undefined }),
      createDeps({
        getClient: () => handlerClient(),
        runPreflight: vi.fn(async () => passingAdoptPreflight()),
        persistHandlerUrlAdoption,
        inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["ok"] })),
      }),
      { adoptHandlerUrl: true },
    );
    const preflight = stageOf(report, "public_webhook");
    expect(persistHandlerUrlAdoption).toHaveBeenCalled();
    expect(preflight.status).toBe("fail");
    expect(preflight.evidence.join(" ")).toMatch(/could not be written|changed before/i);
  });
});

describe("cliq doctor — stage 7 discovery", () => {
  it("passes and reports the nonzero entry count when directory reads succeed", async () => {
    const report = await runDefault();
    const discovery = stageOf(report, "discovery");
    expect(discovery.status).toBe("pass");
    // Issue #299: the live `{ data: [...] }` envelope decoded as an empty page
    // made the doctor call a 0-entry read a pass. The count must reflect the
    // entries the client actually returned.
    const evidence = discovery.evidence.join(" ");
    expect(evidence).toContain("returned 1 entry in the one-item diagnostic page");
    expect(evidence).not.toContain("returned 0 entry");
  });

  it("warns and names the discovery boundary when a directory read fails", async () => {
    const client = createClient({
      listUsers: vi.fn(async () => {
        throw new Error("cliq: GET /api/v2/users failed (401): oauthtoken_scope_invalid");
      }),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    const discovery = stageOf(report, "discovery");
    expect(discovery.status).toBe("warn");
    expect(discovery.boundary).toBe("directory_discovery");
    expect(discovery.remediation.join(" ")).toContain("ZohoCliq.Users.READ");
    expect(discovery.evidence.join(" ")).toContain("--target");
  });

  it("reports a channel discovery failure separately", async () => {
    const client = createClient({
      listChannels: vi.fn(async () => {
        throw new Error("cliq: GET /api/v2/channels failed (403): forbidden");
      }),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    expect(stageOf(report, "discovery").remediation.join(" ")).toContain("ZohoCliq.Channels.READ");
  });
});

/**
 * Directory discovery is a convenience aid for picking a target, not a
 * precondition for talking to one the operator already named (issue #146). A
 * v2 directory read that Zoho rejects must degrade the stage instead of
 * blocking an explicitly confirmed, consented send.
 */
describe("cliq doctor — a failed directory read does not block an explicit target", () => {
  const HTTP_400 = 'cliq: GET /api/v2/users failed (400): {"code":"extra_param_found"}';

  function brokenDirectoryClient(overrides: Partial<CliqDoctorClient> = {}): CliqDoctorClient {
    return createClient({
      listUsers: vi.fn(async () => {
        throw new Error(HTTP_400);
      }),
      listChannels: vi.fn(async () => {
        throw new Error('cliq: GET /api/v2/channels failed (400): {"code":"extra_param_found"}');
      }),
      ...overrides,
    });
  }

  it("still sends the consented outbound test to the explicit target", async () => {
    const client = brokenDirectoryClient();
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), {
      outboundTest: true,
      target: "user-1",
      targetKind: "dm",
      confirmed: true,
    });
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(stageOf(report, "outbound_test").status).toBe("pass");
    expect(report.outcome).toBe("degraded");
  });


  it("still blocks the send when a mandatory earlier stage failed", async () => {
    const client = brokenDirectoryClient();
    const report = await runDefault(
      cfgWith(),
      createDeps({
        getClient: () => client,
        probeStatus: vi.fn(async () => ({ ok: false, reason: "unreachable" })),
      }),
      { outboundTest: true, target: "user-1", targetKind: "dm", confirmed: true },
    );
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(stageOf(report, "outbound_test").boundary).toBe("outbound_precondition");
  });


});

describe("cliq doctor — stage 8 consented outbound test", () => {
  const sendOptions: CliqDoctorOptions = {
    outboundTest: true,
    target: "user-1",
    targetKind: "dm",
    confirmed: true,
  };

  it("sends exactly one clearly labeled message to the confirmed target", async () => {
    const client = createClient();
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), sendOptions);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    const call = (client.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.to).toBe("user-1");
    expect(call.isDm).toBe(true);
    expect(call.text).toContain("OpenClaw Cliq doctor outbound test");
    expect(report.mode).toBe("outbound_test");
    expect(report.readOnly).toBe(false);
    expect(stageOf(report, "outbound_test").status).toBe("pass");
  });

  it("does not send when an earlier stage failed", async () => {
    const client = createClient();
    const report = await runDefault(
      cfgWith(),
      createDeps({
        getClient: () => client,
        probeStatus: vi.fn(async () => ({ ok: false, reason: "unreachable" })),
      }),
      sendOptions,
    );
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(stageOf(report, "outbound_test").boundary).toBe("outbound_precondition");
  });

  it("fails with a redacted Cliq boundary when the send is rejected", async () => {
    const client = createClient({
      sendMessage: vi.fn(async () => {
        throw new Error(`cliq: send failed (400): {"clientSecret":"${CLIENT_SECRET}"}`);
      }),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), sendOptions);
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("fail");
    expect(outbound.boundary).toBe("cliq_outbound");
    expect(JSON.stringify(report)).not.toContain(CLIENT_SECRET);
  });


});

describe("cliq doctor — consented self-message delete probe (issue #352)", () => {
  const deleteOptions: CliqDoctorOptions = {
    outboundTest: true,
    deleteTest: true,
    target: "user-1",
    targetKind: "dm",
    confirmed: true,
  };

  function deleteClient(overrides: Partial<CliqDoctorClient> = {}): CliqDoctorClient {
    return createClient({
      deleteMessage: vi.fn(async () => true),
      ...overrides,
    });
  }

  it("deletes exactly the message the diagnostic send returned and passes", async () => {
    const client = deleteClient();
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(client.deleteMessage).toHaveBeenCalledTimes(1);
    expect(client.deleteMessage).toHaveBeenCalledWith({ chatId: "CT_1", messageId: "m-1" });
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("pass");
    expect(outbound.evidence.join(" ")).toMatch(/sent to the confirmed target/);
    expect(outbound.evidence.join(" ")).toMatch(/Zoho confirmed the delete/);
    expect(report.readOnly).toBe(false);
  });

  it("never deletes without --delete-test, even when the send succeeded", async () => {
    const client = deleteClient();
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), {
      outboundTest: true,
      target: "user-1",
      targetKind: "dm",
      confirmed: true,
    });
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(stageOf(report, "outbound_test").status).toBe("pass");
  });

  it("rejects --delete-test without --outbound-test and runs nothing", async () => {
    const client = deleteClient();
    const probeStatus = vi.fn(async () => ({ ok: true, reason: "ok" }));
    const report = await runDefault(
      cfgWith(),
      createDeps({ getClient: () => client, probeStatus }),
      { deleteTest: true },
    );
    expect(report.outcome).toBe("invalid");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.invalid);
    expect(report.invocationError).toBe("--delete-test requires --outbound-test");
    expect(report.stages.every((item) => item.status === "skipped")).toBe(true);
    expect(probeStatus).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(client.deleteMessage).not.toHaveBeenCalled();
  });

  it("still requires --target, --kind, and --confirm", async () => {
    const client = deleteClient();
    const report = await runDefault(
      cfgWith(),
      createDeps({ getClient: () => client }),
      { outboundTest: true, deleteTest: true, target: "user-1", targetKind: "dm" },
    );
    expect(report.outcome).toBe("invalid");
    expect(report.invocationError).toContain("--confirm");
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(client.deleteMessage).not.toHaveBeenCalled();
  });

  it("does not delete when a mandatory earlier stage failed", async () => {
    const client = deleteClient();
    const report = await runDefault(
      cfgWith(),
      createDeps({
        getClient: () => client,
        probeStatus: vi.fn(async () => ({ ok: false, reason: "unreachable" })),
      }),
      deleteOptions,
    );
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(stageOf(report, "outbound_test").boundary).toBe("outbound_precondition");
  });

  it("warns with a cliq_delete boundary when Zoho refuses the delete (400 message_delete_failed)", async () => {
    const client = deleteClient({
      deleteMessage: vi.fn(async () => {
        throw new Error(
          'cliq: send failed [format_rejected] status=400: {"message":"Unerwarteter Fehler beim Löschen der Mitteilung.","code":"message_delete_failed"}',
        );
      }),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("warn");
    expect(outbound.boundary).toBe("cliq_delete");
    expect(outbound.evidence.join(" ")).toContain("HTTP 400 message_delete_failed");
    expect(outbound.evidence.join(" ")).toMatch(/NOT removed/);
    expect(outbound.evidence.join(" ")).not.toContain("Unerwarteter Fehler");
    expect(outbound.remediation.join(" ")).toMatch(/ZohoCliq\.Messages\.(UPDATE|DELETE)/);
    expect(outbound.remediation.join(" ")).toMatch(/manually/);
    expect(report.outcome).toBe("degraded");
    expect(report.exitCode).toBe(CLIQ_DOCTOR_EXIT.degraded);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(client.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it("warns when the delete call resolves without a Zoho confirmation", async () => {
    const client = deleteClient({ deleteMessage: vi.fn(async () => false) });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("warn");
    expect(outbound.boundary).toBe("cliq_delete");
    expect(outbound.evidence.join(" ")).toMatch(/did not confirm the deletion/);
  });

  it("only passes on a strict boolean true, never on a truthy value", async () => {
    const client = deleteClient({
      deleteMessage: vi.fn(async () => "yes" as unknown as boolean),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("warn");
    expect(outbound.boundary).toBe("cliq_delete");
    expect(outbound.evidence.join(" ")).toMatch(/did not confirm the deletion/);
  });

  it("never passes the probe when the send returned no message reference", async () => {
    const client = deleteClient({ sendMessage: vi.fn(async () => ({ messageId: "", chatId: "" })) });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("warn");
    expect(outbound.boundary).toBe("cliq_delete");
    expect(outbound.evidence.join(" ")).toMatch(/no usable chat_id\/message_id pair/);
    expect(outbound.evidence.join(" ")).toMatch(/UNKNOWN/);
    expect(outbound.evidence.join(" ")).not.toMatch(/Zoho confirmed/);
    expect(client.deleteMessage).not.toHaveBeenCalled();
  });

  it("treats whitespace-padded or non-string references as no reference", async () => {
    for (const sent of [
      { messageId: " m-1", chatId: "CT_1" },
      { messageId: "m-1", chatId: "CT_1 " },
      { messageId: 42 as unknown as string, chatId: "CT_1" },
      { messageId: "m-1", chatId: null as unknown as string },
    ]) {
      const client = deleteClient({ sendMessage: vi.fn(async () => sent) });
      const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
      expect(stageOf(report, "outbound_test").status).toBe("warn");
      expect(client.deleteMessage).not.toHaveBeenCalled();
    }
  });

  it("never deletes when only the message id is known", async () => {
    const client = deleteClient({ sendMessage: vi.fn(async () => ({ messageId: "m-1" })) });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    expect(stageOf(report, "outbound_test").status).toBe("warn");
    expect(client.deleteMessage).not.toHaveBeenCalled();
  });

  it("never deletes when only the chat id is known", async () => {
    const client = deleteClient({ sendMessage: vi.fn(async () => ({ chatId: "CT_1" })) });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    expect(stageOf(report, "outbound_test").status).toBe("warn");
    expect(client.deleteMessage).not.toHaveBeenCalled();
  });

  it("warns instead of exercising delete when no refreshToken is configured", async () => {
    const client = deleteClient();
    const report = await runDefault(
      cfgWith({ refreshToken: undefined }),
      createDeps({ getClient: () => client }),
      deleteOptions,
    );
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("warn");
    expect(outbound.boundary).toBe("cliq_delete");
    expect(outbound.evidence.join(" ")).toMatch(/no refreshToken/);
    expect(outbound.evidence.join(" ")).toMatch(/UNKNOWN/);
    expect(outbound.remediation.join(" ")).toMatch(/refreshToken/);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(client.deleteMessage).not.toHaveBeenCalled();
  });

  it("warns instead of exercising delete when the client cannot delete", async () => {
    const client = createClient();
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("warn");
    expect(outbound.boundary).toBe("cliq_delete");
    expect(outbound.evidence.join(" ")).toMatch(/no deleteMessage implementation/);
    expect(outbound.evidence.join(" ")).toMatch(/UNKNOWN/);
    expect(outbound.remediation.join(" ")).toMatch(/no deleteMessage method/);
    expect(outbound.remediation.join(" ")).not.toMatch(/Configure a user-context refreshToken/);
  });

  it("redacts secrets from a delete failure", async () => {
    const client = deleteClient({
      deleteMessage: vi.fn(async () => {
        throw new Error(`cliq: send failed [fatal] status=403: {"secret":"${REFRESH_TOKEN}"}`);
      }),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }), deleteOptions);
    const outbound = stageOf(report, "outbound_test");
    expect(outbound.status).toBe("warn");
    expect(JSON.stringify(outbound)).not.toContain(REFRESH_TOKEN);
  });

  it("invokes a real CliqClient.deleteMessage with its own binding and redacts a refusal", async () => {
    const client = new CliqClient(
      "client-id",
      CLIENT_SECRET,
      "openclaw-bot",
      "https://cliq.zoho.eu",
      "https://accounts.zoho.eu",
      { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, random: () => 0 },
      NOOP_LOGGER,
      REFRESH_TOKEN,
    );
    const calls: { url: string; method?: string }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      calls.push({ url, method: init?.method });
      if (url.includes("/oauth/v2/token")) {
        return new Response(JSON.stringify({ access_token: "access-token-value", expires_in: 3600 }), { status: 200 });
      }
      if (init?.method === "POST" && url.includes("/api/v3/bots/")) {
        return new Response(
          JSON.stringify({ message_details: { "user-1": { chat_id: "CT_1", message_id: "m-1" } } }),
          { status: 200 },
        );
      }
      if (init?.method === "DELETE") {
        return new Response(
          JSON.stringify({
            message: "Unerwarteter Fehler beim Löschen der Mitteilung.",
            code: "message_delete_failed",
            secret: REFRESH_TOKEN,
          }),
          { status: 400 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const report = await runDefault(
        cfgWith(),
        createDeps({
          getClient: () => client,
          inspectBot: vi.fn(async () => ({ status: "pass" as const, evidence: ["handlers agree"] })),
        }),
        deleteOptions,
      );
      const outbound = stageOf(report, "outbound_test");
      expect(outbound.status).toBe("warn");
      expect(outbound.boundary).toBe("cliq_delete");
      expect(outbound.evidence.join(" ")).toContain("HTTP 400 message_delete_failed");
      expect(outbound.evidence.join(" ")).toMatch(/NOT removed/);
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain(REFRESH_TOKEN);
      expect(serialized).not.toContain(CLIENT_SECRET);
      expect(serialized).not.toContain("access-token-value");
      expect(serialized).not.toContain("Unerwarteter Fehler");
      const deleted = calls.filter((call) => call.method === "DELETE");
      expect(deleted).toHaveLength(1);
      expect(deleted[0]?.url).toBe("https://cliq.zoho.eu/api/v2/chats/CT_1/messages/m-1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not change the read-only default report", async () => {
    const client = deleteClient();
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(stageOf(report, "outbound_test").status).toBe("skipped");
    expect(report.readOnly).toBe(true);
  });
});

describe("cliq doctor — redaction", () => {
  it("removes secrets, tokens, and auth codes from arbitrary text", () => {
    expect(redactCliqDoctorText("access_token=abc123", [])).toContain("<redacted>");
    expect(redactCliqDoctorText("refresh_token: xyz", [])).toContain("<redacted>");
    expect(redactCliqDoctorText("Authorization: Zoho-oauthtoken tok", [])).toContain("<redacted>");
    expect(redactCliqDoctorText("authorization_code=authcode", [])).toContain("<redacted>");
    expect(redactCliqDoctorText("code=200", [])).toBe("code=200");
    expect(redactCliqDoctorText("handler secret is zoho-held-value", [])).toContain("<redacted>");
    expect(redactCliqDoctorText(`secret is ${WEBHOOK_SECRET}`, [WEBHOOK_SECRET])).not.toContain(WEBHOOK_SECRET);
  });

  it("never emits configured secrets anywhere in a report", async () => {
    const report = await runDefault();
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(CLIENT_SECRET);
    expect(serialized).not.toContain(WEBHOOK_SECRET);
    expect(serialized).not.toContain(REFRESH_TOKEN);
  });

  it("does not echo sensitive Zoho response bodies", async () => {
    const client = createClient({
      getAccessToken: vi.fn(async () => {
        throw new Error('cliq: OAuth token request failed (401): {"access_token":"leaky","details":"secret"}');
      }),
    });
    const report = await runDefault(cfgWith(), createDeps({ getClient: () => client }));
    expect(JSON.stringify(report)).not.toContain("leaky");
    expect(stageOf(report, "oauth").evidence.join(" ")).toBe("request failed with HTTP 401");
  });
});

describe("cliq doctor — capability evidence honesty (issue #93)", () => {
  it("separates consent-reported capabilities from probed ones", async () => {
    const report = await runDefault();
    const evidence = stageOf(report, "capabilities").evidence.join(" ");
    expect(evidence).toMatch(/bot_create/);
    expect(evidence).toMatch(/consent|granted scope set|not proven/i);
  });

  it("never reports a capability as passing without probe evidence", async () => {
    const report = await runDefault();
    const evidence = stageOf(report, "capabilities").evidence.join(" ");
    // Only capabilities with a real read-only probe may be marked pass.
    const passing = evidence.match(/(\w+)=pass/g) ?? [];
    const probeableIds = CLIQ_CAPABILITIES.filter((c) => c.probePath).map((c) => c.id);
    for (const entry of passing) {
      expect(probeableIds).toContain(entry.replace("=pass", ""));
    }
  });

  it("degrades the bot stage instead of inspecting when bot_read is refused", async () => {
    const probeCapability = vi.fn(async (capability) => ({
      capabilityId: capability.id,
      scope: capability.scope,
      status: capability.id === "bot_read" ? ("missing_scope" as const) : ("ok" as const),
      error: capability.id === "bot_read" ? capability.missingHint : undefined,
    }));
    const report = await runDefault(cfgWith(), createDeps({ probeCapability }));
    const capabilities = stageOf(report, "capabilities");
    expect(capabilities.evidence.join(" ")).toContain("bot_read=fail");
    expect(capabilities.remediation.join(" ")).toContain("ZohoCliq.Bots.READ");
  });
});

describe("cliq doctor — SecretRef diagnostics (issue #95)", () => {
  it("identifies an unresolved env ref without exposing a value", async () => {
    delete process.env.CLIQ_DOCTOR_UNSET;
    const report = await runCliqDoctor(
      cfgWith({
        webhookSecret: {
          source: "env",
          provider: "default",
          id: "CLIQ_DOCTOR_UNSET",
        },
      }),
      {},
      createDeps(),
    );
    const config = stageOf(report, "config");
    expect(config.status).toBe("warn");
    expect(config.boundary).toBe("secret_resolution");
    expect(config.evidence.join(" ")).toContain(
      "env:default:CLIQ_DOCTOR_UNSET",
    );
    expect(config.evidence.join(" ")).toMatch(/UNRESOLVED/);
  });

  it("reports a resolved env shorthand as ref-backed rather than plaintext", async () => {
    process.env.CLIQ_DOCTOR_SECRET = "doctor-secret-never-print";
    const report = await runCliqDoctor(
      cfgWith({ clientSecret: "${CLIQ_DOCTOR_SECRET}" }),
      {},
      createDeps(),
    );
    const evidence = stageOf(report, "config").evidence.join(" ");
    expect(evidence).toContain(
      "clientSecret resolved without exposing its value (env:default:CLIQ_DOCTOR_SECRET)",
    );
    expect(evidence).not.toContain("clientSecret is stored as plaintext");
    expect(JSON.stringify(report)).not.toContain("doctor-secret-never-print");
    delete process.env.CLIQ_DOCTOR_SECRET;
  });

  it("identifies a missing env shorthand as unresolved rather than literal text", async () => {
    delete process.env.CLIQ_DOCTOR_UNSET;
    const report = await runCliqDoctor(
      cfgWith({ webhookSecret: "$CLIQ_DOCTOR_UNSET" }),
      {},
      createDeps(),
    );
    const config = stageOf(report, "config");
    expect(config.status).toBe("warn");
    expect(config.boundary).toBe("secret_resolution");
    expect(config.evidence.join(" ")).toContain(
      "env:default:CLIQ_DOCTOR_UNSET",
    );
    expect(JSON.stringify(report)).not.toContain("$CLIQ_DOCTOR_UNSET");
  });

  it("identifies an unavailable provider without revealing the environment value", async () => {
    process.env.CLIQ_DOCTOR_SECRET = "live-value-never-print";
    const report = await runCliqDoctor(
      cfgWith(
        {
          webhookSecret: {
            source: "env",
            provider: "wrong-source",
            id: "CLIQ_DOCTOR_SECRET",
          },
        },
        {
          secrets: {
            providers: {
              "wrong-source": { source: "file", path: "/tmp/secrets.json" },
            },
          },
        },
      ),
      {},
      createDeps(),
    );
    const config = stageOf(report, "config");
    expect(config.status).toBe("fail");
    const printed = JSON.stringify(report);
    expect(printed).toMatch(/source .*file.*ref requests .*env/i);
    expect(printed).not.toContain("live-value-never-print");
    delete process.env.CLIQ_DOCTOR_SECRET;
  });

  it("distinguishes an absent optional field from a broken reference", async () => {
    const report = await runCliqDoctor(
      cfgWith({ webhookSecret: undefined, refreshToken: undefined }),
      {},
      createDeps(),
    );
    const evidence = stageOf(report, "config").evidence.join(" ");
    expect(evidence).toContain("webhookSecret is not configured");
    expect(evidence).not.toMatch(/webhookSecret.*UNRESOLVED/);
  });
});
