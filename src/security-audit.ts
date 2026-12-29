import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  coerceSecretRef,
  isSecretRef,
} from "openclaw/plugin-sdk/secret-input-runtime";
import {
  trustedOrganizationAuditAdjustments,
} from "./trusted-org.js";
import {
  hasSharedDmSessionRisk,
  SHARED_DM_SCOPE_WARNING,
} from "./dm-scope.js";

/**
 * A single Cliq security audit finding. Mirrors the SDK's
 * `SecurityAuditFinding` shape (`{ checkId, severity, title, detail,
 * remediation? }`) — kept as a local structural type so this module has no
 * hard dependency on the internal `types-D7eu8baG` bundle. The registered
 * collector returns these objects verbatim; the gateway's audit runtime
 * surfaces them under `openclaw security audit`.
 */
export interface CliqSecurityAuditFinding {
  checkId: string;
  severity: "info" | "warn" | "critical";
  title: string;
  detail: string;
  remediation?: string;
}

/**
 * Read the raw (possibly unconfigured) Cliq channel section from cfg. Returns
 * `null` when there is no `channels.cliq` object so audit checks can treat
 * "unconfigured" and "absent" uniformly. The shape is intentionally loose
 * (Record<string, unknown>) so the audit never throws on a partially-typed
 * section (a typed resolver like `resolveCliqConfig` would throw on missing
 * credentials, which is the wrong behavior for a security sweep — an
 * unconfigured channel should produce no findings, not an error).
 */
function readCliqSection(
  cfg: OpenClawConfig,
): Record<string, unknown> | null {
  const channels = (cfg as unknown as { channels?: Record<string, unknown> })
    .channels;
  if (!channels || typeof channels !== "object") return null;
  const section = (channels as Record<string, unknown>)["cliq"];
  if (!section || typeof section !== "object") return null;
  return section as Record<string, unknown>;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

function isWildcardAllowFrom(allowFrom: string[]): boolean {
  return allowFrom.some((entry) => entry.trim() === "*");
}

/**
 * Read the `secrets` block from config as a loose record, so
 * `coerceSecretRef` can be given the configured `defaults` (this lets
 * shorthand `$NAME` / `${NAME}` env markers count as SecretRefs, matching
 * what `openclaw secrets apply` would recognize). Mirrors the reader in
 * `secret-resolve.ts`.
 */
function readSecretsDefaults(cfg: OpenClawConfig):
  | { env?: string; file?: string; exec?: string }
  | undefined {
  const secrets = (cfg as unknown as {
    secrets?: { defaults?: { env?: string; file?: string; exec?: string } };
  }).secrets;
  return secrets?.defaults;
}

/**
 * Classify a Cliq secret-bearing config field for the plaintext-storage
 * finding. Returns:
 *  - `"plaintext"` when the value is a non-empty literal string (stored in
 *    the clear in `openclaw.json`),
 *  - `"ref"` when the value is a structured SecretRef (or a `$NAME` /
 *    `${NAME}` / legacy `secretref-env:` shorthand that `coerceSecretRef`
 *    recognizes),
 *  - `"missing"` when unset / empty / not a usable secret shape.
 */
function classifySecretField(
  value: unknown,
  defaults: ReturnType<typeof readSecretsDefaults>,
): "plaintext" | "ref" | "missing" {
  if (value == null) return "missing";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return "missing";
    // `$NAME` / `${NAME}` / `secretref-env:` shorthands coerce to a SecretRef
    // — those count as ref-backed, NOT plaintext.
    if (coerceSecretRef(value, defaults)) return "ref";
    return "plaintext";
  }
  if (isSecretRef(value)) return "ref";
  // An object that is not a canonical SecretRef but might be a legacy /
  // hand-written ref shape: coerce tolerantly, otherwise treat as plaintext
  // (an unknown structured value is most likely a malformed literal).
  if (coerceSecretRef(value, defaults)) return "ref";
  return "plaintext";
}

/**
 * Collect Cliq-specific security audit findings.
 *
 * The collector is registered with the gateway via
 * `api.registerSecurityAuditCollector` in `registerFull`, and is invoked by
 * `openclaw security audit` (and any tooling that consumes the security-audit
 * runtime). It receives the resolved config (`cfg`) and optionally the
 * pre-resolve config as stored on disk (`sourceConfig`), and must return a
 * list of findings — never throw (a thrown collector would abort the whole
 * audit sweep; degrade to `[]` on any unexpected shape).
 *
 * Non-plaintext checks read the resolved `cfg` so they reflect what the
 * running gateway sees; `channels.cliq.secrets.plaintext` reads `sourceConfig`
 * (falling back to `cfg` when absent) so SecretRefs resolved to literal values
 * are not misclassified as plaintext literals on disk.
 *
 * Findings emitted:
 *
 *  - **`channels.cliq.webhook_secret.missing`** (critical): no
 *    `webhookSecret` is configured, so inbound delivery fails closed with
 *    503. This is operationally critical because the channel cannot receive
 *    messages until the webhook trust boundary has a shared secret.
 *
 *  - **`channels.cliq.allow_from.wildcard`** (critical): `allowFrom` contains
 *    `"*"`, admitting every Cliq user. Under `dmPolicy: "open"` this is the
 *    default-allow footgun; under `dmPolicy: "allowlist"` it silently makes
 *    the allowlist a no-op. Either way any Cliq user can drive the agent.
 *
 *  - **`channels.cliq.dm_policy.open`** (warn): `dmPolicy: "open"` admits
 *    any Cliq user DM without an allowlist. Lower severity than a wildcard
 *    because the operator explicitly opted in, but still worth surfacing —
 *    pair with `allowFrom` or switch to `"allowlist"` / `"pairing"`.
 *
 *  - **`channels.cliq.secrets.plaintext`** (warn): one or more secret fields
 *    (`clientSecret`, `webhookSecret`, `refreshToken`) are stored as literal
 *    strings in `openclaw.json` rather than as SecretRefs. A literal secret
 *    in config is committed to disk / source control and exposed to anyone
 *    who can read the config file. `openclaw secrets apply` rewrites them
 *    into env / file / exec-backed SecretRefs.
 */
export function collectCliqSecurityAuditFindings(params: {
  cfg: OpenClawConfig;
  sourceConfig?: OpenClawConfig;
}): CliqSecurityAuditFinding[] {
  const section = readCliqSection(params.cfg);
  const sourceCfg = params.sourceConfig ?? params.cfg;
  const sourceSection = readCliqSection(sourceCfg);
  if (!section && !sourceSection) return [];
  const findings: CliqSecurityAuditFinding[] = [];

  if (section) {
    const webhookSecretValue = section.webhookSecret;
    const webhookSecretMissing =
      classifySecretField(webhookSecretValue, readSecretsDefaults(params.cfg)) ===
      "missing";
    if (webhookSecretMissing) {
      findings.push({
        checkId: "channels.cliq.webhook_secret.missing",
        severity: "critical",
        title: "Cliq webhook secret is not configured",
        detail:
          'channels.cliq.webhookSecret is unset. The plugin fails closed: /cliq/webhook returns 503 and never dispatches an agent turn until a shared secret is configured. The webhook is the trust boundary and inbound Cliq delivery remains disabled without it.',
        remediation:
          "Set channels.cliq.webhookSecret to a high-entropy shared secret (preferably as a SecretRef — run `openclaw secrets apply`), and configure the Deluge bot handler to send it in the x-cliq-webhook-secret header.",
      });
    }

    const allowFrom = asStringArray(section.allowFrom);
    const { downgradeToInfo, extraFindings } = trustedOrganizationAuditAdjustments({
      cfg: params.cfg,
    });

    if (hasSharedDmSessionRisk({ cfg: params.cfg, section })) {
      findings.push({
        checkId: "channels.cliq.session_scope.shared",
        severity: "critical",
        title: "Cliq DMs from multiple users share one OpenClaw session",
        detail: SHARED_DM_SCOPE_WARNING,
        remediation:
          "Set session.dmScope to per-channel-peer (or per-account-channel-peer when several Cliq accounts must be isolated too), restart the gateway, and verify the effective scope with `openclaw cliq doctor`.",
      });
    }

    if (isWildcardAllowFrom(allowFrom)) {
      findings.push({
        checkId: "channels.cliq.allow_from.wildcard",
        severity: downgradeToInfo ? "info" : "critical",
        title: downgradeToInfo
          ? "Cliq allowFrom contains a wildcard (acknowledged trusted-organization deployment)"
          : "Cliq allowFrom contains a wildcard",
        detail: downgradeToInfo
          ? 'channels.cliq.allowFrom contains "*", and trustedOrganization.acknowledged records this as a deliberate trusted-organization deployment. Zoho Cliq webhook payloads carry no signed tenant identifier, so the enforced boundary is the webhookSecret-verified transport plus the bot installation context — not per-request organization verification.'
          : 'channels.cliq.allowFrom contains "*". Under dmPolicy "open" this is the default-allow footgun; under dmPolicy "allowlist" it silently makes the allowlist a no-op. Any Cliq user can drive the agent (issue commands, run tools, read sessions).',
        ...(downgradeToInfo
          ? {}
          : {
              remediation:
                'Replace "*" with explicit sender ids (Zoho user ids / bot unique names), switch to dmPolicy "pairing", or — for an intentionally organization-wide deployment — set channels.cliq.trustedOrganization.acknowledged: true via `openclaw setup`.',
            }),
      });
    }

    findings.push(...extraFindings);

    const dmPolicy =
      typeof section.dmPolicy === "string" ? section.dmPolicy : "allowlist";
    if (dmPolicy === "open") {
      findings.push({
        checkId: "channels.cliq.dm_policy.open",
        severity: downgradeToInfo ? "info" : "warn",
        title: downgradeToInfo
          ? "Cliq DM policy is open (acknowledged trusted-organization deployment)"
          : "Cliq DM policy is open",
        detail: downgradeToInfo
          ? 'channels.cliq.dmPolicy is "open" and trustedOrganization.acknowledged records this as a deliberate organization-wide policy. Zoho Cliq webhook payloads carry no signed tenant identifier; the enforced boundary is the webhookSecret-verified transport plus the bot installation context.'
          : 'channels.cliq.dmPolicy is "open". Any Cliq user can DM the bot and drive the agent without an allowlist. This is an explicit operator opt-in — pair it with a tight allowFrom, or switch to "allowlist" / "pairing" if the bot is reachable from outside a trusted workspace.',
        ...(downgradeToInfo
          ? {}
          : {
              remediation:
                'Set channels.cliq.dmPolicy to "allowlist" and populate allowFrom with known sender ids, or to "pairing" to approve senders interactively. Keep "open" only for workspace-internal bots, and set trustedOrganization.acknowledged: true via `openclaw setup` if that is the intended policy.',
            }),
      });
    }
  }

  // Classify plaintext secret storage against the pre-resolve source config
  // (when supplied) so SecretRefs replaced with literals by secret resolution
  // are not misreported as plaintext values in openclaw.json.
  if (sourceSection) {
    const defaults = readSecretsDefaults(sourceCfg);
    const plaintextSecrets: string[] = [];
    if (classifySecretField(sourceSection.clientSecret, defaults) === "plaintext") {
      plaintextSecrets.push("clientSecret");
    }
    if (classifySecretField(sourceSection.webhookSecret, defaults) === "plaintext") {
      plaintextSecrets.push("webhookSecret");
    }
    if (classifySecretField(sourceSection.refreshToken, defaults) === "plaintext") {
      plaintextSecrets.push("refreshToken");
    }
    if (plaintextSecrets.length > 0) {
      findings.push({
        checkId: "channels.cliq.secrets.plaintext",
        severity: "warn",
        title: "Cliq secret fields are stored as plaintext in config",
        detail: `The following Cliq secret field${
          plaintextSecrets.length > 1 ? "s are" : " is"
        } stored as a literal string in openclaw.json: ${plaintextSecrets.join(
          ", ",
        )}. A literal secret is committed to disk (and to source control if the config is tracked), and is exposed to anyone who can read the config file.`,
        remediation:
          "Run `openclaw secrets apply` to rewrite each plaintext secret into an env / file / exec-backed SecretRef, or set them as SecretRef objects manually (see `openclaw secrets --help`).",
      });
    }
  }

  return findings;
}

/**
 * The SDK-shaped collector registered with the gateway. Adapts the SDK's
 * `OpenClawPluginSecurityAuditContext` (`{ config, sourceConfig, env,
 * stateDir, configPath }`) to our pure `collectCliqSecurityAuditFindings`.
 *
 * `config` (resolved) and `sourceConfig` (pre-resolve on-disk config) diverge
 * once secret resolution replaces SecretRefs with literal values: non-plaintext
 * checks read `config` to match what the running gateway sees, while
 * `channels.cliq.secrets.plaintext` reads `sourceConfig` (falling back to
 * `config` when omitted) so ref-backed secrets are not misclassified as
 * plaintext. Never throws — a thrown collector would abort the entire security
 * sweep.
 */
export function cliqSecurityAuditCollector(ctx: {
  config: OpenClawConfig;
  sourceConfig?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  configPath?: string;
}): CliqSecurityAuditFinding[] {
  try {
    return collectCliqSecurityAuditFindings({
      cfg: ctx.config,
      sourceConfig: ctx.sourceConfig,
    });
  } catch {
    return [];
  }
}
