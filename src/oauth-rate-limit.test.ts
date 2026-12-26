import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  CliqClient,
  CliqOAuthRateLimitError,
  isCliqOAuthRateLimitError,
  isZohoOAuthRateLimitResponse,
} from "./client.js";
import {
  runCliqDoctor,
  type CliqDoctorDeps,
  type CliqDoctorReport,
  type CliqDoctorStageId,
} from "./doctor-runner.js";
import { runCliqProvisionCommand } from "./provision-command.js";
import { formatCliqErrorForLog, type CliqLogger } from "./logger.js";
import { setCliqClientRegistry } from "./runtime-api.js";

const WEBHOOK_URL = "https://cliq.example.com/cliq/webhook";
const CLIENT_SECRET = "client-secret-test-value";
const WEBHOOK_SECRET = "webhook-secret-test-value";
const REFRESH_TOKEN = "refresh-token-test-value";

function cfgWith(section: Record<string, unknown> = {}): OpenClawConfig {
  return {
    session: { dmScope: "per-channel-peer" },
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

function captureLogger(): { logger: CliqLogger; calls: { level: string; msg: string }[] } {
  const calls: { level: string; msg: string }[] = [];
  return {
    calls,
    logger: {
      debug: (msg) => calls.push({ level: "debug", msg }),
      info: (msg) => calls.push({ level: "info", msg }),
      warn: (msg) => calls.push({ level: "warn", msg }),
      error: (msg) => calls.push({ level: "error", msg }),
    },
  };
}

function stageOf(report: CliqDoctorReport, id: CliqDoctorStageId) {
  const found = report.stages.find((item) => item.id === id);
  if (!found) throw new Error(`missing stage ${id}`);
  return found;
}

function makeClient(logger?: CliqLogger, refreshToken?: string): CliqClient {
  return new CliqClient(
    "client-id",
    CLIENT_SECRET,
    "openclaw-bot",
    "https://cliq.zoho.eu",
    "https://accounts.zoho.eu",
    { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, random: () => 0 },
    logger,
    refreshToken,
  );
}

describe("OAuth rate-limit detection and multi-scope caching (#403)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    setCliqClientRegistry(null);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setCliqClientRegistry(null);
    vi.useRealTimers();
  });

  it("classifies Zoho EU HTTP 400 rate-limit responses and HTTP 429 without false positives", () => {
    expect(
      isZohoOAuthRateLimitResponse(
        400,
        "Access Denied: You have made too many requests continuously.",
      ),
    ).toBe(true);
    expect(
      isZohoOAuthRateLimitResponse(
        400,
        JSON.stringify({
          error: "Access Denied",
          error_description: "You have made too many requests continuously. Please try again later.",
        }),
      ),
    ).toBe(true);
    expect(isZohoOAuthRateLimitResponse(429, "")).toBe(true);
    expect(isZohoOAuthRateLimitResponse(400, '{"error":"invalid_client"}')).toBe(false);
    expect(isZohoOAuthRateLimitResponse(400, '{"error":"invalid_scope"}')).toBe(false);
    expect(isZohoOAuthRateLimitResponse(401, "unauthorized")).toBe(false);
    expect(isZohoOAuthRateLimitResponse(200, "too many requests")).toBe(false);
  });

  it("reuses a prefetched multi-scope token across single-scope getAccessToken calls", async () => {
    const oauthScopes: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(input.toString());
      if (url.pathname === "/oauth/v2/token") {
        oauthScopes.push(url.searchParams.get("scope") ?? "");
        return new Response(
          JSON.stringify({
            access_token: "multi-scope-token",
            expires_in: 3600,
            scope: "ZohoCliq.Webhooks.CREATE ZohoCliq.Users.READ ZohoCliq.Channels.READ ZohoCliq.Bots.READ",
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const client = makeClient();
    await client.prefetchAccessToken([
      "ZohoCliq.Webhooks.CREATE",
      "ZohoCliq.Users.READ",
      "ZohoCliq.Channels.READ",
      "ZohoCliq.Bots.READ",
      "ZohoCliq.Webhooks.CREATE",
    ]);

    expect(oauthScopes).toEqual([
      "ZohoCliq.Webhooks.CREATE,ZohoCliq.Users.READ,ZohoCliq.Channels.READ,ZohoCliq.Bots.READ",
    ]);

    expect(await client.getAccessToken("ZohoCliq.Webhooks.CREATE")).toBe("multi-scope-token");
    expect(await client.getAccessToken("ZohoCliq.Users.READ")).toBe("multi-scope-token");
    expect(await client.getAccessToken("ZohoCliq.Channels.READ")).toBe("multi-scope-token");
    expect(await client.getAccessToken("ZohoCliq.Bots.READ")).toBe("multi-scope-token");
    expect(oauthScopes).toHaveLength(1);

    expect(client.getGrantedScopes("client_credentials", "ZohoCliq.Webhooks.CREATE")).toContain(
      "ZohoCliq.Webhooks.CREATE",
    );
    expect(client.getGrantedScopes("client_credentials", "ZohoCliq.Bots.CREATE")).toBeUndefined();
  });

  it("never reuses a cached token for a scope that Zoho did not grant", async () => {
    const oauthScopes: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(input.toString());
      if (url.pathname === "/oauth/v2/token") {
        const reqScope = url.searchParams.get("scope") ?? "";
        oauthScopes.push(reqScope);
        return new Response(
          JSON.stringify({
            access_token: `tok-${oauthScopes.length}`,
            expires_in: 3600,
            scope: reqScope.includes(",")
              ? "ZohoCliq.Webhooks.CREATE ZohoCliq.Users.READ"
              : reqScope,
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const client = makeClient();
    await client.prefetchAccessToken(["ZohoCliq.Webhooks.CREATE", "ZohoCliq.Users.READ", "ZohoCliq.Bots.READ"]);

    // Covered by Zoho's reported scope list: reused.
    expect(await client.getAccessToken("ZohoCliq.Users.READ")).toBe("tok-1");
    expect(oauthScopes).toHaveLength(1);

    // Omitted from Zoho's reported scope list: must mint separately.
    expect(await client.getAccessToken("ZohoCliq.Bots.READ")).toBe("tok-2");
    expect(oauthScopes).toHaveLength(2);
    expect(oauthScopes[1]).toBe("ZohoCliq.Bots.READ");
  });

  it("surfaces CliqOAuthRateLimitError without leaking body, pauses uncached fetches, and preserves cached tokens", async () => {
    let oauthCalls = 0;
    const { logger, calls } = captureLogger();
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(input.toString());
      if (url.pathname === "/oauth/v2/token") {
        oauthCalls++;
        const scope = url.searchParams.get("scope") ?? "";
        if (scope === "ZohoCliq.Webhooks.CREATE") {
          return new Response(
            JSON.stringify({ access_token: "cached-dm-token", expires_in: 3600 }),
            { status: 200 },
          );
        }
        return new Response(
          `Access Denied: You have made too many requests continuously. SECRET=${CLIENT_SECRET}`,
          { status: 400, headers: { "retry-after": "15" } },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const client = makeClient(logger);
    // Warm one scope first (simulates existing gateway cached token).
    expect(await client.getAccessToken("ZohoCliq.Webhooks.CREATE")).toBe("cached-dm-token");
    expect(oauthCalls).toBe(1);

    // Uncached scope hits Zoho EU 400 rate limit.
    let caught: unknown;
    try {
      await client.getAccessToken("ZohoCliq.Users.READ");
    } catch (err) {
      caught = err;
    }
    expect(isCliqOAuthRateLimitError(caught)).toBe(true);
    const err = caught as CliqOAuthRateLimitError;
    expect(err.status).toBe(400);
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfterMs).toBe(15_000);
    expect(err.message).toContain("rate_limited");
    expect(err.message).toContain("retry after 15s");
    expect(err.message).not.toContain(CLIENT_SECRET);
    expect(err.message).not.toContain("SECRET=");

    const failureLog = calls.find((c) => c.msg.includes("token request failed"));
    expect(failureLog?.msg).toContain("code=rate_limited");
    expect(failureLog?.msg).not.toContain(CLIENT_SECRET);
    expect(formatCliqErrorForLog(err)).toContain("code=rate_limited");

    // Subsequent uncached scopes fail fast during cooldown without hitting fetch.
    await expect(client.getAccessToken("ZohoCliq.Channels.READ")).rejects.toBeInstanceOf(
      CliqOAuthRateLimitError,
    );
    await expect(client.getAccessToken("ZohoCliq.Bots.READ")).rejects.toBeInstanceOf(
      CliqOAuthRateLimitError,
    );
    expect(oauthCalls).toBe(2);

    // Already-cached token continues to work (gateway keeps serving!).
    expect(await client.getAccessToken("ZohoCliq.Webhooks.CREATE")).toBe("cached-dm-token");
    expect(oauthCalls).toBe(2);
  });

  it("applies cooldown on HTTP 429 refresh_token rate limit and clears after expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T10:00:00.000Z"));
    let oauthCalls = 0;
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(input.toString());
      if (url.pathname === "/oauth/v2/token") {
        oauthCalls++;
        if (oauthCalls === 1) {
          return new Response("too many requests", {
            status: 429,
            headers: { "retry-after": "5" },
          });
        }
        return new Response(
          JSON.stringify({ access_token: "rt-recovered", expires_in: 3600 }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const client = makeClient(undefined, REFRESH_TOKEN);
    await expect(client.getRefreshedAccessToken()).rejects.toBeInstanceOf(CliqOAuthRateLimitError);
    await expect(client.getRefreshedAccessToken()).rejects.toBeInstanceOf(CliqOAuthRateLimitError);
    expect(oauthCalls).toBe(1);

    vi.advanceTimersByTime(6_000);
    expect(await client.getRefreshedAccessToken()).toBe("rt-recovered");
    expect(oauthCalls).toBe(2);
  });
});

describe("cliq doctor OAuth token reuse and rate-limit short-circuit (#403)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    setCliqClientRegistry(null);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setCliqClientRegistry(null);
  });

  function doctorDeps(overrides: Partial<CliqDoctorDeps> = {}): Partial<CliqDoctorDeps> {
    return {
      probeCapability: vi.fn(async (capability) => ({
        capabilityId: capability.id,
        scope: capability.scope,
        status: "ok" as const,
        httpStatus: 200,
      })),
      runPreflight: vi.fn(async () => ({
        ok: true,
        url: WEBHOOK_URL,
        nonce: "n1",
        dispatched: false,
        stages: [
          { id: "url" as const, label: "URL", status: "pass" as const, detail: "ok" },
        ],
      })),
      hasDurableSurface: () => true,
      sleep: vi.fn(async () => {}),
      randomUUID: () => "nonce-1",
      now: () => new Date("2026-12-26T10:00:00.000Z"),
      ...overrides,
    };
  }

  it("requests only ONE client_credentials token across all doctor stages", async () => {
    const ccScopes: string[] = [];
    let refreshCalls = 0;
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(input.toString());
      if (url.pathname === "/oauth/v2/token") {
        if (url.searchParams.get("grant_type") === "refresh_token") {
          refreshCalls++;
          return new Response(
            JSON.stringify({
              access_token: "rt-token",
              expires_in: 3600,
              scope: "ZohoCliq.Channels.UPDATE ZohoCliq.Messages.UPDATE ZohoCliq.Chats.UPDATE",
            }),
            { status: 200 },
          );
        }
        const scope = url.searchParams.get("scope") ?? "";
        ccScopes.push(scope);
        return new Response(
          JSON.stringify({
            access_token: "cc-multi-token",
            expires_in: 3600,
            scope: scope.split(",").join(" "),
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v2/users") {
        return new Response(JSON.stringify({ data: [{ user_id: "u1", name: "Ada" }] }), { status: 200 });
      }
      if (url.pathname === "/api/v2/channels") {
        return new Response(JSON.stringify({ data: [{ id: "c1", unique_name: "general" }] }), { status: 200 });
      }
      if (url.pathname === "/api/v3/bots") {
        return new Response(JSON.stringify({ data: [{ id: "b-1", unique_name: "openclaw-bot", status: "enabled" }] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sleep = vi.fn(async () => {});
    const report = await runCliqDoctor(
      cfgWith(),
      {},
      doctorDeps({ sleep }),
    );

    expect(ccScopes).toHaveLength(1);
    expect(ccScopes[0]).toContain("ZohoCliq.Webhooks.CREATE");
    expect(ccScopes[0]).toContain("ZohoCliq.Users.READ");
    expect(ccScopes[0]).toContain("ZohoCliq.Channels.READ");
    expect(ccScopes[0]).toContain("ZohoCliq.Bots.READ");
    expect(refreshCalls).toBe(1);
    expect(stageOf(report, "runtime").status).toBe("pass");
    expect(stageOf(report, "oauth").status).toBe("pass");
    expect(stageOf(report, "oauth").evidence.join(" ")).toMatch(/reused cached multi-scope token/);
    expect(stageOf(report, "discovery").status).toBe("pass");
  });

  it("stops immediately on Zoho EU 400 rate limit with a clear message and no bogus missing-scope hints", async () => {
    let oauthCalls = 0;
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(input.toString());
      if (url.pathname === "/oauth/v2/token") {
        oauthCalls++;
        return new Response(
          "Access Denied: You have made too many requests continuously.",
          { status: 400 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const report = await runCliqDoctor(cfgWith(), {}, doctorDeps());

    // Exactly ONE token request — no retry storm across every scope!
    expect(oauthCalls).toBe(1);
    expect(report.outcome).toBe("failed");

    const runtime = stageOf(report, "runtime");
    const oauth = stageOf(report, "oauth");
    const capabilities = stageOf(report, "capabilities");
    const bot = stageOf(report, "bot_handlers");
    const discovery = stageOf(report, "discovery");

    expect(runtime.status).toBe("fail");
    expect(runtime.boundary).toBe("oauth_rate_limit");
    expect(oauth.status).toBe("fail");
    expect(oauth.boundary).toBe("oauth_rate_limit");
    expect(oauth.evidence.join(" ")).toMatch(/rate-limited OAuth token requests/i);
    expect(oauth.remediation.join(" ")).toMatch(/Wait before rerunning/i);

    expect(capabilities.status).toBe("skipped");
    expect(bot.status).toBe("skipped");
    expect(discovery.status).toBe("skipped");
    expect(JSON.stringify(report)).not.toMatch(/Grant ZohoCliq\.Users\.READ/);
    expect(JSON.stringify(report)).not.toContain(CLIENT_SECRET);
  });

  it("falls back to staggered per-scope requests when combined prefetch returns invalid_scope", async () => {
    const ccScopes: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(input.toString());
      if (url.pathname === "/oauth/v2/token") {
        if (url.searchParams.get("grant_type") === "refresh_token") {
          return new Response(
            JSON.stringify({ access_token: "rt-token", expires_in: 3600 }),
            { status: 200 },
          );
        }
        const scope = url.searchParams.get("scope") ?? "";
        ccScopes.push(scope);
        if (scope.includes(",")) {
          return new Response(JSON.stringify({ error: "invalid_scope" }), { status: 400 });
        }
        if (scope === "ZohoCliq.Bots.READ") {
          return new Response(JSON.stringify({ error: "invalid_scope" }), { status: 400 });
        }
        return new Response(
          JSON.stringify({ access_token: `tok-${scope}`, expires_in: 3600, scope }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v2/users") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.pathname === "/api/v2/channels") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const sleep = vi.fn(async () => {});
    const report = await runCliqDoctor(cfgWith(), {}, doctorDeps({ sleep }));

    // Prefetch tried once, then individual scopes ran with staggering.
    expect(ccScopes[0]).toContain(",");
    expect(sleep).toHaveBeenCalled();
    expect(stageOf(report, "oauth").status).toBe("pass");
    const capEvidence = stageOf(report, "capabilities").evidence.join(" ");
    expect(capEvidence).toContain("user_lookup=pass");
    expect(capEvidence).toContain("channel_lookup=pass");
    expect(capEvidence).toContain("bot_read=fail");
  });

  it("stops remaining capabilities when refresh_token hits a rate limit", async () => {
    const client = makeClient(undefined, REFRESH_TOKEN);
    const getRefreshed = vi.spyOn(client, "getRefreshedAccessToken").mockRejectedValue(
      new CliqOAuthRateLimitError(400, "refresh_token"),
    );
    vi.spyOn(client, "prefetchAccessToken").mockResolvedValue("cc-multi");
    vi.spyOn(client, "getAccessToken").mockResolvedValue("cc-multi");

    const report = await runCliqDoctor(
      cfgWith(),
      {},
      doctorDeps({
        getClient: () => client,
        probeStatus: vi.fn(async () => ({ ok: true, reason: "ok" })),
      }),
    );

    expect(getRefreshed).toHaveBeenCalledTimes(1);
    expect(stageOf(report, "oauth").boundary).toBe("oauth_rate_limit");
    expect(stageOf(report, "capabilities").status).toBe("skipped");
    expect(stageOf(report, "discovery").status).toBe("skipped");
  });
});

describe("cliq provision prefetch and rate-limit handling (#403)", () => {
  it("prefetches setup scopes once before provisioning and fails cleanly on rate limit", async () => {
    const prefetchAccessToken = vi.fn(async () => {
      throw new CliqOAuthRateLimitError(400, "client_credentials", 10_000);
    });
    const provision = vi.fn();
    const errors: string[] = [];

    const code = await runCliqProvisionCommand(
      {
        cfg: cfgWith(),
        botId: "openclaw-bot",
        publicWebhookUrl: WEBHOOK_URL,
        provisionHandlers: true,
        clientSecret: CLIENT_SECRET,
        webhookSecret: WEBHOOK_SECRET,
      },
      {
        provision: provision as never,
        resolveClient: (() => ({ prefetchAccessToken })) as never,
        mutateConfigFile: vi.fn(async () => {}),
        writeLine: () => {},
        writeError: (line) => errors.push(line),
      },
    );

    expect(code).toBe(1);
    expect(prefetchAccessToken).toHaveBeenCalledTimes(1);
    expect(prefetchAccessToken).toHaveBeenCalledWith([
      "ZohoCliq.Bots.READ",
      "ZohoCliq.Bots.CREATE",
      "ZohoCliq.Bots.UPDATE",
    ]);
    expect(provision).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("rate_limited");
  });
});
