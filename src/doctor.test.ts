import { describe, it, expect } from "vitest";
import {
  cliqDoctorAdapter,
  collectCliqPreviewWarnings,
  collectCliqMutableAllowlistWarnings,
  readCliqDoctorSection,
} from "./doctor.js";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";

function cfgWith(section: Record<string, unknown>): OpenClawConfig {
  return { channels: { cliq: section } } as unknown as OpenClawConfig;
}

const DOCTOR_FIX = "openclaw doctor --fix";

describe("cliqDoctorAdapter shape", () => {
  it("declares topOnly dmAllowFromMode and skips the default empty group allowlist warning", () => {
    expect(cliqDoctorAdapter.dmAllowFromMode).toBe("topOnly");
    expect(
      cliqDoctorAdapter.shouldSkipDefaultEmptyGroupAllowlistWarning?.({
        account: {},
        channelName: "cliq",
        prefix: "channels.cliq",
      }),
    ).toBe(true);
  });
});

describe("readCliqDoctorSection", () => {
  it("returns null when there is no channels.cliq section", () => {
    expect(readCliqDoctorSection({} as unknown as OpenClawConfig)).toBeNull();
    expect(
      readCliqDoctorSection({ channels: {} } as unknown as OpenClawConfig),
    ).toBeNull();
    expect(
      readCliqDoctorSection({
        channels: { cliq: "not-an-object" },
      } as unknown as OpenClawConfig),
    ).toBeNull();
  });

  it("returns the section object when present", () => {
    const cfg = cfgWith({ botId: "b" });
    expect(readCliqDoctorSection(cfg)).toEqual({ botId: "b" });
  });
});

describe("collectCliqPreviewWarnings", () => {
  it("returns nothing when the channel is absent", () => {
    expect(
      collectCliqPreviewWarnings({
        cfg: {} as unknown as OpenClawConfig,
        doctorFixCommand: DOCTOR_FIX,
      }),
    ).toEqual([]);
  });

  it("warns about all missing core credentials in one line", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({ dmPolicy: "open", allowFrom: ["u1"] }),
      doctorFixCommand: DOCTOR_FIX,
    });
    // dmPolicy open + non-empty allowFrom suppresses the empty-allowlist and
    // open+wildcard warnings so only the missing-creds + missing-webhookSecret
    // lines remain.
    const credsLine = warnings.find((w) => /missing required credentials/.test(w));
    expect(credsLine).toBeDefined();
    expect(credsLine!).toMatch(/clientId.*clientSecret.*botId/);
    expect(credsLine!).toContain(DOCTOR_FIX);
  });

  it("warns about a missing webhook secret even when core creds are present", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        dmPolicy: "open",
        allowFrom: ["u1"],
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.some((w) => /webhookSecret is not set/.test(w))).toBe(true);
    expect(warnings.some((w) => /replyContextRecovery is not enabled/.test(w))).toBe(true);
  });

  it("warns about wildcard allowFrom under open dmPolicy", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["*"],
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.some((w) => /dmPolicy is "open".*wildcard/.test(w))).toBe(true);
  });

  it("reports the honest organization boundary for an acknowledged trusted-organization deployment", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["*"],
        trustedOrganization: { acknowledged: true, label: "Pay-Jet" },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.some((w) => /trustedOrganization is acknowledged/.test(w))).toBe(true);
    expect(warnings.some((w) => /not a signed tenant claim/.test(w))).toBe(true);
  });

  it("warns precisely when explicit mode conflicts with legacy preview", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
        streaming: { mode: "progress", preview: "off" },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(
      warnings.some(
        (warning) =>
          /streaming\.mode \("progress"\)/.test(warning) &&
          /streaming\.preview \("off"\)/.test(warning) &&
          /explicit mode wins/.test(warning) &&
          warning.includes(DOCTOR_FIX),
      ),
    ).toBe(true);
  });

  it("does not warn when explicit mode and legacy preview agree", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
        streaming: { mode: "partial", preview: "on" },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.some((warning) => /disagree/.test(warning))).toBe(false);
  });

  it("does not warn about streaming when mode is explicitly off", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
        streaming: { mode: "off" },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.some((warning) => /streaming\.mode resolves/.test(warning))).toBe(false);
  });

  it("notes that streaming.preview=on needs a refreshToken for live-edit", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
        streaming: { preview: "on" },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(
      warnings.some((w) => /streaming\.mode/.test(w) && /refreshToken/.test(w)),
    ).toBe(true);
  });

  it("notes that the default-on streaming preview needs a refreshToken", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(
      warnings.some((w) => /streaming\.mode/.test(w) && /refreshToken/.test(w)),
    ).toBe(true);
  });

  it("does not warn about streaming.preview when it is explicitly off", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
        streaming: { preview: "off" },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.some((w) => /streaming\.(preview|mode)/.test(w))).toBe(false);
  });

  it("does not warn about the default-on streaming preview when a refreshToken is present", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.some((w) => /streaming\.(preview|mode)/.test(w))).toBe(false);
  });

  it("does not warn about streaming.preview when a refreshToken is present", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
        streaming: { preview: "on" },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.some((w) => /streaming\.(preview|mode)/.test(w))).toBe(false);
  });

  it("does not warn about wildcard allowFrom under allowlist dmPolicy (covered by empty/open checks)", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "allowlist",
        allowFrom: ["*"],
        replyContextRecovery: { enabled: true },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    // Wildcard under allowlist still admits everyone, but the policy is the
    // explicit opt-in; preview only flags the open+wildcard combination and
    // the empty-allowlist case. So no warning here.
    expect(warnings).toEqual([]);
  });

  it("warns about an empty allowFrom under the default allowlist policy", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        // dmPolicy defaults to "allowlist"
        replyContextRecovery: { enabled: true },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/allowFrom is empty/);
  });

  it("warns that ackPolicy immediate is a deprecated alias of after_receive_record", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["someone"],
        ackPolicy: "immediate",
        replyContextRecovery: { enabled: true },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/ackPolicy is "immediate" \(deprecated alias\)/);
    expect(warnings[0]).toMatch(/after_receive_record/);
    expect(warnings[0]).toMatch(/re-dispatches exactly once/);
  });

  it("emits no warnings for a clean, locked-down config", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "allowlist",
        allowFrom: ["user@example.com"],
        replyContextRecovery: { enabled: true },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings).toEqual([]);
  });

  it("emits multiple warnings when several issues stack", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        botId: "bot", // missing clientId + clientSecret
        dmPolicy: "allowlist", // empty allowFrom
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    // 1) missing creds (clientId, clientSecret) + 2) missing webhookSecret +
    // 3) empty allowFrom under allowlist policy.
    expect(warnings).toHaveLength(3);
    expect(warnings.some((w) => /missing required credentials/.test(w))).toBe(true);
    expect(warnings.some((w) => /webhookSecret is not set/.test(w))).toBe(true);
    expect(warnings.some((w) => /allowFrom is empty/.test(w))).toBe(true);
  });
});

describe("collectCliqPreviewWarnings — data-center validation (issue #46)", () => {
  const base = {
    clientId: "id",
    clientSecret: "secret",
    botId: "bot",
    refreshToken: "rt",
    webhookSecret: "s",
    dmPolicy: "open" as const,
    allowFrom: ["u1"],
    replyContextRecovery: { enabled: true },
  };

  it("warns when only oauthBase is set (apiBase defaults to EU)", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({ ...base, oauthBase: "https://accounts.zoho.com" }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/only one of oauthBase \/ apiBase is set/);
    expect(warnings[0]).toContain("apiBase=—");
  });

  it("warns when only apiBase is set (oauthBase defaults to EU)", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({ ...base, apiBase: "https://cliq.zoho.com" }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/only one of oauthBase \/ apiBase is set/);
  });

  it("warns when oauthBase and apiBase point at different regions", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        ...base,
        oauthBase: "https://accounts.zoho.com",
        apiBase: "https://cliq.zoho.in",
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/point at different Zoho data centers/);
  });

  it("does not warn when both are set to the same region", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        ...base,
        oauthBase: "https://accounts.zoho.in",
        apiBase: "https://cliq.zoho.in",
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings).toEqual([]);
  });

  it("does not warn when neither is set (EU default is consistent)", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({ ...base }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings).toEqual([]);
  });

  it("does not warn for a non-region custom apiBase + oauthBase that match no DC", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        ...base,
        oauthBase: "https://accounts.example.internal",
        apiBase: "https://cliq.example.internal",
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    // Both set, neither matches a known DC — no region-mismatch warning
    // (cannot prove they disagree without a known-region mapping).
    expect(warnings).toEqual([]);
  });
});

describe("collectCliqMutableAllowlistWarnings", () => {
  it("returns nothing when there is no section", () => {
    expect(
      collectCliqMutableAllowlistWarnings({
        cfg: {} as unknown as OpenClawConfig,
      }),
    ).toEqual([]);
  });

  it("warns about a wildcard allowlist doctor will not auto-edit", () => {
    const warnings = collectCliqMutableAllowlistWarnings({
      cfg: cfgWith({ allowFrom: ["*"] }),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/wildcard.*doctor will not edit/);
  });

  it("does not warn for a concrete allowlist", () => {
    const warnings = collectCliqMutableAllowlistWarnings({
      cfg: cfgWith({ allowFrom: ["u1", "u2"] }),
    });
    expect(warnings).toEqual([]);
  });

  it("does not warn for an empty allowlist", () => {
    const warnings = collectCliqMutableAllowlistWarnings({
      cfg: cfgWith({ allowFrom: [] }),
    });
    expect(warnings).toEqual([]);
  });
});

describe("collectCliqPreviewWarnings — capability warnings", () => {
  it("warns about missing refreshToken when core creds are present", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    const rtRequired = warnings.find((w) =>
      w.includes("no refreshToken configured") &&
      w.includes("Channel send"),
    );
    expect(rtRequired).toBeDefined();
    expect(rtRequired!).toContain("Channel send");
    expect(rtRequired!).toContain("Message edit / streaming");
    expect(rtRequired!).toContain("Native chat typing");
  });

  it("warns about degraded optional features when refreshToken is missing", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    const degraded = warnings.find((w) =>
      w.includes("Optional features degraded"),
    );
    expect(degraded).toBeDefined();
    expect(degraded!).toContain("reactions");
  });

  it("suppresses capability warnings when refreshToken is configured", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        refreshToken: "rt",
        webhookSecret: "s",
        dmPolicy: "open",
        allowFrom: ["u1"],
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    const capWarnings = warnings.filter(
      (w) => w.includes("no refreshToken") || w.includes("Optional features"),
    );
    expect(capWarnings).toEqual([]);
  });

  it("suppresses capability warnings when core creds are missing", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        dmPolicy: "open",
        allowFrom: ["u1"],
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    const capWarnings = warnings.filter(
      (w) => w.includes("no refreshToken") || w.includes("Optional features"),
    );
    expect(capWarnings).toEqual([]);
  });
});

describe("collectCliqPreviewWarnings — inbound catch-up (issue #229)", () => {
  it("reports enabled catch-up as unavailable without a refresh token", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        webhookSecret: "wh",
        dmPolicy: "open",
        inboundCatchup: { enabled: true },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.join("\n")).toContain("inboundCatchup is enabled but no refreshToken");
    expect(warnings.join("\n")).toContain("ZohoCliq.Messages.READ");
  });

  it("stays silent when catch-up is disabled", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "bot",
        webhookSecret: "wh",
        dmPolicy: "open",
        inboundCatchup: { enabled: false },
      }),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(warnings.join("\n")).not.toContain("inboundCatchup");
  });
});

describe("cliqDoctorAdapter integration with the doctor adapter contract", () => {
  it("collectPreviewWarnings routes through the adapter", async () => {
    const lines = await cliqDoctorAdapter.collectPreviewWarnings!({
      cfg: cfgWith({}),
      doctorFixCommand: DOCTOR_FIX,
    });
    expect(lines.some((l) => /missing required credentials/.test(l))).toBe(true);
  });

  it("collectMutableAllowlistWarnings routes through the adapter", async () => {
    const lines = await cliqDoctorAdapter.collectMutableAllowlistWarnings!({
      cfg: cfgWith({ allowFrom: ["*"] }),
    });
    expect(lines).toHaveLength(1);
  });
});

describe("collectCliqPreviewWarnings — maintenance capabilities (issue #93)", () => {
  it("stays silent about setup scopes it cannot observe, so a healthy install is not degraded", () => {
    // Doctor is static: it cannot distinguish a runtime-only consent from a
    // provisioning one. Enforcement belongs where evidence exists — the
    // bot_read probe and the provisioning capability gate.
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "franzi",
        webhookSecret: "wh",
        refreshToken: "rt",
        publicWebhookUrl: "https://cliq.example.com/cliq/webhook",
      }),
      doctorFixCommand: "openclaw doctor --fix",
    });
    expect(warnings.filter((w) => w.includes("ZohoCliq.Bots."))).toEqual([]);
  });

  it("uses the matrix's per-capability refresh-token instructions", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "franzi",
        webhookSecret: "wh",
      }),
      doctorFixCommand: "openclaw doctor --fix",
    });
    const joined = warnings.join("\n");
    expect(joined).toContain("ZohoCliq.Channels.UPDATE");
    expect(joined).toContain("ZohoCliq.Messages.UPDATE");
    expect(joined).toMatch(/authorization_code exchange/i);
  });

  it("warns when streaming is active, groups may be used, and channelPost resolves to v2 (issue #379)", () => {
    for (const apiVersion of ["v2", { channelPost: "v2" }] as const) {
      const warnings = collectCliqPreviewWarnings({
        cfg: cfgWith({
          clientId: "id",
          clientSecret: "secret",
          botId: "franzi",
          webhookSecret: "wh",
          refreshToken: "rt",
          apiVersion,
          streaming: { mode: "progress" },
        }),
        doctorFixCommand: "openclaw doctor --fix",
      });
      const joined = warnings.join("\n");
      expect(joined).toContain('apiVersion.channelPost resolves to "v2"');
      expect(joined).toContain('apiVersion.channelPost to "v3"');
      expect(joined).toContain('streaming.mode to "off"');
    }
  });

  it("does not warn about channelPost v2 when default v3 is used, groups are disabled, or streaming is off (issue #379)", () => {
    const defaultV3 = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "franzi",
        webhookSecret: "wh",
        refreshToken: "rt",
        streaming: { mode: "progress" },
      }),
      doctorFixCommand: "openclaw doctor --fix",
    });
    expect(defaultV3.join("\n")).not.toContain('apiVersion.channelPost resolves to "v2"');

    const groupsDisabled = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "franzi",
        webhookSecret: "wh",
        refreshToken: "rt",
        groupPolicy: "disabled",
        apiVersion: { channelPost: "v2" },
        streaming: { mode: "progress" },
      }),
      doctorFixCommand: "openclaw doctor --fix",
    });
    expect(groupsDisabled.join("\n")).not.toContain('apiVersion.channelPost resolves to "v2"');

    const streamingOff = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "franzi",
        webhookSecret: "wh",
        refreshToken: "rt",
        apiVersion: { channelPost: "v2" },
        streaming: { mode: "off" },
      }),
      doctorFixCommand: "openclaw doctor --fix",
    });
    expect(streamingOff.join("\n")).not.toContain('apiVersion.channelPost resolves to "v2"');
  });

  it("warns about channels and ZohoCliq.Messages.UPDATE when refreshToken is missing and groups may be used", () => {
    const warnings = collectCliqPreviewWarnings({
      cfg: cfgWith({
        clientId: "id",
        clientSecret: "secret",
        botId: "franzi",
        webhookSecret: "wh",
        streaming: { mode: "progress" },
      }),
      doctorFixCommand: "openclaw doctor --fix",
    });
    const joined = warnings.join("\n");
    expect(joined).toContain("DMs and channels");
    expect(joined).toContain("ZohoCliq.Messages.UPDATE");
    expect(joined).toContain("refreshToken");
  });
});

describe("collectCliqPreviewWarnings — always-on native commands (issue #406)", () => {
  const base = {
    clientId: "id",
    clientSecret: "secret",
    botId: "franzi",
    webhookSecret: "wh",
    refreshToken: "rt",
  };

  it("warns when requireMention is false and commands.unmentioned resolves to off", () => {
    for (const overrides of [
      { allowFrom: [], groups: { ops: { requireMention: false }, dev: { requireMention: false } } },
      { allowFrom: ["*"], groups: { dev: { requireMention: false } } },
      { allowFrom: ["u123"], commands: { unmentioned: "off" }, groups: { dev: { requireMention: false } } },
      { allowFrom: ["u123"], commands: { unmentioned: "allowlist" }, groups: { dev: { requireMention: false, commandUnmentioned: "off" } } },
    ]) {
      const warnings = collectCliqPreviewWarnings({
        cfg: cfgWith({ ...base, ...overrides }),
        doctorFixCommand: "openclaw doctor --fix",
      });
      const hit = warnings.find((w) => w.includes("requireMention: false"));
      expect(hit).toBeDefined();
      expect(hit).toContain("/new");
      expect(hit).toContain("@mention");
      expect(hit).toContain('channels.cliq.commands.unmentioned: "allowlist"');
    }
    const multi = collectCliqPreviewWarnings({
      cfg: cfgWith({
        ...base,
        allowFrom: [],
        groups: { ops: { requireMention: false }, dev: { requireMention: false } },
      }),
      doctorFixCommand: "openclaw doctor --fix",
    });
    expect(multi.find((w) => w.includes("requireMention: false"))).toContain("(dev, ops)");
  });

  it("does not warn when commands.unmentioned resolves to allowlist, groups are disabled, or requireMention is not false", () => {
    for (const overrides of [
      { allowFrom: ["u123"], groups: { dev: { requireMention: false } } },
      { allowFrom: ["*"], commands: { unmentioned: "allowlist" }, groups: { dev: { requireMention: false } } },
      { allowFrom: [], groups: { dev: { requireMention: false, commandUnmentioned: "allowlist" } } },
      { allowFrom: [], groups: { "*": { commandUnmentioned: "allowlist" }, dev: { requireMention: false } } },
      { allowFrom: [], groupPolicy: "disabled", groups: { dev: { requireMention: false } } },
      { allowFrom: [], groups: { dev: { requireMention: true } } },
    ]) {
      const warnings = collectCliqPreviewWarnings({
        cfg: cfgWith({ ...base, ...overrides }),
        doctorFixCommand: "openclaw doctor --fix",
      });
      expect(warnings.find((w) => w.includes("requireMention: false"))).toBeUndefined();
    }
  });
});
