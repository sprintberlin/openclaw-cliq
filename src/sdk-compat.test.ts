import { afterEach, describe, expect, it, vi } from "vitest";

const RUNTIME_MODULE = "openclaw/plugin-sdk/conversation-runtime";
const GATEWAY_MODULE = "openclaw/plugin-sdk/gateway-runtime";
const CHANNEL_INBOUND_MODULE = "openclaw/plugin-sdk/channel-inbound";
const WEBHOOK_GUARDS_MODULE = "openclaw/plugin-sdk/webhook-request-guards";

async function loadResolver() {
  vi.resetModules();
  return import("./sdk-compat.js");
}

afterEach(() => {
  vi.doUnmock(RUNTIME_MODULE);
  vi.doUnmock(GATEWAY_MODULE);
  vi.doUnmock(CHANNEL_INBOUND_MODULE);
  vi.doUnmock(WEBHOOK_GUARDS_MODULE);
  vi.doUnmock("node:fs");
  vi.resetModules();
});

describe("resolveChannelPairingApprove", () => {
  it("returns and caches the helper when the symbol is present", async () => {
    const approve = vi.fn(async () => ({ id: "user-1" }));
    const factory = vi.fn(() => ({ approveChannelPairingCode: approve }));
    vi.doMock(RUNTIME_MODULE, factory);

    const { resolveChannelPairingApprove } = await loadResolver();

    await expect(resolveChannelPairingApprove()).resolves.toBe(approve);
    await expect(resolveChannelPairingApprove()).resolves.toBe(approve);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("returns null when the symbol is absent", async () => {
    vi.doMock(RUNTIME_MODULE, () => ({ readChannelAllowFromStore: vi.fn() }));

    const { resolveChannelPairingApprove } = await loadResolver();

    await expect(resolveChannelPairingApprove()).resolves.toBeNull();
  });

  it("returns null when importing the SDK module throws", async () => {
    vi.doMock(RUNTIME_MODULE, () => {
      throw new Error("module unavailable");
    });

    const { resolveChannelPairingApprove } = await loadResolver();

    await expect(resolveChannelPairingApprove()).resolves.toBeNull();
  });

  it("returns null when the property is not a function", async () => {
    vi.doMock(RUNTIME_MODULE, () => ({ approveChannelPairingCode: "not-callable" }));

    const { resolveChannelPairingApprove } = await loadResolver();

    await expect(resolveChannelPairingApprove()).resolves.toBeNull();
  });
});

describe("resolveChannelReadyPatch", () => {
  it("returns and caches the helper when the symbol is present", async () => {
    const ready = vi.fn((extras?: Record<string, unknown>) => ({
      running: true,
      connected: true,
      lifecycle: "ready",
      ...extras,
    }));
    const factory = vi.fn(() => ({ channelReadyPatch: ready }));
    vi.doMock(GATEWAY_MODULE, factory);

    const { resolveChannelReadyPatch } = await loadResolver();

    await expect(resolveChannelReadyPatch()).resolves.toBe(ready);
    await expect(resolveChannelReadyPatch()).resolves.toBe(ready);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("returns null when the symbol is absent (older OpenClaw)", async () => {
    vi.doMock(GATEWAY_MODULE, () => ({ createConnectedChannelStatusPatch: vi.fn() }));

    const { resolveChannelReadyPatch } = await loadResolver();

    await expect(resolveChannelReadyPatch()).resolves.toBeNull();
  });

  it("returns null when importing the SDK module throws", async () => {
    vi.doMock(GATEWAY_MODULE, () => {
      throw new Error("module unavailable");
    });

    const { resolveChannelReadyPatch } = await loadResolver();

    await expect(resolveChannelReadyPatch()).resolves.toBeNull();
  });
});

describe("readInboundProcessedOutcome", () => {
  it("reads a processed outcome attached to the turn result", async () => {
    vi.doMock(CHANNEL_INBOUND_MODULE, () => ({}));
    const { readInboundProcessedOutcome } = await loadResolver();

    await expect(
      readInboundProcessedOutcome({
        processedOutcome: { outcome: "skipped", reason: "duplicate" },
      }),
    ).resolves.toEqual({ outcome: "skipped", reason: "duplicate" });
  });

  it("uses and caches a dynamically resolved reader when available", async () => {
    const reader = vi.fn(() => ({ outcome: "skipped", reason: "reply-operation-active" }));
    const factory = vi.fn(() => ({ readInboundProcessedOutcome: reader }));
    vi.doMock(CHANNEL_INBOUND_MODULE, factory);
    const {
      readInboundProcessedOutcome,
      resolveInboundProcessedOutcomeReader,
    } = await loadResolver();

    const result = { dispatchResult: { queuedFinal: false } };
    await expect(readInboundProcessedOutcome(result)).resolves.toEqual({
      outcome: "skipped",
      reason: "reply-operation-active",
    });
    await expect(resolveInboundProcessedOutcomeReader()).resolves.toBe(reader);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("returns null when no compatible reader or outcome is available", async () => {
    vi.doMock(CHANNEL_INBOUND_MODULE, () => ({ runChannelInboundEvent: vi.fn() }));
    const { readInboundProcessedOutcome } = await loadResolver();

    await expect(readInboundProcessedOutcome({ dispatchResult: {} })).resolves.toBeNull();
  });
});

describe("resolveRunDetachedWebhookWork (issue #122)", () => {
  it("returns and caches the helper when the symbol is present (>= 2026.8.2)", async () => {
    const runDetached = vi.fn(async (work: () => Promise<unknown>) => await work());
    const factory = vi.fn(() => ({ runDetachedWebhookWork: runDetached }));
    vi.doMock(WEBHOOK_GUARDS_MODULE, factory);

    const { resolveRunDetachedWebhookWork } = await loadResolver();

    await expect(resolveRunDetachedWebhookWork()).resolves.toBe(runDetached);
    await expect(resolveRunDetachedWebhookWork()).resolves.toBe(runDetached);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("returns null when the symbol is absent", async () => {
    vi.doMock(WEBHOOK_GUARDS_MODULE, () => ({ someOtherGuard: vi.fn() }));

    const { resolveRunDetachedWebhookWork } = await loadResolver();

    await expect(resolveRunDetachedWebhookWork()).resolves.toBeNull();
  });

  it("returns null when importing the SDK module throws", async () => {
    vi.doMock(WEBHOOK_GUARDS_MODULE, () => {
      throw new Error("module unavailable");
    });

    const { resolveRunDetachedWebhookWork } = await loadResolver();

    await expect(resolveRunDetachedWebhookWork()).resolves.toBeNull();
  });

  it("returns null when the property is not a function", async () => {
    vi.doMock(WEBHOOK_GUARDS_MODULE, () => ({ runDetachedWebhookWork: "not-callable" }));

    const { resolveRunDetachedWebhookWork } = await loadResolver();

    await expect(resolveRunDetachedWebhookWork()).resolves.toBeNull();
  });
});

describe("parseOpenClawReleaseVersion (issue #369)", () => {
  it("parses stable, pre-release, legacy dot-beta, and build-metadata calendar versions", async () => {
    const { parseOpenClawReleaseVersion } = await loadResolver();

    expect(parseOpenClawReleaseVersion("2026.8.2")).toEqual({
      year: 2026,
      month: 8,
      patch: 2,
      prerelease: [],
    });
    expect(parseOpenClawReleaseVersion("2026.8.10")).toEqual({
      year: 2026,
      month: 8,
      patch: 10,
      prerelease: [],
    });
    expect(parseOpenClawReleaseVersion("2026.10.2")).toEqual({
      year: 2026,
      month: 10,
      patch: 2,
      prerelease: [],
    });
    expect(parseOpenClawReleaseVersion("2026.12.12-beta.3")).toEqual({
      year: 2026,
      month: 12,
      patch: 12,
      prerelease: ["beta", 3],
    });
    expect(parseOpenClawReleaseVersion("2026.8.2.beta.1")).toEqual({
      year: 2026,
      month: 8,
      patch: 2,
      prerelease: ["beta", 1],
    });
    expect(parseOpenClawReleaseVersion("  v2026.12.11+sha.abc123  ")).toEqual({
      year: 2026,
      month: 12,
      patch: 11,
      prerelease: [],
    });
  });

  it.each([
    "",
    "   ",
    "2026.8",
    "2026.8.2.1",
    "2026.8.2-",
    "2026.8.2-beta..1",
    "2026.8.2-beta.",
    "2026.8.2-.beta",
    "2026.8.2+",
    "2026.8.2+build..1",
    "2026.8.2+a+b",
    "2026.8.2 beta.1",
    "not-a-version",
  ])("returns null for malformed version %j", async (raw) => {
    const { parseOpenClawReleaseVersion } = await loadResolver();
    expect(parseOpenClawReleaseVersion(raw)).toBeNull();
  });
});

describe("compareOpenClawReleaseVersions (issue #369)", () => {
  it("orders releases numerically when lexicographic string order disagrees", async () => {
    const { compareOpenClawReleaseVersions } = await loadResolver();

    const lexicographicDisagreements: Array<[string, string]> = [
      ["2026.8.10", "2026.8.2"],
      ["2026.10.2", "2026.8.2"],
      ["2026.10.2", "2026.9.8"],
      ["2026.11.5", "2026.8.2"],
      ["2026.12.10", "2026.8.2"],
      ["2026.12.11", "2026.12.2"],
      ["2026.8.2-beta.10", "2026.8.2-beta.2"],
      // Lexicographically `"2026.8.2-beta.1" > "2026.8.2"`, but pre-releases
      // strictly precede their matching stable release.
      ["2026.8.2", "2026.8.2-beta.1"],
    ];

    for (const [newer, older] of lexicographicDisagreements) {
      // Confirm each case actually triggers the old string-comparison bug.
      expect(newer < older).toBe(true);
      expect(compareOpenClawReleaseVersions(newer, older)).toBe(1);
      expect(compareOpenClawReleaseVersions(older, newer)).toBe(-1);
    }
  });

  it("enforces a total release order across patches, months, years, and pre-release formats", async () => {
    const { compareOpenClawReleaseVersions } = await loadResolver();

    const ascending = [
      "2025.12.31",
      "2026.7.1",
      "2026.8.1-beta.3",
      "2026.8.1",
      "2026.8.2-1",
      "2026.8.2-alpha.1",
      "2026.8.2-beta",
      "2026.8.2-beta.1",
      "2026.8.2-beta.2",
      "2026.8.2-beta.10",
      "2026.8.2-rc.1",
      "2026.8.2",
      "2026.8.3-beta.1",
      "2026.8.3",
      "2026.8.10",
      "2026.9.8",
      "2026.10.1-beta.2",
      "2026.10.2",
      "2026.11.5",
      "2026.12.2",
      "2026.12.10",
      "2026.12.11",
      "2026.12.12-beta.1",
      "2026.12.12-beta.3",
      "2026.12.12",
      "2027.1.1",
    ];

    for (let i = 0; i < ascending.length; i += 1) {
      expect(compareOpenClawReleaseVersions(ascending[i], ascending[i])).toBe(0);
      for (let j = i + 1; j < ascending.length; j += 1) {
        expect(compareOpenClawReleaseVersions(ascending[i], ascending[j])).toBe(-1);
        expect(compareOpenClawReleaseVersions(ascending[j], ascending[i])).toBe(1);
      }
    }
  });

  it("normalizes legacy dot-beta tags and ignores build metadata", async () => {
    const { compareOpenClawReleaseVersions } = await loadResolver();

    expect(compareOpenClawReleaseVersions("2026.8.2.beta.1", "2026.8.2-beta.1")).toBe(0);
    expect(compareOpenClawReleaseVersions("2026.8.2.beta.1", "2026.8.2")).toBe(-1);
    expect(compareOpenClawReleaseVersions("2026.8.2+build.42", "2026.8.2")).toBe(0);
    expect(compareOpenClawReleaseVersions("2026.12.11+local", "2026.12.11")).toBe(0);
    expect(compareOpenClawReleaseVersions("not-a-version", "2026.8.2")).toBeNull();
    expect(compareOpenClawReleaseVersions("2026.8.2", "2026.8")).toBeNull();
  });
});

describe("evaluateCliqDurableIngressVersion (issue #369)", () => {
  it.each([
    "2026.8.2",
    "2026.8.10",
    "2026.8.35",
    "2026.9.8",
    "2026.10.2",
    "2026.10.10-beta.2",
    "2026.11.5",
    "2026.12.10",
    "2026.12.11",
    "2026.12.12-beta.3",
    "2026.12.12",
    "2027.1.1",
    "2026.8.3-beta.1",
    "2026.8.2+build.1",
  ])("marks %s as supporting durable ingress (>= 2026.8.2)", async (version) => {
    const { evaluateCliqDurableIngressVersion } = await loadResolver();
    expect(evaluateCliqDurableIngressVersion(version)).toEqual({
      available: true,
      installedVersion: version,
    });
  });

  it.each([
    "2025.12.31",
    "2026.7.31",
    "2026.8.1",
    "2026.8.1-beta.3",
    "2026.8.2-1",
    "2026.8.2-alpha.1",
    "2026.8.2-beta",
    "2026.8.2-beta.1",
    "2026.8.2-beta.3",
    "2026.8.2.beta.1",
    "2026.8.2-rc.1",
  ])("marks %s as predating durable ingress (< 2026.8.2)", async (version) => {
    const { evaluateCliqDurableIngressVersion } = await loadResolver();
    const result = evaluateCliqDurableIngressVersion(version);
    expect(result.available).toBe(false);
    expect(result.installedVersion).toBe(version);
    if (!result.available) {
      expect(result.reason).toContain("predates the durable channel-ingress queue");
    }
  });

  it("fails closed on null or unparseable version strings", async () => {
    const { evaluateCliqDurableIngressVersion } = await loadResolver();

    const missing = evaluateCliqDurableIngressVersion(null);
    expect(missing.available).toBe(false);
    expect(missing.installedVersion).toBeNull();

    // Plain string comparison would wrongly treat "foo" >= "2026.8.2" as true.
    const invalid = evaluateCliqDurableIngressVersion("foo");
    expect(invalid.available).toBe(false);
    expect(invalid.installedVersion).toBe("foo");
    if (!invalid.available) {
      expect(invalid.reason).toContain("could not be parsed");
    }
  });
});

describe("probeCliqDurableIngress (issue #344, #369)", () => {
  it("proves the durable surface on the installed OpenClaw", async () => {
    const { probeCliqDurableIngress, resetCliqDurableIngressProbeForTest } = await loadResolver();
    resetCliqDurableIngressProbeForTest();

    const result = await probeCliqDurableIngress();
    expect(result.available).toBe(true);
    if (result.available) {
      expect(typeof result.installedVersion).toBe("string");
      expect(result.installedVersion.length).toBeGreaterThan(0);
    }
    // Memoized per process.
    await expect(probeCliqDurableIngress()).resolves.toBe(result);
    resetCliqDurableIngressProbeForTest();
  });

  it.each([
    { version: "2026.8.10", available: true },
    { version: "2026.10.2", available: true },
    { version: "2026.12.11", available: true },
    { version: "2026.12.12-beta.3", available: true },
    { version: "2026.8.2-beta.1", available: false },
    { version: "unparseable", available: false },
  ])(
    "evaluates installed package.json version $version via calendar comparison",
    async ({ version, available }) => {
      vi.doMock("node:fs", () => ({
        readFileSync: () => JSON.stringify({ version }),
      }));
      const { probeCliqDurableIngress, resetCliqDurableIngressProbeForTest } =
        await loadResolver();
      resetCliqDurableIngressProbeForTest();

      const result = await probeCliqDurableIngress();
      expect(result.available).toBe(available);
      expect(result.installedVersion).toBe(version);
      resetCliqDurableIngressProbeForTest();
    },
  );
});
