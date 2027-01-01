import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { CLIQ_CAPABILITIES, probeCliqCapability, type CliqCapability, type CliqCapabilityProbeResult } from "./capabilities.js";
import {
  isCliqOAuthRateLimitError,
  isZohoOAuthRateLimitResponse,
  normalizeCliqRouteTarget,
  readEffectiveCliqSection,
  resolveCliqConfig,
  type CliqChannelConfig,
  type CliqClient,
  type CliqDirectoryEntry,
  type ResolvedCliqAccount,
} from "./client.js";
import {
  inspectCliqBot,
  toCliqDoctorBotInspection,
  type CliqBotReader,
} from "./bot-inspect.js";
import { collectCliqPreviewWarnings } from "./doctor.js";
import { CliqSendError, isCliqDeleteRefusal } from "./send-retry.js";
import {
  admitsMultipleDmSenders,
  readEffectiveDmScope,
  SHARED_DM_SCOPE_WARNING,
} from "./dm-scope.js";
import { inspectCliqSecretFields } from "./secret-resolve.js";
import { probeCliqStatus } from "./status.js";
import { resolveCliqClient } from "./runtime-api.js";
import { runCliqWebhookPreflight, type CliqPreflightReport } from "./webhook-preflight.js";
import {
  createCliqHandlerScriptReader,
  proposeCliqHandlerUrlAdoption,
  type CliqHandlerScriptRecord,
} from "./handler-consistency.js";
import {
  persistCliqHandlerUrlAdoption,
  type PersistCliqInboundVerificationResult,
} from "./inbound-verification-store.js";
import {
  getCliqIngressDispatchContext,
  getCliqIngressMonitorRegistry,
} from "./ingress-runtime.js";
import {
  formatCliqInboundIdObservation,
  readCliqInboundIdObservation,
} from "./inbound-id-store.js";

export const CLIQ_DOCTOR_SCHEMA_VERSION = 2 as const;
export const CLIQ_DOCTOR_EXIT = {
  healthy: 0,
  degraded: 1,
  failed: 2,
  invalid: 3,
} as const;

export type CliqDoctorStageStatus = "pass" | "warn" | "fail" | "skipped";
export type CliqDoctorOutcome = "healthy" | "degraded" | "failed" | "invalid";
export type CliqDoctorMode = "read_only" | "outbound_test" | "adopt_handler_url";
export type CliqDoctorTargetKind = "dm" | "group";

export type CliqDoctorStageId =
  | "config"
  | "runtime"
  | "oauth"
  | "capabilities"
  | "bot_handlers"
  | "public_webhook"
  | "discovery"
  | "outbound_test";

export interface CliqDoctorStage {
  id: CliqDoctorStageId;
  label: string;
  status: CliqDoctorStageStatus;
  evidence: string[];
  remediation: string[];
  boundary?: string;
}

export interface CliqDoctorReport {
  schemaVersion: typeof CLIQ_DOCTOR_SCHEMA_VERSION;
  command: "cliq doctor";
  mode: CliqDoctorMode;
  accountId: string;
  startedAt: string;
  completedAt: string;
  outcome: CliqDoctorOutcome;
  exitCode: number;
  readOnly: boolean;
  invocationError?: string;
  stages: CliqDoctorStage[];
}

export interface CliqDoctorOptions {
  accountId?: string;
  outboundTest?: boolean;
  deleteTest?: boolean;
  target?: string;
  targetKind?: CliqDoctorTargetKind;
  confirmed?: boolean;
  json?: boolean;
  adoptHandlerUrl?: boolean;
  invocationError?: string;
}

export interface CliqDoctorBotInspectionResult {
  status: Exclude<CliqDoctorStageStatus, "skipped">;
  evidence: string[];
  remediation?: string[];
}

export interface CliqDoctorClient {
  getAccessToken(scope?: string): Promise<string>;
  prefetchAccessToken?(scopes: readonly string[]): Promise<string>;
  getRefreshedAccessToken(): Promise<string>;
  /** Scopes Zoho reported when minting the token (diagnostic, not a probe). */
  getGrantedScopes?(
    grant: "client_credentials" | "refresh_token",
    scope?: string,
  ): string[] | undefined;
  getApiBase(): string;
  listUsers(maxItems?: number): Promise<CliqDirectoryEntry[]>;
  listChannels(maxItems?: number): Promise<CliqDirectoryEntry[]>;
  readBotHandlerScript?(handlerType: string, botId?: string): Promise<{
    script?: string;
    error?: string;
    errorCode?: string;
    errorStatus?: number;
  }>;
  listBots?(maxItems?: number): ReturnType<CliqBotReader["listBots"]>;
  getBot?(botId: string): ReturnType<CliqBotReader["getBot"]>;
  listBotSubscribers?(botIdOrUniqueName: string, maxItems?: number): ReturnType<CliqBotReader["listSubscribers"]>;
  sendMessage(options: { to: string; text: string; isDm?: boolean }): Promise<{ messageId?: string; chatId?: string }>;
  deleteMessage?(options: { chatId: string; messageId: string }): Promise<boolean>;
}

export interface CliqDoctorDeps {
  getClient: (account: ResolvedCliqAccount) => CliqDoctorClient;
  probeStatus: (account: ResolvedCliqAccount) => Promise<{ ok: boolean; reason: string }>;
  probeCapability: (
    capability: CliqCapability,
    apiBase: string,
    token: string,
  ) => Promise<CliqCapabilityProbeResult>;
  runPreflight: (options: {
    url: string;
    secret: string | undefined;
    readHandlers?: () => Promise<readonly CliqHandlerScriptRecord[]>;
  }) => Promise<CliqPreflightReport>;
  inspectBot?: (options: {
    account: ResolvedCliqAccount;
    publicWebhookUrl: string | undefined;
  }) => Promise<CliqDoctorBotInspectionResult>;
  persistHandlerUrlAdoption?: (params: {
    url: string;
    configuredUrl: string | undefined;
    accountId?: string;
    now?: Date;
  }) => Promise<PersistCliqInboundVerificationResult>;
  /**
   * Probe for the Core durable ingress surface (`runtime.state.openChannelIngressQueue`).
   * - `true` / `false` — the surface was inspected in this process.
   * - `undefined` — unknown (offline `openclaw cliq doctor` run outside the
   *   gateway process), so the runtime stage reports nothing for this check.
   * See issue #344: `after_receive_record` without a durable surface falls
   * back to the pre-queue blocking behaviour.
   */
  hasDurableSurface?: () => boolean | undefined;
  sleep?: (ms: number) => Promise<void>;
  randomUUID: () => string;
  now: () => Date;
}

const DOCTOR_OAUTH_STAGGER_MS = 250;

const DOCTOR_CLIENT_CREDENTIALS_SCOPES: readonly string[] = [
  ...new Set([
    "ZohoCliq.Webhooks.CREATE",
    ...CLIQ_CAPABILITIES
      .filter((capability) => capability.grantType === "client_credentials" && capability.probePath)
      .map((capability) => capability.scope),
  ]),
];

const OAUTH_RATE_LIMIT_REMEDIATION =
  "Zoho rate-limited OAuth token requests. Wait before rerunning `openclaw cliq doctor` instead of retrying immediately; already-cached gateway tokens remain unaffected.";

interface DoctorOAuthState {
  rateLimited?: unknown;
  prefetched: boolean;
  fallbackStagger: boolean;
  attemptedScopes: Set<string>;
  sleep: (ms: number) => Promise<void>;
}

function isOAuthRateLimitError(err: unknown): boolean {
  if (isCliqOAuthRateLimitError(err)) return true;
  const message = err instanceof Error ? err.message : String(err);
  if (/\brate_limited\b/i.test(message)) return true;
  const statusMatch = message.match(/\((\d{3})\)/);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  return isZohoOAuthRateLimitResponse(status, message);
}

function isInvalidScopeError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /\binvalid_scope\b/i.test(message);
}

function formatOAuthRateLimitMessage(err: unknown): string {
  if (isCliqOAuthRateLimitError(err)) {
    const retryHint =
      err.retryAfterMs !== undefined && err.retryAfterMs > 0
        ? ` (retry after ${Math.ceil(err.retryAfterMs / 1000)}s)`
        : "";
    return `Zoho rate-limited OAuth token requests (HTTP ${err.status}, rate_limited)${retryHint}; stopped requesting further scopes so the limit is not prolonged`;
  }
  const raw = err instanceof Error ? err.message : String(err);
  const status = raw.match(/\((\d{3})\)/)?.[1];
  const prefix = status ? `HTTP ${status}, ` : "";
  return `Zoho rate-limited OAuth token requests (${prefix}rate_limited); stopped requesting further scopes so the limit is not prolonged`;
}

async function staggerDoctorOAuthCall(
  oauthState: DoctorOAuthState,
  scopeKey: string,
): Promise<void> {
  if (oauthState.attemptedScopes.has(scopeKey)) return;
  const needsDelay =
    oauthState.fallbackStagger ||
    (oauthState.prefetched && scopeKey === "__refresh_token__");
  if (needsDelay && DOCTOR_OAUTH_STAGGER_MS > 0) {
    await oauthState.sleep(DOCTOR_OAUTH_STAGGER_MS);
  }
  oauthState.attemptedScopes.add(scopeKey);
}

const STAGE_LABELS: Record<CliqDoctorStageId, string> = {
  config: "Config schema and secret resolution",
  runtime: "Runtime lifecycle, status, and route registration",
  oauth: "OAuth grants",
  capabilities: "Required API capability probes",
  bot_handlers: "Bot state, visibility, and handlers",
  public_webhook: "Public webhook preflight",
  discovery: "Directory, user, and channel discovery",
  outbound_test: "Consented outbound test",
};

const STAGE_ORDER = Object.keys(STAGE_LABELS) as CliqDoctorStageId[];

const defaultDeps: CliqDoctorDeps = {
  getClient: (account) => resolveCliqClient(account) as CliqClient,
  probeStatus: async (account) => probeCliqStatus(account),
  probeCapability: (capability, apiBase, token) =>
    probeCliqCapability(capability, apiBase, token),
  runPreflight: ({ url, secret, readHandlers }) =>
    runCliqWebhookPreflight({ url, secret, readHandlers }),
  persistHandlerUrlAdoption: persistCliqHandlerUrlAdoption,
  hasDurableSurface: probeCliqDurableSurface,
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  randomUUID,
  now: () => new Date(),
};

/**
 * Default durable-surface probe (issue #344). Only answers when the ingress
 * runtime was configured in this process (i.e. the doctor runs inside a
 * live gateway): an offline CLI run never calls `configureCliqIngress`, so
 * the surface state is *unknown* rather than absent and the runtime stage
 * reports nothing for it.
 */
function probeCliqDurableSurface(): boolean | undefined {
  try {
    if (getCliqIngressDispatchContext() === null) return undefined;
    return getCliqIngressMonitorRegistry().hasDurableSurface();
  } catch {
    return undefined;
  }
}

function stage(
  id: CliqDoctorStageId,
  status: CliqDoctorStageStatus,
  evidence: string[],
  remediation: string[] = [],
  boundary?: string,
): CliqDoctorStage {
  return {
    id,
    label: STAGE_LABELS[id],
    status,
    evidence,
    remediation,
    ...(boundary ? { boundary } : {}),
  };
}

function skipped(id: CliqDoctorStageId, reason: string): CliqDoctorStage {
  return stage(id, "skipped", [reason]);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readPublicWebhookUrl(cfg: OpenClawConfig, accountId?: string): string | undefined {
  const effective = readEffectiveCliqSection(cfg, accountId ?? null).section as
    | (Record<string, unknown> & { publicWebhookUrl?: unknown })
    | undefined;
  return readString(effective?.publicWebhookUrl);
}

function isMultiUserDmConfig(cfg: OpenClawConfig, accountId?: string): boolean {
  const section = readEffectiveCliqSection(cfg, accountId ?? null).section;
  return admitsMultipleDmSenders(section as unknown as Record<string, unknown> | null);
}

function readDmScope(cfg: OpenClawConfig): string {
  return readEffectiveDmScope(cfg);
}

function isDmScopeUnset(cfg: OpenClawConfig): boolean {
  const raw = (cfg as unknown as { session?: { dmScope?: unknown } }).session?.dmScope;
  return readString(raw) === undefined;
}

function collectOperationalWarnings(cfg: OpenClawConfig, accountId?: string): string[] {
  const warnings: string[] = [];
  if (isMultiUserDmConfig(cfg, accountId) && readDmScope(cfg) === "main") {
    warnings.push(SHARED_DM_SCOPE_WARNING);
  }
  // ackPolicy findings are NOT warnings any more (issue #344): they are
  // failures (or an explicit allowBlockingAck warning) computed in
  // buildConfigStage so a blocking ack can never reach a healthy report.
  return warnings;
}

function sensitiveValues(account: ResolvedCliqAccount | null): string[] {
  if (!account) return [];
  return [account.clientSecret, account.webhookSecret, account.refreshToken]
    .filter((value): value is string => Boolean(value && value.length >= 4));
}

export function redactCliqDoctorText(text: string, values: readonly string[] = []): string {
  let redacted = text;
  for (const value of values) redacted = redacted.split(value).join("<redacted>");
  redacted = redacted
    .replace(/(access_token|refresh_token|client_secret|authorization_code|auth_code)(\s*[=:]\s*)["']?[^\s,"'}]+/gi, "$1$2<redacted>")
    .replace(/(webhook[_-]?secret|webhookSecret|handler secret|secret)(\s*(?:[=:]|\bis\b)\s*)["']?[^\s,"'}]+/gi, "$1$2<redacted>")
    .replace(/(Zoho-oauthtoken|Bearer)\s+[^\s,"'}]+/gi, "$1 <redacted>")
    .replace(/(x-cliq-webhook-secret\s*[=:]\s*)[^\s,"'}]+/gi, "$1<redacted>");
  return redacted;
}

function safeError(err: unknown, values: readonly string[]): string {
  const message = redactCliqDoctorText(err instanceof Error ? err.message : String(err), values);
  const status = message.match(/\((\d{3})\)/)?.[1];
  const code = message.match(/\b(invalid_client|invalid_code|invalid_grant|invalid_scope|oauthtoken_scope_invalid|rate_limited|GatewayDrainingError|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b/i)?.[1];
  if (status && code) return `request failed with HTTP ${status} (${code})`;
  if (status) return `request failed with HTTP ${status}`;
  if (code) return `request failed (${code})`;
  if (/timeout|timed out|aborted/i.test(message)) return "request timed out";
  if (/network|fetch failed|socket|connect/i.test(message)) return "network request failed";
  return "request failed; sensitive response details were omitted";
}

function validateOptions(options: CliqDoctorOptions): string | null {
  if (options.invocationError) return options.invocationError;
  const destructive = Boolean(options.outboundTest);
  if (options.deleteTest && !destructive) return "--delete-test requires --outbound-test";
  if (destructive && !options.target) return "--target is required for an outbound test";
  if (destructive && !options.targetKind) return "--kind dm|group is required for an outbound test";
  if (destructive && !options.confirmed) return "--confirm is required before sending a diagnostic message";
  if (!destructive && (options.target || options.targetKind || options.confirmed)) {
    return "--target, --kind, and --confirm require --outbound-test";
  }
  return null;
}

function modeOf(options: CliqDoctorOptions): CliqDoctorMode {
  if (options.outboundTest) return "outbound_test";
  if (options.adoptHandlerUrl) return "adopt_handler_url";
  return "read_only";
}

function outcomeOf(stages: readonly CliqDoctorStage[]): Exclude<CliqDoctorOutcome, "invalid"> {
  if (stages.some((item) => item.status === "fail")) return "failed";
  if (
    stages.some((item) => item.status === "warn") ||
    stages.some((item) => item.id === "bot_handlers" && item.status === "skipped")
  ) {
    return "degraded";
  }
  return "healthy";
}

function exitCodeOf(outcome: CliqDoctorOutcome): number {
  return CLIQ_DOCTOR_EXIT[outcome];
}

function invalidReport(
  options: CliqDoctorOptions,
  reason: string,
  now: Date,
): CliqDoctorReport {
  return {
    schemaVersion: CLIQ_DOCTOR_SCHEMA_VERSION,
    command: "cliq doctor",
    mode: modeOf(options),
    accountId: options.accountId ?? "default",
    startedAt: now.toISOString(),
    completedAt: now.toISOString(),
    outcome: "invalid",
    exitCode: CLIQ_DOCTOR_EXIT.invalid,
    readOnly: true,
    invocationError: reason,
    stages: STAGE_ORDER.map((id) => skipped(id, "not run: invalid invocation")),
  };
}

function scopedStaticWarnings(cfg: OpenClawConfig, accountId?: string): string[] {
  if (!accountId || accountId === "default") {
    return collectCliqPreviewWarnings({ cfg, doctorFixCommand: "openclaw doctor --fix" });
  }
  const effective = readEffectiveCliqSection(cfg, accountId).section;
  if (!effective) return [];
  const scopedCfg = {
    ...(cfg as unknown as Record<string, unknown>),
    channels: { cliq: effective },
  } as unknown as OpenClawConfig;
  return collectCliqPreviewWarnings({
    cfg: scopedCfg,
    doctorFixCommand: "openclaw doctor --fix",
  });
}

/** Read the explicit `channels.cliq.allowBlockingAck` override (issue #344). */
function readAllowBlockingAck(
  cfg: OpenClawConfig,
  accountId?: string,
): boolean {
  const effective = readEffectiveCliqSection(cfg, accountId ?? null).section;
  return effective?.allowBlockingAck === true;
}

/**
 * Optimal-config failures (issue #344). Everything here is a hard FAIL:
 * a blocking or deprecated ack policy, or an absent webhook secret (inbound
 * delivery is disabled and `/cliq/webhook` answers 503 without it). The
 * `allowBlockingAck: true` override rescues `after_dispatch` only — the
 * deprecated `immediate` alias is never valid in production.
 */
function collectOptimalConfigFailures(params: {
  cfg: OpenClawConfig;
  accountId?: string;
  section: CliqChannelConfig;
  secretFindings: ReturnType<typeof inspectCliqSecretFields>;
}): { evidence: string[]; remediation: string[] } {
  const evidence: string[] = [];
  const remediation: string[] = [];
  const allowBlockingAck = readAllowBlockingAck(params.cfg, params.accountId);
  const ackPolicy = params.section.ackPolicy;
  if (ackPolicy === "immediate") {
    evidence.push(
      "ackPolicy is immediate (deprecated alias): it now resolves to after_receive_record, but a config that still names it is never a production-optimal config and no override rescues it",
    );
    remediation.push(
      "Set channels.cliq.ackPolicy to after_receive_record (or remove the key — the default is after_receive_record); run `openclaw doctor --fix` to migrate it.",
    );
  } else if (ackPolicy === "after_dispatch" && !allowBlockingAck) {
    evidence.push(
      "ackPolicy is after_dispatch (blocking compatibility mode) without channels.cliq.allowBlockingAck=true: the HTTP 200 waits for the full dispatch, so a turn longer than Zoho's ~40 s Deluge invokeUrl timeout is aborted and redelivered while the original turn still runs",
    );
    remediation.push(
      "Set channels.cliq.ackPolicy=after_receive_record (durable record before the ack); run `openclaw doctor --fix` to migrate. Only keep after_dispatch when blocking acks are deliberate, and then set channels.cliq.allowBlockingAck=true to downgrade this failure to a warning.",
    );
  }
  const webhookFinding = params.secretFindings.find(
    (finding) => finding.field === "webhookSecret",
  );
  if (webhookFinding?.status === "absent") {
    evidence.push(
      "webhookSecret is not configured: inbound delivery is disabled — /cliq/webhook answers 503 without dispatching an agent turn",
    );
    remediation.push(
      "Set channels.cliq.webhookSecret (openclaw configure, or a SecretRef resolved by the gateway) so the plugin can verify inbound Cliq delivery.",
    );
  }
  return { evidence, remediation };
}

function buildConfigStage(
  cfg: OpenClawConfig,
  accountId: string | undefined,
): { result: CliqDoctorStage; account: ResolvedCliqAccount | null } {
  const effective = readEffectiveCliqSection(cfg, accountId ?? null).section;
  if (!effective) {
    return {
      result: stage(
        "config",
        "fail",
        ["channels.cliq is absent"],
        ["Run `openclaw setup` and configure the Zoho Cliq channel."],
        "config",
      ),
      account: null,
    };
  }
  const secretFindings = inspectCliqSecretFields({
    cfg,
    section: effective as unknown as Record<string, unknown>,
  });
  let account: ResolvedCliqAccount;
  try {
    account = resolveCliqConfig(cfg, accountId ?? null);
  } catch (err) {
    const diagnosed = secretFindings.filter(
      (finding) =>
        finding.status === "unresolved" ||
        finding.status === "provider_unavailable",
    );
    return {
      result: stage(
        "config",
        "fail",
        diagnosed.length > 0
          ? diagnosed.map(
              (finding) =>
                `${finding.field} ${
                  finding.status === "unresolved"
                    ? "is configured but UNRESOLVED"
                    : "references an unavailable secret provider"
                }: ${finding.detail}`,
            )
          : [safeError(err, [])],
        [
          "Resolve clientId, clientSecret, and botId, including any referenced secret provider, then rerun the doctor.",
        ],
        "secret_resolution",
      ),
      account: null,
    };
  }
  const staticWarnings = scopedStaticWarnings(cfg, accountId)
    .map((warning) => warning.replace(/^- channels\.cliq:\s*/, ""))
    // The runner reports this finding itself from the resolved account
    // (resolved replyContextRecovery + the exact remediation), so the static
    // preview copy is dropped to keep one line per finding.
    .filter((warning) => !/replyContextRecovery is not enabled/.test(warning));
  const operationalWarnings = collectOperationalWarnings(cfg, accountId);
  const warnings = [...staticWarnings, ...operationalWarnings];
  const optimal = collectOptimalConfigFailures({
    cfg,
    accountId,
    section: effective,
    secretFindings,
  });
  // The explicit override downgrades the blocking-ack failure to a warning
  // (the override is never removed by `openclaw doctor --fix`).
  const blockingAckOverrideWarning =
    effective.ackPolicy === "after_dispatch" && effective.allowBlockingAck === true
      ? [
          "ackPolicy is after_dispatch (blocking compatibility mode) with channels.cliq.allowBlockingAck=true: the operator accepted the blocking ack; a turn longer than Zoho's ~40 s Deluge timeout is still aborted and redelivered",
        ]
      : [];
  // replyContextRecovery needs a user-context refreshToken; without it the
  // reply/quote context never reaches the agent.
  const replyRecoveryWarning =
    account.replyContextRecovery?.enabled === true
      ? []
      : [
          "channels.cliq.replyContextRecovery is not enabled: reply/quote and forwarded-message context is lost; enabling it needs a user-context refreshToken (ZohoCliq.Messages.READ)",
        ];
  // Per-field secret state. A configured-but-broken reference used to look
  // exactly like an unset optional field; the reference coordinates and the
  // failure reason are reported, never a value.
  const secretEvidence = secretFindings.map((finding) => {
    switch (finding.status) {
      case "resolved":
        return `${finding.field} resolved without exposing its value${finding.ref ? ` (${finding.ref})` : ""}`;
      case "unresolved":
        return `${finding.field} is configured but UNRESOLVED: ${finding.detail}`;
      case "provider_unavailable":
        return `${finding.field} references an unavailable secret provider: ${finding.detail}`;
      case "plaintext":
        return `${finding.field} is stored as plaintext in config`;
      default:
        return `${finding.field} is not configured`;
    }
  });
  const secretProblems = secretFindings.filter(
    (finding) =>
      finding.status === "unresolved" || finding.status === "provider_unavailable",
  );
  const allWarnings = [...warnings, ...blockingAckOverrideWarning, ...replyRecoveryWarning];
  const evidence = [
    "the channel section resolved through the plugin's own config resolver (manifest schema validation happens at gateway load)",
    ...secretEvidence,
    `session.dmScope=${readDmScope(cfg)}`,
    ...(isDmScopeUnset(cfg)
      ? ["session.dmScope is unset and falls back to the runtime default, not an explicit operator choice"]
      : []),
    ...allWarnings,
    ...optimal.evidence,
  ];
  const dmScopeWarningActive = operationalWarnings.includes(SHARED_DM_SCOPE_WARNING);
  const warningRemediationHints = [
    ...(dmScopeWarningActive
      ? ["use session.dmScope=per-channel-peer for multi-user DMs"]
      : []),
    ...(replyRecoveryWarning.length > 0
      ? [
          "set channels.cliq.replyContextRecovery.enabled=true (with a user-context refreshToken) to recover reply/quote context",
        ]
      : []),
  ];
  const remediations = [
    ...(secretProblems.length > 0
      ? [
          `Fix the unresolved secret reference(s) for ${secretProblems
            .map((finding) => finding.field)
            .join(", ")}: export the referenced environment variable, or repair the provider in secrets.providers, then rerun the doctor.`,
        ]
      : []),
    ...(allWarnings.length > 0
      ? [
          warningRemediationHints.length > 0
            ? `Review each warning before production use; ${warningRemediationHints.join(", and ")}.`
            : "Review each warning before production use.",
        ]
      : []),
    ...optimal.remediation,
  ];
  const failed = optimal.evidence.length > 0;
  return {
    result: stage(
      "config",
      failed ? "fail" : secretProblems.length > 0 || allWarnings.length > 0 ? "warn" : "pass",
      evidence,
      remediations,
      failed
        ? "optimal_config"
        : secretProblems.length > 0
          ? "secret_resolution"
          : undefined,
    ),
    account,
  };
}

async function buildRuntimeStage(
  account: ResolvedCliqAccount | null,
  deps: CliqDoctorDeps,
  values: readonly string[],
  oauthState: DoctorOAuthState,
): Promise<CliqDoctorStage> {
  if (!account) return skipped("runtime", "not run: config and secret resolution failed");
  if (oauthState.rateLimited) {
    return stage(
      "runtime",
      "fail",
      [
        formatOAuthRateLimitMessage(oauthState.rateLimited),
        "passive webhook lifecycle expects POST /cliq/webhook",
      ],
      [OAUTH_RATE_LIMIT_REMEDIATION],
      "oauth_rate_limit",
    );
  }
  // Durable-surface check (issue #344): `after_receive_record` only acks
  // after a durable record when the runtime exposes
  // `runtime.state.openChannelIngressQueue`. Without it the webhook falls
  // back to the pre-queue blocking behaviour, so the config is not optimal.
  const durable = durableSurfaceFinding(account, deps);
  try {
    if (oauthState.fallbackStagger) {
      await staggerDoctorOAuthCall(oauthState, "ZohoCliq.Webhooks.CREATE");
    }
    const status = await deps.probeStatus(account);
    if (!status.ok) {
      if (isOAuthRateLimitError(status.reason)) {
        oauthState.rateLimited = new Error(status.reason);
        return stage(
          "runtime",
          "fail",
          [
            formatOAuthRateLimitMessage(oauthState.rateLimited),
            "passive webhook lifecycle expects POST /cliq/webhook",
          ],
          [OAUTH_RATE_LIMIT_REMEDIATION],
          "oauth_rate_limit",
        );
      }
      return stage(
        "runtime",
        "fail",
        [safeError(status.reason, values), "passive webhook lifecycle expects POST /cliq/webhook"],
        ["Verify the gateway is running with the Cliq plugin enabled, then inspect `openclaw status` and gateway logs."],
        "runtime_status",
      );
    }
    if (durable.status === "fail" || durable.status === "warn") {
      return stage(
        "runtime",
        durable.status,
        [
          "channel status OAuth probe passed",
          "the plugin defines a passive webhook lifecycle for /cliq/webhook",
          ...durable.evidence,
        ],
        durable.remediation,
        "durable_surface",
      );
    }
    return stage(
      "runtime",
      "pass",
      [
        "channel status OAuth probe passed",
        "the plugin defines a passive webhook lifecycle for /cliq/webhook",
        ...durable.evidence,
        "this stage cannot inspect the running gateway's route table; the public-webhook stage verifies live route registration",
      ],
    );
  } catch (err) {
    if (isOAuthRateLimitError(err)) {
      oauthState.rateLimited = err;
      return stage(
        "runtime",
        "fail",
        [formatOAuthRateLimitMessage(err)],
        [OAUTH_RATE_LIMIT_REMEDIATION],
        "oauth_rate_limit",
      );
    }
    return stage(
      "runtime",
      "fail",
      [safeError(err, values)],
      ["Verify the gateway lifecycle and account status, then rerun the doctor."],
      "runtime_status",
    );
  }
}

/**
 * Durable-surface verdict for the effective ack policy (issue #344).
 * - `after_dispatch` (with or without the override) does not need the
 *   durable surface — the blocking ack is the operator's explicit choice.
 * - `after_receive_record` (also the unset default) needs it: without it the
 *   webhook falls back to the pre-queue blocking behaviour.
 */
function durableSurfaceFinding(
  account: ResolvedCliqAccount,
  deps: CliqDoctorDeps,
): {
  status: "pass" | "warn" | "fail" | "skip";
  evidence: string[];
  remediation: string[];
} {
  // The resolved (normalized) policy: the deprecated "immediate" alias
  // already resolves to after_receive_record, so it needs the durable
  // surface; "after_dispatch" does not.
  const ackPolicy = account.ackPolicy;
  if (ackPolicy !== "after_receive_record") {
    return {
      status: "skip",
      evidence: [],
      remediation: [],
    };
  }
  const surface = deps.hasDurableSurface?.();
  if (surface === true) {
    return {
      status: "pass",
      evidence: [
        "the running gateway exposes the Core durable ingress surface (runtime.state.openChannelIngressQueue): after_receive_record records the event before the HTTP 200",
      ],
      remediation: [],
    };
  }
  if (surface === false) {
    return {
      status: "fail",
      evidence: [
        "the running gateway does not expose the Core durable ingress surface (runtime.state.openChannelIngressQueue): with ackPolicy=after_receive_record the webhook falls back to the pre-queue blocking behaviour",
      ],
      remediation: [
        "Upgrade or re-install OpenClaw on a build that exposes runtime.state.openChannelIngressQueue, or set channels.cliq.ackPolicy explicitly and verify the durable ingress queue before production use.",
      ],
    };
  }
  return {
    status: "skip",
    evidence: [],
    remediation: [],
  };
}

async function buildOAuthStage(
  account: ResolvedCliqAccount | null,
  client: CliqDoctorClient | null,
  values: readonly string[],
  oauthState: DoctorOAuthState,
): Promise<CliqDoctorStage> {
  if (!account || !client) return skipped("oauth", "not run: config and secret resolution failed");
  if (oauthState.rateLimited) {
    return stage(
      "oauth",
      "fail",
      [formatOAuthRateLimitMessage(oauthState.rateLimited)],
      [OAUTH_RATE_LIMIT_REMEDIATION],
      "oauth_rate_limit",
    );
  }
  const evidence: string[] = [];
  try {
    await staggerDoctorOAuthCall(oauthState, "ZohoCliq.Webhooks.CREATE");
    await client.getAccessToken("ZohoCliq.Webhooks.CREATE");
    evidence.push(
      oauthState.prefetched
        ? "client_credentials grant passed (reused cached multi-scope token across doctor scopes)"
        : "client_credentials grant passed for ZohoCliq.Webhooks.CREATE",
    );
  } catch (err) {
    if (isOAuthRateLimitError(err)) {
      oauthState.rateLimited = err;
      return stage(
        "oauth",
        "fail",
        [formatOAuthRateLimitMessage(err)],
        [OAUTH_RATE_LIMIT_REMEDIATION],
        "oauth_rate_limit",
      );
    }
    return stage(
      "oauth",
      "fail",
      [safeError(err, values)],
      ["Verify clientId, clientSecret, oauthBase, Zoho data center, and the Webhooks.CREATE consent."],
      "oauth_client_credentials",
    );
  }
  if (!account.refreshToken) {
    evidence.push("refresh_token grant skipped because no refreshToken is configured");
    return stage(
      "oauth",
      "warn",
      evidence,
      ["Configure a user-context refreshToken from README §3c for channel posts, edits, and optional rich features."],
      "oauth_refresh_token",
    );
  }
  try {
    await staggerDoctorOAuthCall(oauthState, "__refresh_token__");
    await client.getRefreshedAccessToken();
    evidence.push("refresh_token grant passed");
    return stage("oauth", "pass", evidence);
  } catch (err) {
    if (isOAuthRateLimitError(err)) {
      oauthState.rateLimited = err;
      evidence.push(formatOAuthRateLimitMessage(err));
      return stage(
        "oauth",
        "fail",
        evidence,
        [OAUTH_RATE_LIMIT_REMEDIATION],
        "oauth_rate_limit",
      );
    }
    evidence.push(safeError(err, values));
    return stage(
      "oauth",
      "fail",
      evidence,
      ["Regenerate the user-context refresh token with the combined capability profile and verify the OAuth data center."],
      "oauth_refresh_token",
    );
  }
}

/**
 * Scopes Zoho reported for the token the plugin sends with, or `undefined`
 * when they cannot be read (no refresh token, mint failure, client without
 * scope reporting, or Zoho reported none). Failures are reported by the OAuth
 * stage; here they only mean "not verified".
 */
async function readGrantedScopes(
  client: CliqDoctorClient,
  capability: CliqCapability,
  hasRefreshToken: boolean,
  oauthState: DoctorOAuthState,
): Promise<string[] | undefined> {
  if (!client.getGrantedScopes || oauthState.rateLimited) return undefined;
  try {
    if (capability.grantType === "refresh_token") {
      if (!hasRefreshToken) return undefined;
      await staggerDoctorOAuthCall(oauthState, "__refresh_token__");
      await client.getRefreshedAccessToken();
      return client.getGrantedScopes("refresh_token");
    }
    await staggerDoctorOAuthCall(oauthState, capability.scope);
    await client.getAccessToken(capability.scope);
    return client.getGrantedScopes("client_credentials", capability.scope);
  } catch (err) {
    if (isOAuthRateLimitError(err)) {
      oauthState.rateLimited = err;
    }
    return undefined;
  }
}

async function buildCapabilitiesStage(
  account: ResolvedCliqAccount | null,
  client: CliqDoctorClient | null,
  deps: CliqDoctorDeps,
  values: readonly string[],
  sendExercised: boolean,
  oauthState: DoctorOAuthState,
): Promise<CliqDoctorStage> {
  if (!account || !client) return skipped("capabilities", "not run: config and secret resolution failed");
  if (oauthState.rateLimited) {
    return skipped(
      "capabilities",
      "not run: Zoho rate-limited OAuth token requests in an earlier stage",
    );
  }
  // Three-way split: what we can prove, what has no safe probe, and what is
  // reported from consent only. Collapsing the last two would let an
  // unverifiable capability read as a verdict.
  const probeable = CLIQ_CAPABILITIES.filter(
    (capability) => capability.probePath && !capability.scopeReportedOnly,
  );
  const scopeReportedOnly = CLIQ_CAPABILITIES.filter(
    (capability) => capability.scopeReportedOnly,
  );
  const unprobeable = CLIQ_CAPABILITIES.filter(
    (capability) => !capability.probePath && !capability.scopeReportedOnly,
  );
  const evidence: string[] = [];
  const remediation: string[] = [];
  let failed = false;
  let warned = false;
  for (const capability of probeable) {
    if (oauthState.rateLimited) break;
    try {
      const scopeKey = capability.grantType === "refresh_token"
        ? "__refresh_token__"
        : capability.scope;
      await staggerDoctorOAuthCall(oauthState, scopeKey);
      const token = capability.grantType === "refresh_token"
        ? await client.getRefreshedAccessToken()
        : await client.getAccessToken(capability.scope);
      const result = await deps.probeCapability(capability, client.getApiBase(), token);
      if (result.status === "ok") {
        evidence.push(`${capability.id}=pass (${capability.scope})`);
      } else if (result.status === "missing_scope") {
        evidence.push(`${capability.id}=fail (missing scope)`);
        remediation.push(capability.missingHint);
        if (capability.optional) warned = true;
        else failed = true;
      } else {
        evidence.push(`${capability.id}=warn (${safeError(result.error ?? "probe error", values)})`);
        remediation.push(`Retry the read-only ${capability.label} probe after checking API reachability and quota.`);
        warned = true;
      }
    } catch (err) {
      if (isOAuthRateLimitError(err)) {
        oauthState.rateLimited = err;
        evidence.push(`${capability.id}=fail (${formatOAuthRateLimitMessage(err)})`);
        remediation.push(OAUTH_RATE_LIMIT_REMEDIATION);
        return stage("capabilities", "fail", evidence, remediation, "oauth_rate_limit");
      }
      evidence.push(`${capability.id}=fail (${safeError(err, values)})`);
      remediation.push(capability.missingHint);
      if (capability.optional) warned = true;
      else failed = true;
    }
  }
  const unprobeableAll = unprobeable.filter((capability) => !capability.optional);
  const unprobeableOptional = unprobeable.filter((capability) => capability.optional);
  // Required runtime capabilities without a read-only API probe (the send
  // scopes) are checked against the scope set Zoho reports for the token the
  // plugin actually sends with. A scope that is absent there is a real,
  // actionable failure; a scope that is present is reported as `granted`, never
  // as a probe pass. Setup/provisioning scopes are not a runtime health
  // concern and are listed as information only.
  const unprobeableRequired: CliqCapability[] = [];
  const setupOnly: CliqCapability[] = [];
  for (const capability of unprobeableAll) {
    if (capability.profile !== "runtime") {
      setupOnly.push(capability);
      continue;
    }
    const granted = await readGrantedScopes(client, capability, Boolean(account.refreshToken), oauthState);
    if (oauthState.rateLimited) {
      evidence.push(`${capability.id}=fail (${formatOAuthRateLimitMessage(oauthState.rateLimited)})`);
      remediation.push(OAUTH_RATE_LIMIT_REMEDIATION);
      return stage("capabilities", "fail", evidence, remediation, "oauth_rate_limit");
    }
    if (!granted) {
      unprobeableRequired.push(capability);
    } else if (granted.includes(capability.scope)) {
      evidence.push(
        `${capability.id}=granted (${capability.scope} is in the scope set Zoho reported for the ${capability.grantType} token; not exercised by a send)`,
      );
    } else {
      evidence.push(
        `${capability.id}=fail (${capability.scope} is missing from the scope set Zoho reported for the ${capability.grantType} token)`,
      );
      remediation.push(capability.missingHint);
      failed = true;
    }
  }
  if (setupOnly.length > 0) {
    evidence.push(
      `${setupOnly.length} setup/provisioning capabilities are not runtime checks and were not exercised: ${setupOnly.map((capability) => capability.id).join(", ")}`,
    );
  }
  if (unprobeableRequired.length > 0) {
    evidence.push(
      sendExercised
        ? `${unprobeableRequired.length} required capabilities have no read-only probe; their scopes are exercised by the requested send stage instead: ${unprobeableRequired.map((capability) => capability.id).join(", ")}`
        : `${unprobeableRequired.length} REQUIRED capabilities have no safe read-only API probe and remain unverified here (their scopes are only exercised by a real send): ${unprobeableRequired.map((capability) => capability.id).join(", ")}`,
    );
    if (!sendExercised) {
      remediation.push(
        "Use --outbound-test to exercise the send scopes that have no read-only probe.",
      );
    }
  }
  if (unprobeableOptional.length > 0) {
    evidence.push(
      `${unprobeableOptional.length} optional capabilities have no safe read-only API probe and were not exercised: ${unprobeableOptional.map((capability) => capability.id).join(", ")}`,
    );
  }
  const reactionsCap = CLIQ_CAPABILITIES.find((capability) => capability.id === "reactions");
  if (reactionsCap) {
    if (!account.refreshToken) {
      evidence.push(
        `reactions=unavailable (no refreshToken configured; ack reactions require ${reactionsCap.scope} on a user-context refresh token)`,
      );
    } else {
      const granted = await readGrantedScopes(client, reactionsCap, true, oauthState);
      if (oauthState.rateLimited) {
        evidence.push(`reactions=fail (${formatOAuthRateLimitMessage(oauthState.rateLimited)})`);
        remediation.push(OAUTH_RATE_LIMIT_REMEDIATION);
        return stage("capabilities", "fail", evidence, remediation, "oauth_rate_limit");
      }
      if (!granted) {
        evidence.push(
          `reactions=unverified (Zoho did not report scopes for the refresh_token token; no safe read-only probe exists for ${reactionsCap.scope})`,
        );
      } else if (granted.includes(reactionsCap.scope)) {
        evidence.push(
          `reactions=granted (${reactionsCap.scope} is in the scope set Zoho reported for the refresh_token token; add-only, not exercised by a live reaction)`,
        );
      } else {
        evidence.push(
          `reactions=missing_scope (${reactionsCap.scope} is missing from the scope set Zoho reported for the refresh_token token; ack reactions fall back to the thinking placeholder)`,
        );
      }
    }
  }
  for (const capability of scopeReportedOnly) {
    // Never `pass`: Zoho issues tokens that echo a scope the API later
    // rejects (learning 070), and the only real proof would create a bot.
    evidence.push(
      `${capability.id}=unverified (reported from the granted scope set, not proven: ${capability.unprobeableReason ?? "no non-destructive proof exists"})`,
    );
  }
  return stage(
    "capabilities",
    failed ? "fail" : warned || (unprobeableRequired.length > 0 && !sendExercised) ? "warn" : "pass",
    evidence,
    remediation,
    failed ? "api_capability" : undefined,
  );
}

async function buildBotStage(
  account: ResolvedCliqAccount | null,
  publicWebhookUrl: string | undefined,
  client: CliqDoctorClient | null,
  deps: CliqDoctorDeps,
  values: readonly string[],
  oauthState: DoctorOAuthState,
): Promise<CliqDoctorStage> {
  if (!account) return skipped("bot_handlers", "not run: config and secret resolution failed");
  if (oauthState.rateLimited) {
    return skipped(
      "bot_handlers",
      "not run: Zoho rate-limited OAuth token requests in an earlier stage",
    );
  }
  const inspectBot = deps.inspectBot ?? (
    client?.listBots && client.getBot && client.listBotSubscribers && client.readBotHandlerScript
      ? async () => toCliqDoctorBotInspection(await inspectCliqBot({
          account,
          publicWebhookUrl,
          reader: {
            listBots: (maxItems) => client.listBots!(maxItems),
            getBot: (botId) => client.getBot!(botId),
            listSubscribers: (botId, maxItems) => client.listBotSubscribers!(botId, maxItems),
            readHandlerScript: (handlerType, botId) =>
              client.readBotHandlerScript!(handlerType, botId),
          },
        }))
      : undefined
  );
  if (!inspectBot) {
    const idEvidence = formatCliqInboundIdObservation(
      readCliqInboundIdObservation({ accountId: account.accountId }),
    );
    return stage(
      "bot_handlers",
      "skipped",
      [
        "bot/handler inspection subsystem is unavailable; bot existence, active state, visibility, handler URL, JSON transport, and Zoho-held webhook-secret equality were not guessed",
        idEvidence,
      ],
    );
  }
  try {
    const result = await inspectBot({ account, publicWebhookUrl });
    const idEvidence = formatCliqInboundIdObservation(
      readCliqInboundIdObservation({ accountId: account.accountId }),
    );
    return stage(
      "bot_handlers",
      result.status,
      [
        ...result.evidence.map((item) => redactCliqDoctorText(item, values)),
        idEvidence,
      ],
      result.remediation?.map((item) => redactCliqDoctorText(item, values)) ?? [],
      result.status === "fail" ? "zoho_bot_or_handler" : undefined,
    );
  } catch (err) {
    const idEvidence = formatCliqInboundIdObservation(
      readCliqInboundIdObservation({ accountId: account.accountId }),
    );
    return stage(
      "bot_handlers",
      "fail",
      [safeError(err, values), idEvidence],
      ["Verify Bots.READ access, inspect Message/Mention handlers read-only, and compare their URL and secret with the loaded config."],
      "zoho_bot_or_handler",
    );
  }
}

function handlerScriptReader(
  account: ResolvedCliqAccount,
  client: CliqDoctorClient | null,
) {
  return client?.readBotHandlerScript && client.listBots
    ? createCliqHandlerScriptReader({
        account,
        readHandlerScript: (handlerType, botId) =>
          client.readBotHandlerScript!(handlerType, botId),
        listBots: (maxItems) => client.listBots!(maxItems),
      }) ?? undefined
    : undefined;
}

function preflightStageFromReport(
  report: CliqPreflightReport,
  values: readonly string[],
): CliqDoctorStage {
  const evidence = report.stages.map(
    (item) => `${item.id}=${item.status}: ${redactCliqDoctorText(item.detail, values)}`,
  );
  const failedStage = report.stages.find((item) => item.status === "fail");
  const warnedStage = report.stages.find((item) => item.status === "warn");
  return stage(
    "public_webhook",
    report.ok ? "pass" : failedStage ? "fail" : "warn",
    evidence,
    report.ok
      ? []
      : ["Apply the remediation named by the first failed preflight boundary, then rerun `openclaw cliq doctor`."],
    failedStage?.id ?? warnedStage?.id,
  );
}

async function buildMissingPublicWebhookStage(
  account: ResolvedCliqAccount,
  accountId: string | undefined,
  client: CliqDoctorClient | null,
  deps: CliqDoctorDeps,
  values: readonly string[],
  adoptHandlerUrl: boolean,
): Promise<CliqDoctorStage> {
  const missing = "publicWebhookUrl is not configured; no DNS, TLS, route, or secret-enforcement request was sent";
  const setManually = "Set channels.cliq.publicWebhookUrl to the public HTTPS /cliq/webhook URL and rerun the doctor.";
  const readHandlers = handlerScriptReader(account, client);
  if (!readHandlers) {
    return stage("public_webhook", "warn", [missing], [setManually], "public_url");
  }
  let records: readonly CliqHandlerScriptRecord[];
  try {
    records = await readHandlers();
  } catch (err) {
    return stage(
      "public_webhook",
      "warn",
      [missing, safeError(err, values)],
      [setManually],
      "public_url",
    );
  }
  const proposal = proposeCliqHandlerUrlAdoption({
    handlers: records,
    configSecret: account.webhookSecret,
  });
  if (!proposal.ok) {
    return stage(
      "public_webhook",
      "warn",
      [missing, redactCliqDoctorText(proposal.reason, values)],
      [setManually],
      "public_url",
    );
  }
  if (!adoptHandlerUrl) {
    return stage(
      "public_webhook",
      "warn",
      [
        `${missing}; both handlers agree on ${proposal.url}`,
      ],
      [
        `Rerun with --adopt-handler-url to store ${proposal.url} after a passing preflight.`,
      ],
      "public_url",
    );
  }
  try {
    const report = await deps.runPreflight({
      url: proposal.url,
      secret: account.webhookSecret,
      readHandlers,
    });
    if (!report.ok) return preflightStageFromReport(report, values);
    const handlerStage = report.stages.find((item) => item.id === "handler_secret");
    if (handlerStage?.status !== "pass") {
      return stage(
        "public_webhook",
        "warn",
        [
          ...report.stages.map(
            (item) => `${item.id}=${item.status}: ${redactCliqDoctorText(item.detail, values)}`,
          ),
          "the full preflight did not conclusively re-verify both Zoho handlers, so config was not changed",
        ],
        ["Restore ZohoCliq.Bots.READ handler inspection and rerun `openclaw cliq doctor --adopt-handler-url`."],
        "handler_secret",
      );
    }
    const persist = deps.persistHandlerUrlAdoption ?? persistCliqHandlerUrlAdoption;
    const result = await persist({
      url: proposal.url,
      configuredUrl: undefined,
      accountId,
      now: deps.now(),
    });
    if (!result.written) {
      return stage(
        "public_webhook",
        "fail",
        [redactCliqDoctorText(result.reason, values)],
        ["Retry `openclaw cliq doctor --adopt-handler-url` after confirming the config file is writable."],
        "public_url",
      );
    }
    const evidence = report.stages.map(
      (item) => `${item.id}=${item.status}: ${redactCliqDoctorText(item.detail, values)}`,
    );
    evidence.push(redactCliqDoctorText(result.reason, values));
    return stage("public_webhook", "pass", evidence);
  } catch (err) {
    return stage(
      "public_webhook",
      "fail",
      [safeError(err, values)],
      ["Verify public DNS, TLS, reverse-proxy forwarding, /cliq/webhook registration, and shared-secret enforcement."],
      "public_transport",
    );
  }
}

async function buildPublicWebhookStage(
  account: ResolvedCliqAccount | null,
  accountId: string | undefined,
  publicWebhookUrl: string | undefined,
  client: CliqDoctorClient | null,
  deps: CliqDoctorDeps,
  values: readonly string[],
  adoptHandlerUrl: boolean,
  oauthState: DoctorOAuthState,
): Promise<CliqDoctorStage> {
  if (!account) return skipped("public_webhook", "not run: config and secret resolution failed");
  if (!publicWebhookUrl) {
    if (oauthState.rateLimited) {
      return skipped(
        "public_webhook",
        "not run: Zoho rate-limited OAuth token requests in an earlier stage",
      );
    }
    return buildMissingPublicWebhookStage(account, accountId, client, deps, values, adoptHandlerUrl);
  }
  try {
    const readHandlers = oauthState.rateLimited ? undefined : handlerScriptReader(account, client);
    const report = await deps.runPreflight({
      url: publicWebhookUrl,
      secret: account.webhookSecret,
      ...(readHandlers ? { readHandlers } : {}),
    });
    return preflightStageFromReport(report, values);
  } catch (err) {
    return stage(
      "public_webhook",
      "fail",
      [safeError(err, values)],
      ["Verify public DNS, TLS, reverse-proxy forwarding, /cliq/webhook registration, and shared-secret enforcement."],
      "public_transport",
    );
  }
}

async function buildDiscoveryStage(
  account: ResolvedCliqAccount | null,
  client: CliqDoctorClient | null,
  values: readonly string[],
  oauthState: DoctorOAuthState,
): Promise<CliqDoctorStage> {
  if (!account || !client) return skipped("discovery", "not run: config and secret resolution failed");
  if (oauthState.rateLimited) {
    return skipped(
      "discovery",
      "not run: Zoho rate-limited OAuth token requests in an earlier stage",
    );
  }
  const evidence: string[] = [];
  const remediation: string[] = [];
  let failed = false;
  try {
    await staggerDoctorOAuthCall(oauthState, "ZohoCliq.Users.READ");
    const users = await client.listUsers(1);
    evidence.push(`user directory read passed; returned ${users.length} entry in the one-item diagnostic page`);
  } catch (err) {
    if (isOAuthRateLimitError(err)) {
      oauthState.rateLimited = err;
      evidence.push(`user directory read failed: ${formatOAuthRateLimitMessage(err)}`);
      remediation.push(OAUTH_RATE_LIMIT_REMEDIATION);
      return stage("discovery", "fail", evidence, remediation, "oauth_rate_limit");
    }
    failed = true;
    evidence.push(`user directory read failed: ${safeError(err, values)}`);
    remediation.push("Grant ZohoCliq.Users.READ and verify the /api/v2/users endpoint.");
  }
  try {
    await staggerDoctorOAuthCall(oauthState, "ZohoCliq.Channels.READ");
    const channels = await client.listChannels(1);
    evidence.push(`channel directory read passed; returned ${channels.length} entry in the one-item diagnostic page`);
  } catch (err) {
    if (isOAuthRateLimitError(err)) {
      oauthState.rateLimited = err;
      evidence.push(`channel directory read failed: ${formatOAuthRateLimitMessage(err)}`);
      remediation.push(OAUTH_RATE_LIMIT_REMEDIATION);
      return stage("discovery", "fail", evidence, remediation, "oauth_rate_limit");
    }
    failed = true;
    evidence.push(`channel directory read failed: ${safeError(err, values)}`);
    remediation.push("Grant ZohoCliq.Channels.READ and verify the /api/v2/channels endpoint.");
  }
  if (failed) {
    evidence.push(
      "target resolution from the directory is unavailable; an explicit --target still works because the send does not depend on this stage",
    );
  }
  return stage(
    "discovery",
    failed ? "warn" : "pass",
    evidence,
    remediation,
    failed ? "directory_discovery" : undefined,
  );
}

/**
 * Stages whose failure genuinely prevents a consented diagnostic send. The
 * `discovery` stage is deliberately absent: it exists to help an operator
 * pick a target, so a rejected directory read must not block a send to a
 * target the operator already named with `--target` (issue #146).
 */
const OUTBOUND_MANDATORY_STAGES: readonly CliqDoctorStageId[] = [
  "config",
  "runtime",
  "oauth",
  "capabilities",
  "bot_handlers",
  "public_webhook",
];

function priorFailure(stages: readonly CliqDoctorStage[]): CliqDoctorStage | undefined {
  return stages.find(
    (item) => item.status === "fail" && OUTBOUND_MANDATORY_STAGES.includes(item.id),
  );
}

const DELETE_REMEDIATION = [
  "Delete of the bot's own message is refused for this token or message (HTTP 400 `message_delete_failed`); placeholder cleanup leaves a minimal marker edit instead of the old bubble, and agent delete actions always retry the delete; check the delete scope (ZohoCliq.Messages.UPDATE for v2, ZohoCliq.Messages.DELETE for apiVersion.delete=v3) on the user-context refreshToken, then rerun with --delete-test.",
  "Remove the labeled diagnostic message from the chat manually.",
];

function deleteFailureDetail(err: unknown, values: readonly string[]): string {
  if (err instanceof CliqSendError) {
    const parts = [
      Number.isInteger(err.status) && err.status >= 100 && err.status <= 599 ? `HTTP ${err.status}` : undefined,
      err.kind === "delete_unsupported" ? "message_delete_failed" : undefined,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(" ") : safeError(err, values);
  }
  const message = redactCliqDoctorText(err instanceof Error ? err.message : String(err), values);
  const status = message.match(/^cliq: send failed \[[a-z_]+\] status=(\d{3})\b/)?.[1];
  const code = message.match(/^cliq: send failed \[[a-z_]+\] status=\d{3}: (\{.*)$/s)?.[1];
  const refusal = code ? isCliqDeleteRefusal(code) : false;
  const parts = [status ? `HTTP ${status}` : undefined, refusal ? "message_delete_failed" : undefined].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : safeError(err, values);
}

interface CliqDeleteSurface {
  supported: boolean;
  reason: string;
  remediation: string[];
  deleteMessage?: (target: { chatId: string; messageId: string }) => Promise<boolean>;
}

const DELETE_SURFACE_REMEDIATION = [
  "Configure a user-context refreshToken, then rerun with --delete-test to prove delete against this install's own freshly sent message.",
  "The labeled diagnostic message from this run was NOT removed: delete it manually.",
];

const DELETE_IMPLEMENTATION_REMEDIATION = [
  "The resolved Cliq client exposes no deleteMessage method, so no delete request was issued; delete support is UNKNOWN, not disproven. Upgrade the plugin, then rerun with --delete-test.",
  "The labeled diagnostic message from this run was NOT removed: delete it manually.",
];

function deleteSurfaceReport(
  account: ResolvedCliqAccount,
  client: CliqDoctorClient,
): CliqDeleteSurface {
  if (!account.refreshToken) {
    return {
      supported: false,
      reason:
        "message-delete probe was not exercised because no refreshToken is configured (delete needs the user-context token); delete support is UNKNOWN (inconclusive), not disproven",
      remediation: DELETE_SURFACE_REMEDIATION,
    };
  }
  if (typeof client.deleteMessage !== "function") {
    return {
      supported: false,
      reason:
        "message-delete probe was not exercised because the client exposes no deleteMessage implementation; delete support is UNKNOWN (inconclusive), not disproven",
      remediation: DELETE_IMPLEMENTATION_REMEDIATION,
    };
  }
  return {
    supported: true,
    reason: "",
    remediation: [],
    deleteMessage: client.deleteMessage.bind(client),
  };
}

function sentReferenceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed === value ? trimmed : undefined;
}

async function probeSelfMessageDelete(params: {
  deleteMessage: (target: { chatId: string; messageId: string }) => Promise<boolean>;
  sent: { messageId?: unknown; chatId?: unknown };
  values: readonly string[];
}): Promise<{ status: "pass" | "warn"; evidence: string[]; remediation: string[]; boundary?: string }> {
  const sentChatId = sentReferenceId(params.sent.chatId);
  const sentMessageId = sentReferenceId(params.sent.messageId);
  if (!sentChatId || !sentMessageId) {
    return {
      status: "warn",
      evidence: [
        "clearly labeled diagnostic message sent to the confirmed target, but the send response carried no usable chat_id/message_id pair, so no delete request was issued: delete support is UNKNOWN (inconclusive), not disproven",
      ],
      remediation: [
        "Delete capability is unverified: remove the labeled diagnostic message manually and verify ZohoCliq.Messages.UPDATE for v2 or ZohoCliq.Messages.DELETE for v3 on the user-context refreshToken before production use.",
        "A send path that returns no message reference (for example a v3 channel post) cannot be cleaned up by this probe; use a DM target to exercise delete.",
      ],
      boundary: "cliq_delete",
    };
  }
  try {
    const deleted = await params.deleteMessage({ chatId: sentChatId, messageId: sentMessageId });
    if (deleted === true) {
      return {
        status: "pass",
        evidence: [
          "clearly labeled diagnostic message sent to the confirmed target, then exactly that freshly sent message id was deleted and Zoho confirmed the delete: pass",
        ],
        remediation: [],
      };
    }
    return {
      status: "warn",
      evidence: [
        "exactly one delete request was issued for the freshly sent message id, but Zoho did not confirm the deletion; the labeled diagnostic message was NOT removed",
      ],
      remediation: DELETE_REMEDIATION,
      boundary: "cliq_delete",
    };
  } catch (err) {
    return {
      status: "warn",
      evidence: [
        `exactly one delete request was issued for the freshly sent message id, but it failed: ${deleteFailureDetail(err, params.values)}; the labeled diagnostic message was NOT removed`,
      ],
      remediation: DELETE_REMEDIATION,
      boundary: "cliq_delete",
    };
  }
}

async function buildOutboundStage(
  options: CliqDoctorOptions,
  account: ResolvedCliqAccount | null,
  client: CliqDoctorClient | null,
  deps: CliqDoctorDeps,
  previousStages: readonly CliqDoctorStage[],
  values: readonly string[],
): Promise<CliqDoctorStage> {
  if (!options.outboundTest) {
    return skipped("outbound_test", "not requested; default doctor mode performs no sends");
  }
  if (!account || !client || !options.target || !options.targetKind) {
    return stage(
      "outbound_test",
      "fail",
      ["required account or target information is unavailable"],
      ["Fix the earlier diagnostic boundary and rerun with an explicit target and confirmation."],
      "outbound_precondition",
    );
  }
  const failed = priorFailure(previousStages);
  if (failed) {
    return stage(
      "outbound_test",
      "fail",
      [`send was not attempted because ${failed.id} failed`],
      ["Fix the earlier failed stage before sending a diagnostic message."],
      "outbound_precondition",
    );
  }
  const normalized = normalizeCliqRouteTarget(
    `${options.targetKind === "dm" ? "cliq:dm:" : "cliq:channel:"}${options.target}`,
  );
  if (!normalized) {
    return stage(
      "outbound_test",
      "fail",
      ["the selected target could not be normalized"],
      ["Choose a directory-resolved user id for DM or channel unique name for group."],
      "target_selection",
    );
  }
  const nonce = deps.randomUUID();
  const text = `[OpenClaw Cliq doctor outbound test ${nonce}] No reply is required.`;
  try {
    const sent = await client.sendMessage({
      to: normalized.to,
      text,
      isDm: normalized.isDm,
    });
    if (!options.deleteTest) {
      const evidence = [
        `clearly labeled diagnostic message sent to the confirmed ${options.targetKind} target`,
        sent.messageId ? "Zoho returned a redacted message identifier" : "Zoho accepted the send without a message identifier",
      ];
      return stage("outbound_test", "pass", evidence);
    }
    const surface = deleteSurfaceReport(account, client);
    if (!surface.supported || !surface.deleteMessage) {
      return stage(
        "outbound_test",
        "warn",
        [
          `clearly labeled diagnostic message sent to the confirmed ${options.targetKind} target`,
          surface.reason,
        ],
        surface.remediation,
        "cliq_delete",
      );
    }
    const deletion = await probeSelfMessageDelete({
      deleteMessage: surface.deleteMessage,
      sent,
      values,
    });
    return stage(
      "outbound_test",
      deletion.status,
      deletion.evidence,
      deletion.remediation,
      deletion.boundary,
    );
  } catch (err) {
    return stage(
      "outbound_test",
      "fail",
      [safeError(err, values)],
      ["Verify the selected target, required send scope, bot visibility/membership, and OAuth grant."],
      "cliq_outbound",
    );
  }
}

export async function runCliqDoctor(
  cfg: OpenClawConfig,
  options: CliqDoctorOptions = {},
  dependencyOverrides: Partial<CliqDoctorDeps> = {},
): Promise<CliqDoctorReport> {
  const deps: CliqDoctorDeps = { ...defaultDeps, ...dependencyOverrides };
  const startedAt = deps.now();
  const invocationError = validateOptions(options);
  if (invocationError) return invalidReport(options, invocationError, startedAt);
  const accountId = options.accountId ?? "default";
  const stages: CliqDoctorStage[] = [];
  const config = buildConfigStage(cfg, options.accountId);
  stages.push(config.result);
  const values = sensitiveValues(config.account);
  const client = config.account ? deps.getClient(config.account) : null;
  const oauthState: DoctorOAuthState = {
    prefetched: false,
    fallbackStagger: false,
    attemptedScopes: new Set<string>(),
    sleep: deps.sleep ?? defaultDeps.sleep!,
  };
  if (config.account && client?.prefetchAccessToken) {
    try {
      await client.prefetchAccessToken(DOCTOR_CLIENT_CREDENTIALS_SCOPES);
      oauthState.prefetched = true;
    } catch (err) {
      if (isOAuthRateLimitError(err)) {
        oauthState.rateLimited = err;
      } else if (isInvalidScopeError(err)) {
        oauthState.fallbackStagger = true;
      }
    }
  }
  stages.push(await buildRuntimeStage(config.account, deps, values, oauthState));
  stages.push(await buildOAuthStage(config.account, client, values, oauthState));
  stages.push(await buildCapabilitiesStage(
    config.account,
    client,
    deps,
    values,
    Boolean(options.outboundTest),
    oauthState,
  ));
  const publicWebhookUrl = readPublicWebhookUrl(cfg, options.accountId);
  stages.push(await buildBotStage(config.account, publicWebhookUrl, client, deps, values, oauthState));
  stages.push(await buildPublicWebhookStage(
    config.account,
    options.accountId,
    publicWebhookUrl,
    client,
    deps,
    values,
    Boolean(options.adoptHandlerUrl),
    oauthState,
  ));
  stages.push(await buildDiscoveryStage(config.account, client, values, oauthState));
  stages.push(await buildOutboundStage(
    options,
    config.account,
    client,
    deps,
    stages,
    values,
  ));
  const outcome = outcomeOf(stages);
  return {
    schemaVersion: CLIQ_DOCTOR_SCHEMA_VERSION,
    command: "cliq doctor",
    mode: modeOf(options),
    accountId,
    startedAt: startedAt.toISOString(),
    completedAt: deps.now().toISOString(),
    outcome,
    exitCode: exitCodeOf(outcome),
    readOnly: modeOf(options) === "read_only",
    stages,
  };
}

export function formatCliqDoctorReport(report: CliqDoctorReport): string[] {
  const icon: Record<CliqDoctorStageStatus, string> = {
    pass: "PASS",
    warn: "WARN",
    fail: "FAIL",
    skipped: "SKIP",
  };
  const lines = [
    `Cliq doctor (${report.mode}, account ${report.accountId})`,
  ];
  if (report.invocationError) lines.push(`Invalid invocation: ${report.invocationError}`);
  for (const item of report.stages) {
    lines.push(`[${icon[item.status]}] ${item.label}`);
    for (const evidence of item.evidence) lines.push(`  ${evidence}`);
    if (item.boundary) lines.push(`  Boundary: ${item.boundary}`);
    for (const remediation of item.remediation) lines.push(`  Remediation: ${remediation}`);
  }
  lines.push(`Result: ${report.outcome} (exit ${report.exitCode})`);
  return lines;
}
