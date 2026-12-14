/**
 * The single place where "OpenClaw SDK surface that differs across supported
 * versions" is resolved.
 *
 * A **static named import** of an SDK symbol is validated by Node at module
 * evaluation time. If a supported OpenClaw version does not export that
 * symbol, the import throws `SyntaxError: The requested module ... does not
 * provide an export named ...` *before any of our code runs* — the whole
 * plugin fails to load, not just the affected feature. Anything that is not
 * exported by every supported version must therefore be reached through a
 * dynamic `import()` and namespace property access, so a missing export
 * degrades to `undefined` instead of killing the plugin.
 *
 * Supported range today: `>=2026.8.2` (the build/typecheck floor).
 */

/** A host-owned assertion remains bound to its originating action. */
export type ChannelReadAssertion = () => void;
type CaptureChannelReadAuthority = () => ChannelReadAssertion | undefined;
/** Older supported SDKs have no read-authority export. They must not be
 * mistaken for a host that has granted a delegated cross-context read. */
export function resolveChannelReadAuthorityCapture(): Promise<CaptureChannelReadAuthority | undefined> {
  return (async () => {
    try {
      // The minimum supported SDK has the subpath but not this export.
      const sdkPath = "openclaw/plugin-sdk/fetch-runtime";
      const sdk: Record<string, unknown> = await import(sdkPath);
      const capture = sdk.captureChannelReadAuthority;
      return typeof capture === "function" ? (capture as CaptureChannelReadAuthority) : undefined;
    } catch {
      return undefined;
    }
  })();
}

/**
 * Structural type for the SDK's pairing-approve helper.
 *
 * Deliberately NOT `typeof approveChannelPairingCode` — that symbol does not
 * exist on every supported version, and a `typeof` reference would require
 * importing it.
 */
export type ChannelPairingApproveFn = (params: {
  channel: string;
  code: string;
  accountId?: string;
  env?: NodeJS.ProcessEnv;
}) => Promise<{ id: string; meta?: Record<string, string> } | null>;

/** Module-level memo — this resolves on the inbound webhook path. */
let approveResolution: Promise<ChannelPairingApproveFn | null> | undefined;

async function loadChannelPairingApprove(): Promise<ChannelPairingApproveFn | null> {
  try {
    const ns: Record<string, unknown> = await import(
      "openclaw/plugin-sdk/conversation-runtime"
    );
    const candidate = ns["approveChannelPairingCode"];
    if (typeof candidate !== "function") {
      return null;
    }
    return candidate as ChannelPairingApproveFn;
  } catch {
    return null;
  }
}

/**
 * Resolve the SDK's pairing-approve helper when the running OpenClaw version
 * still exports it, else `null` (`>= 2026.8.2`, where
 * `openclaw/plugin-sdk/conversation-runtime` narrowed its re-export of the
 * pairing store to `readChannelAllowFromStore` + `upsertChannelPairingRequest`).
 *
 * Never throws: a failed import, a missing property, or a non-function
 * property all resolve to `null`. The result is memoized.
 */
export function resolveChannelPairingApprove(): Promise<ChannelPairingApproveFn | null> {
  approveResolution ??= loadChannelPairingApprove();
  return approveResolution;
}

/**
 * Structural type for the SDK's "channel is ready" status-patch builder.
 *
 * Deliberately NOT `typeof channelReadyPatch`: the symbol only exists on
 * newer OpenClaw versions, and a `typeof` reference would require importing
 * it, which is exactly the load-time hazard this module exists to avoid.
 */
export type ChannelReadyPatchFn = (
  extras?: Record<string, unknown>,
) => Record<string, unknown>;

/** Module-level memo — resolved once per process on the startup path. */
let readyPatchResolution: Promise<ChannelReadyPatchFn | null> | undefined;

async function loadChannelReadyPatch(): Promise<ChannelReadyPatchFn | null> {
  try {
    const ns: Record<string, unknown> = await import(
      "openclaw/plugin-sdk/gateway-runtime"
    );
    const candidate = ns["channelReadyPatch"];
    if (typeof candidate !== "function") {
      return null;
    }
    return candidate as ChannelReadyPatchFn;
  } catch {
    return null;
  }
}

/**
 * Resolve the SDK's `channelReadyPatch` helper when the running OpenClaw
 * version exports it (`>= 2026.8.2`), else `null` (older runtimes that
 * have no `lifecycle` field).
 *
 * Newer gateways set `lifecycle: "starting"` before handing off to
 * `gateway.startAccount` and expect the channel to advance it; this helper is
 * how a channel says "ready". Never throws — a failed import, a missing
 * property, or a non-function property all resolve to `null`, and the caller
 * falls back to a plain running/connected patch that every supported version
 * understands. The result is memoized.
 */
export function resolveChannelReadyPatch(): Promise<ChannelReadyPatchFn | null> {
  readyPatchResolution ??= loadChannelReadyPatch();
  return readyPatchResolution;
}

/**
 * Durable channel-ingress surface probe (issue #344).
 *
 * `after_receive_record` only delivers its guarantee — ack after the Core
 * durable queue records the event — when the running OpenClaw install
 * exposes `openChannelIngressQueue` on the plugin runtime state. The doctor
 * runs in the CLI process, not the gateway, so it cannot observe the live
 * runtime state; the installed package version is the available signal
 * (same mechanism `checkInstalledOpenClawCompatibility` uses for setup).
 * The durable queue ships on every supported OpenClaw version
 * (`>= 2026.8.2`, the build/typecheck floor), so a supported install proves
 * the surface while an unsupported or unreadable install cannot.
 */
export type CliqDurableIngressProbeResult =
  | { available: true; installedVersion: string }
  | { available: false; installedVersion: string | null; reason: string };

export const CLIQ_DURABLE_INGRESS_MIN_VERSION = "2026.8.2";

export type ParsedOpenClawReleaseVersion = {
  year: number;
  month: number;
  patch: number;
  prerelease: readonly (number | string)[];
};

const OPENCLAW_CALVER_RE =
  /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const OPENCLAW_LEGACY_DOT_BETA_RE =
  /^[vV]?(\d+)\.(\d+)\.(\d+)\.(beta(?:\.[0-9A-Za-z-]+)*)$/;
const PRERELEASE_IDENT_RE = /^[0-9A-Za-z-]+$/;
const BUILD_IDENT_RE = /^[0-9A-Za-z-]+$/;
const DIGITS_ONLY_RE = /^\d+$/;

function compareNumber(a: number, b: number): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Parse an OpenClaw calendar release version (`YYYY.M.D`, optional `-prerelease`
 * or legacy `.beta[.N]` suffix, optional `+build` metadata).
 *
 * Returns `null` when the string does not match the release format.
 */
export function parseOpenClawReleaseVersion(
  raw: string,
): ParsedOpenClawReleaseVersion | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let withoutBuild = trimmed;
  const plusIndex = trimmed.indexOf("+");
  if (plusIndex !== -1) {
    const buildMetadata = trimmed.slice(plusIndex + 1);
    if (
      !buildMetadata ||
      !buildMetadata.split(".").every((part) => BUILD_IDENT_RE.test(part))
    ) {
      return null;
    }
    withoutBuild = trimmed.slice(0, plusIndex);
  }

  const match =
    OPENCLAW_CALVER_RE.exec(withoutBuild) ??
    OPENCLAW_LEGACY_DOT_BETA_RE.exec(withoutBuild);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(year) ||
    !Number.isSafeInteger(month) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  const prereleaseRaw = match[4];
  const prerelease: Array<number | string> = [];
  if (prereleaseRaw !== undefined) {
    for (const part of prereleaseRaw.split(".")) {
      if (!PRERELEASE_IDENT_RE.test(part)) return null;
      if (DIGITS_ONLY_RE.test(part)) {
        const numeric = Number(part);
        if (!Number.isSafeInteger(numeric)) return null;
        prerelease.push(numeric);
      } else {
        prerelease.push(part);
      }
    }
  }

  return { year, month, patch, prerelease };
}

/**
 * Deterministically compare two OpenClaw calendar release versions.
 *
 * Compares numeric `(year, month, patch)` first, then applies SemVer 2.0.0
 * pre-release precedence (a pre-release sorts strictly before the matching
 * stable release; numeric pre-release identifiers compare numerically;
 * build metadata after `+` does not affect precedence).
 *
 * Returns `-1`, `0`, or `1`, or `null` when either version cannot be parsed.
 */
export function compareOpenClawReleaseVersions(
  left: string,
  right: string,
): -1 | 0 | 1 | null {
  const parsedLeft = parseOpenClawReleaseVersion(left);
  const parsedRight = parseOpenClawReleaseVersion(right);
  if (!parsedLeft || !parsedRight) return null;

  const yearCmp = compareNumber(parsedLeft.year, parsedRight.year);
  if (yearCmp !== 0) return yearCmp;
  const monthCmp = compareNumber(parsedLeft.month, parsedRight.month);
  if (monthCmp !== 0) return monthCmp;
  const patchCmp = compareNumber(parsedLeft.patch, parsedRight.patch);
  if (patchCmp !== 0) return patchCmp;

  const leftPre = parsedLeft.prerelease;
  const rightPre = parsedRight.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  // A stable release always sorts after a pre-release of the same calendar triple.
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;

  const sharedLength = Math.min(leftPre.length, rightPre.length);
  for (let i = 0; i < sharedLength; i += 1) {
    const a = leftPre[i];
    const b = rightPre[i];
    if (a === b) continue;
    if (typeof a === "number" && typeof b === "number") {
      return compareNumber(a, b);
    }
    // SemVer 2.0.0 §11.4.4: numeric identifiers always have lower precedence
    // than non-numeric identifiers.
    if (typeof a === "number") return -1;
    if (typeof b === "number") return 1;
    return a < b ? -1 : 1;
  }

  return compareNumber(leftPre.length, rightPre.length);
}

/**
 * Evaluate whether a detected OpenClaw version proves the durable
 * channel-ingress surface (`>= 2026.8.2`). Fails closed on missing or
 * unparseable version strings and treats pre-releases of `2026.8.2` as older
 * than the stable floor.
 */
export function evaluateCliqDurableIngressVersion(
  installedVersion: string | null,
): CliqDurableIngressProbeResult {
  if (installedVersion === null) {
    return {
      available: false,
      installedVersion: null,
      reason:
        "the installed OpenClaw version could not be determined, so the durable ingress surface cannot be proven",
    };
  }
  const comparison = compareOpenClawReleaseVersions(
    installedVersion,
    CLIQ_DURABLE_INGRESS_MIN_VERSION,
  );
  if (comparison === null) {
    return {
      available: false,
      installedVersion,
      reason: `installed OpenClaw version "${installedVersion}" could not be parsed as a calendar release (>= ${CLIQ_DURABLE_INGRESS_MIN_VERSION}), so the durable ingress surface cannot be proven`,
    };
  }
  if (comparison >= 0) {
    return { available: true, installedVersion };
  }
  return {
    available: false,
    installedVersion,
    reason: `installed OpenClaw ${installedVersion} predates the durable channel-ingress queue (>= ${CLIQ_DURABLE_INGRESS_MIN_VERSION}); after_receive_record degrades to the pre-queue path`,
  };
}

let durableIngressResolution:
  | Promise<CliqDurableIngressProbeResult>
  | undefined;

async function loadDurableIngressProbe(): Promise<CliqDurableIngressProbeResult> {
  let installedVersion: string | null = null;
  try {
    // Same mechanism `checkInstalledOpenClawCompatibility` uses for setup:
    // resolve a known SDK subpath through the package's `exports` map, then
    // walk up to the installed package.json. A direct
    // `require.resolve("openclaw/package.json")` fails because the package's
    // `exports` map does not expose `./package.json`.
    const { createRequire } = await import("node:module");
    const { dirname, resolve } = await import("node:path");
    const require = createRequire(import.meta.url);
    const setupPath: string = require.resolve("openclaw/plugin-sdk/setup");
    const packagePath = resolve(dirname(setupPath), "..", "..", "package.json");
    const { readFileSync } = await import("node:fs");
    const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      installedVersion = parsed.version.trim();
    }
  } catch {
    installedVersion = null;
  }
  return evaluateCliqDurableIngressVersion(installedVersion);
}

/**
 * Probe whether the installed OpenClaw ships the durable channel-ingress
 * queue. Never throws — an unreadable install resolves to unavailable with
 * the reason named. The result is memoized per process.
 */
export function probeCliqDurableIngress(): Promise<CliqDurableIngressProbeResult> {
  durableIngressResolution ??= loadDurableIngressProbe();
  return durableIngressResolution;
}

/** Reset the memoized durable-ingress probe (tests only). */
export function resetCliqDurableIngressProbeForTest(): void {
  durableIngressResolution = undefined;
}

export type InboundProcessedOutcome = {
  outcome: string;
  reason?: string;
};

export type InboundProcessedOutcomeReaderFn = (
  result: unknown,
) => InboundProcessedOutcome | null | undefined;

let inboundProcessedOutcomeResolution:
  | Promise<InboundProcessedOutcomeReaderFn | null>
  | undefined;

function asProcessedOutcome(value: unknown): InboundProcessedOutcome | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.outcome !== "string") return null;
  return {
    outcome: record.outcome,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
  };
}

async function loadInboundProcessedOutcomeReader(): Promise<InboundProcessedOutcomeReaderFn | null> {
  try {
    const ns: Record<string, unknown> = await import(
      "openclaw/plugin-sdk/channel-inbound"
    );
    for (const name of [
      "readInboundProcessedOutcome",
      "readChannelTurnProcessedOutcome",
      "resolveInboundProcessedOutcome",
    ]) {
      const candidate = ns[name];
      if (typeof candidate === "function") {
        return candidate as InboundProcessedOutcomeReaderFn;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveInboundProcessedOutcomeReader(): Promise<InboundProcessedOutcomeReaderFn | null> {
  inboundProcessedOutcomeResolution ??= loadInboundProcessedOutcomeReader();
  return inboundProcessedOutcomeResolution;
}

export async function readInboundProcessedOutcome(
  result: unknown,
): Promise<InboundProcessedOutcome | null> {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    const direct = asProcessedOutcome(record.processedOutcome);
    if (direct) return direct;
    const dispatchResult = record.dispatchResult;
    if (
      dispatchResult &&
      typeof dispatchResult === "object" &&
      !Array.isArray(dispatchResult)
    ) {
      const nested = asProcessedOutcome(
        (dispatchResult as Record<string, unknown>).processedOutcome,
      );
      if (nested) return nested;
    }
  }
  const reader = await resolveInboundProcessedOutcomeReader();
  if (!reader) return null;
  try {
    return asProcessedOutcome(reader(result));
  } catch {
    return null;
  }
}

/**
 * Structural type for the SDK's detached-webhook-work helper.
 *
 * Deliberately NOT `typeof runDetachedWebhookWork`: the symbol only exists on
 * `>= 2026.8.2`, and a `typeof` reference would require importing it.
 */
export type RunDetachedWebhookWorkFn = <T>(work: () => Promise<T>) => Promise<T>;

/** Module-level memo — resolved once per process on the inbound webhook path. */
let runDetachedResolution: Promise<RunDetachedWebhookWorkFn | null> | undefined;

async function loadRunDetachedWebhookWork(): Promise<RunDetachedWebhookWorkFn | null> {
  try {
    const ns: Record<string, unknown> = await import(
      "openclaw/plugin-sdk/webhook-request-guards"
    );
    const candidate = ns["runDetachedWebhookWork"];
    if (typeof candidate !== "function") {
      return null;
    }
    return candidate as RunDetachedWebhookWorkFn;
  } catch {
    return null;
  }
}

/**
 * Resolve the SDK's `runDetachedWebhookWork` helper when the running OpenClaw
 * version exports it (`>= 2026.8.2`), else `null` as a defensive
 * fallback for unsupported older runtimes.
 *
 * An ack-first webhook handler responds before its processing finishes, so the
 * continued work outlives the HTTP request admission it inherited. Once that
 * admission is released, queue enqueues from the inherited chain are refused
 * as if the gateway were draining — which is why `ackPolicy: "immediate"`
 * failed every turn with `GatewayDrainingError` on beta.3. This helper
 * reserves an independent root that keeps the detached processing accepted,
 * and must be called synchronously from the request handler while the request
 * is still admitted.
 *
 * Never throws: a failed import, a missing property, or a non-function
 * property all resolve to `null`, and the caller keeps a defensive plain
 * fire-and-forget fallback. The result is memoized.
 */
export function resolveRunDetachedWebhookWork(): Promise<RunDetachedWebhookWorkFn | null> {
  runDetachedResolution ??= loadRunDetachedWebhookWork();
  return runDetachedResolution;
}
