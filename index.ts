import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { cliqPlugin } from "./src/channel.js";
import { CLIQ_DEFAULT_ACCOUNT_ID, resolveCliqConfig } from "./src/client.js";
import { getCliqClientRegistry } from "./src/runtime-api.js";
import { setCliqDefaultLogger } from "./src/logger.js";
import { resolveCliqDmAdmission, resolveCliqGroupAdmission } from "./src/admission.js";
import { resolveCliqGroupRequireMention } from "./src/group-policy.js";
import {
  handleCliqPairingApprovalAction,
  issueCliqPairingChallenge,
} from "./src/pairing.js";
import {
  dispatchCliqInbound,
  isCliqExplicitBotMention,
  isCliqSessionConflictError,
  parseCliqWebhookPayload,
  describeCliqPayloadRejection,
  resolveCliqMentionDecision,
  type CliqRuntime,
  type CliqTurnAdoptionLifecycle,
  type ParsedCliqInbound,
} from "./src/inbound.js";
import { readCliqWebhookBody } from "./src/inbound-webhook-body.js";
import {
  createFailedAuthRateLimiter,
  rejectUnauthedWebhook,
  verifyWebhookSecret,
  type FailedAuthRateLimiter,
} from "./src/webhook-security.js";
import { claimCliqMessage, commitCliqMessage, releaseCliqMessage } from "./src/dedupe.js";
import {
  inspectCliqInboundCatchup,
  parseCliqHistoryMessage,
} from "./src/inbound-catchup.js";
import {
  readCliqInboundCatchupCursor,
  recordCliqInboundCatchupCursor,
  withCliqInboundCatchupConversationLock,
} from "./src/inbound-catchup-store.js";
import {
  cliqDedupeSkipReason,
  formatCliqDeliveryFailure,
  formatCliqHistoryReadFailure,
  formatCliqInboundSkip,
  isCliqHistoryReadErrorKind,
} from "./src/inbound-outcome.js";
import { isCliqSelfMessage } from "./src/self-message.js";
import { cliqSecurityAuditCollector } from "./src/security-audit.js";
import {
  isCliqWelcomePayload,
  parseCliqWelcomePayload,
  handleCliqWelcome,
  buildCliqWelcomeInbound,
} from "./src/welcome.js";
import {
  isCliqParticipationPayload,
  isCliqParticipationMessage,
} from "./src/participation.js";
import { resolveCliqClient } from "./src/runtime-api.js";
import {
  CLIQ_MULTIPART_ENVELOPE_BYTES,
  CLIQ_MULTIPART_OVERSIZE_HEADROOM_BYTES,
} from "./src/media-limits.js";
import {
  buildCliqProbeResponse,
  parseCliqProbePayload,
} from "./src/webhook-probe.js";
import { recordCliqActivity } from "./src/activity.js";
import { resolveCliqDetachedWebhookWork } from "./src/detached-dispatch.js";
import {
  admitCliqEvent,
  configureCliqIngress,
  getCliqIngressMonitorRegistry,
  setCliqIngressDeliveryCallback,
} from "./src/ingress-runtime.js";
import {
  createCliqHandlerScriptReader,
  type CliqHandlerScriptRecord,
} from "./src/handler-consistency.js";
import {
  CLIQ_ROUTE_HEADER,
  CLIQ_ROUTE_HEADER_VALUE,
} from "./src/webhook-route-check.js";
import {
  createCliqInboundDebouncer,
  resolveCliqInboundDebounceMs,
  shouldDebounceCliqInbound,
} from "./src/inbound-debounce.js";
import { warnCliqHandlerSchemaCompatibility } from "./src/handler-schema.js";
import { recordCliqInboundIdObservation } from "./src/inbound-id-store.js";
import {
  captureCliqRedactedPayload,
  rememberCliqCapturePathForMessage,
} from "./src/inbound-payload-capture.js";

function readConfiguredCliqWebhookUrl(config: OpenClawConfig): string | undefined {
  const channels = (config as unknown as { channels?: Record<string, unknown> }).channels;
  const section = channels?.cliq;
  if (!section || typeof section !== "object") return undefined;
  const value = (section as Record<string, unknown>).publicWebhookUrl;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Per-IP fixed-window limiter for *failed* webhook authentications. Legit
 * Cliq delivery (which passes the secret check) never touches this — only
 * the 401 path records a hit — so this cannot throttle real traffic. Reset
 * only happens on process restart; the window is short (60s) so the bucket
 * memory is bounded by distinct attacker IPs within one window.
 */
let failAuthLimiter: FailedAuthRateLimiter | null = null;
function getFailAuthLimiter(): FailedAuthRateLimiter {
  if (!failAuthLimiter) failAuthLimiter = createFailedAuthRateLimiter();
  return failAuthLimiter;
}

export default defineChannelPluginEntry({
  id: "cliq",
  name: "Zoho Cliq",
  description:
    "Native Zoho Cliq channel for OpenClaw — reply to DMs and channel @mentions as a bot, with streaming previews, cards, and message actions.",
  plugin: cliqPlugin,
  registerCliMetadata(api) {
    api.registerCli(
      ({ program }) => {
        const cliq = program.command("cliq").description("Zoho Cliq channel management");
        cliq
          .command("webhook-preflight")
          .description(
            "Verify the public HTTPS webhook (DNS, TLS, proxy, route, secret) without dispatching an agent turn",
          )
          .argument("<url>", "Public webhook URL, e.g. https://host.example.com/cliq/webhook")
          .option("--secret <secret>", "Webhook shared secret (defaults to channels.cliq.webhookSecret)")
          .option("--no-write", "Do not record the result in channels.cliq verification status")
          .option("--user-agent <userAgent>", "User-Agent the preflight identifies itself with to the edge")
          .option("--json", "Emit the machine-readable report")
          .action(async (
            url: string,
            opts: { secret?: string; write?: boolean; userAgent?: string; json?: boolean },
          ) => {
            const { runCliqWebhookPreflightCommand } = await import(
              "./src/webhook-preflight-command.js"
            );
            let secret = opts.secret;
            let foreignSecret = false;
            let readHandlers: (() => Promise<CliqHandlerScriptRecord[]>) | undefined;
            if (!secret) {
              try {
                const account = resolveCliqConfig(api.config as OpenClawConfig, null);
                secret = account.webhookSecret;
                const client = resolveCliqClient(account);
                readHandlers = createCliqHandlerScriptReader({
                  account,
                  readHandlerScript: (handlerType, botId) =>
                    client.readBotHandlerScript(handlerType, botId),
                  listBots: (maxItems) => client.listBots(maxItems),
                }) ?? undefined;
              } catch {
                secret = undefined;
              }
            } else {
              // A run with --secret proves an endpoint reachable, but not that
              // this install's configured secret works — never record it.
              foreignSecret = true;
            }
            const code = await runCliqWebhookPreflightCommand({
              url,
              secret,
              configuredUrl: readConfiguredCliqWebhookUrl(api.config as OpenClawConfig),
              foreignSecret,
              write: opts.write,
              userAgent: opts.userAgent,
              json: opts.json,
              readHandlers,
            });
            process.exitCode = code;
          });
        cliq
          .command("webhook-route")
          .description(
            "Check whether the running gateway registered /cliq/webhook (the trustworthy answer that `plugins inspect --runtime` httpRoutes cannot give)",
          )
          .option(
            "--url <url>",
            "Webhook URL to query (defaults to the local gateway route)",
          )
          .option("--port <port>", "Gateway port when no --url is given", "18789")
          .option("--json", "Emit the machine-readable report")
          .action(async (opts: { url?: string; port?: string; json?: boolean }) => {
            const { runCliqWebhookRouteCommand } = await import(
              "./src/webhook-route-command.js"
            );
            const code = await runCliqWebhookRouteCommand({
              url: opts.url,
              port: opts.port === undefined ? undefined : Number(opts.port),
              json: opts.json,
            });
            process.exitCode = code;
          });
        cliq
          .command("doctor")
          .description(
            "Run the staged Cliq diagnostic pipeline (config, runtime, OAuth, capabilities, bot/handlers, public webhook, discovery)",
          )
          .option("--account <accountId>", "Cliq account id (defaults to the single-account config)")
          .option("--outbound-test", "Send one clearly labeled test message after explicit confirmation")
          .option(
            "--delete-test",
            "After the consented outbound test, delete only that freshly sent message to prove delete support",
          )
          .option("--target <target>", "Target user id (dm) or channel unique name (group)")
          .option("--kind <kind>", "Target kind: dm or group")
          .option("--confirm", "Confirm that a diagnostic message may be sent")
          .option(
            "--adopt-handler-url",
            "Store the verified Zoho handler URL as channels.cliq.publicWebhookUrl after a passing preflight",
          )
          .option("--json", "Emit the stable machine-readable report")
          .action(
            async (opts: {
              account?: string;
              outboundTest?: boolean;
              deleteTest?: boolean;
              target?: string;
              kind?: string;
              confirm?: boolean;
              json?: boolean;
              adoptHandlerUrl?: boolean;
            }) => {
              const { runCliqDoctorCommand } = await import("./src/doctor-command.js");
              const code = await runCliqDoctorCommand({
                cfg: api.config as OpenClawConfig,
                accountId: opts.account,
                outboundTest: opts.outboundTest,
                deleteTest: opts.deleteTest,
                target: opts.target,
                kind: opts.kind,
                confirm: opts.confirm,
                json: opts.json,
                adoptHandlerUrl: opts.adoptHandlerUrl,
              });
              process.exitCode = code;
            },
          );
        cliq
          .command("provision")
          .description(
            "Provision the Cliq config, bot, and handlers without prompts; inspects and prints a redacted plan unless --yes is given",
          )
          .option("--account <accountId>", "Cliq account id (defaults to the single-account config)")
          .option("--client-id <clientId>", `OAuth client id (or $${"CLIQ_CLIENT_ID"})`)
          .option("--bot-id <botId>", "Bot unique name used by runtime message paths")
          .option("--bot-name <botName>", "Bot display name used for @mention stripping")
          .option("--data-center <id>", "Zoho data center id (defaults to the configured or EU default)")
          .option("--public-webhook-url <url>", "Public HTTPS webhook URL Zoho posts to")
          .option("--create-bot", "Create the bot (POST /api/v3/bots) and set channel_participation if it does not exist yet")
          .option("--handlers", "Also inspect and provision the Message, Mention, and Participation handlers (creates an absent bot too)")
          .option("--yes", "Apply the plan; without it the command stays read-only and exits non-zero")
          .action(async (opts: {
            account?: string;
            clientId?: string;
            botId?: string;
            botName?: string;
            dataCenter?: string;
            publicWebhookUrl?: string;
            createBot?: boolean;
            handlers?: boolean;
            yes?: boolean;
          }) => {
            const { runCliqProvisionCommand } = await import("./src/provision-command.js");
            const code = await runCliqProvisionCommand({
              cfg: api.config as OpenClawConfig,
              accountId: opts.account,
              clientId: opts.clientId,
              botId: opts.botId,
              botName: opts.botName,
              dataCenter: opts.dataCenter,
              publicWebhookUrl: opts.publicWebhookUrl,
              createBot: opts.createBot,
              provisionHandlers: opts.handlers,
              yes: opts.yes,
            });
            process.exitCode = code;
          });
        cliq
          .command("print-handlers")
          .description(
            "Print the canonical Message and Mention Deluge handlers for the manual console-paste path",
          )
          .option("--webhook-url <url>", "Public webhook URL (defaults to channels.cliq.publicWebhookUrl)")
          .option(
            "--webhook-secret <secret>",
            "Embed this secret instead of the <webhookSecret> placeholder; the configured secret is never printed implicitly",
          )
          .option("--json", "Emit both scripts as JSON")
          .action(async (opts: { webhookUrl?: string; webhookSecret?: string; json?: boolean }) => {
            const { runCliqPrintHandlersCommand } = await import(
              "./src/print-handlers-command.js"
            );
            process.exitCode = runCliqPrintHandlersCommand({
              cfg: api.config as OpenClawConfig,
              webhookUrl: opts.webhookUrl,
              webhookSecret: opts.webhookSecret,
              json: opts.json,
            });
          });
        cliq
          .command("oauth-exchange")
          .description(
            "Exchange a self-client authorization code for a refresh token and store it without printing it",
          )
          .option("--account <accountId>", "Cliq account id (defaults to the single-account config)")
          .option("--client-id <clientId>", "OAuth client id (defaults to the configured value)")
          .option(
            "--code <code>",
            `Authorization code; prefer $${"OPENCLAW_CLIQ_AUTH_CODE"} so it stays out of shell history`,
          )
          .option("--check", "Verify the already-configured refresh token instead of exchanging a code")
          .action(async (opts: {
            account?: string;
            clientId?: string;
            code?: string;
            check?: boolean;
          }) => {
            const { runCliqOAuthExchangeCommand } = await import(
              "./src/oauth-exchange-command.js"
            );
            const code = await runCliqOAuthExchangeCommand({
              cfg: api.config as OpenClawConfig,
              accountId: opts.account,
              clientId: opts.clientId,
              clientSecret: process.env.CLIQ_CLIENT_SECRET,
              code: opts.code,
              check: opts.check,
            });
            process.exitCode = code;
          });
      },
      {
        descriptors: [
          {
            name: "cliq",
            description: "Zoho Cliq channel management",
            hasSubcommands: true,
          },
        ],
      },
    );
  },
  registerFull(api) {
    // Route outbound Cliq send logs (OAuth token fetch, bot-message POST,
    // HTTP status, errors) to the gateway logger so the outbound hop is
    // diagnosable. The registry threads this into every CliqClient it
    // creates; the outbound sendText / inbound deliver paths resolve their
    // client through the registry, so all sends flow through this sink.
    getCliqClientRegistry().setLogger(api.logger);
    setCliqDefaultLogger(api.logger);
    // Durable Core ingress (issue #261): bind the account-keyed monitor
    // registry to this process's runtime so the webhook route and the
    // gateway lifecycle share one instance. Unavailable installs keep the
    // pre-queue path with one actionable diagnostic.
    configureCliqIngress({
      runtime: (api as unknown as { runtime: CliqRuntime }).runtime,
      config: () => api.config as OpenClawConfig,
      logger: api.logger,
    });
    // Pre-queue DM debouncer (issue #388): honors
    // `messages.inbound.byChannel.cliq` on blocking `after_dispatch` and
    // pre-queue fallback paths as well. Durable-ingress paths debounce inside
    // `CliqIngressMonitorRegistry` (after SQLite admission, before dispatch).
    const preQueueDebouncer = createCliqInboundDebouncer({
      resolveDebounceMs: () =>
        resolveCliqInboundDebounceMs(api.config as OpenClawConfig),
      dispatchBatch: async ({ accountId, account: liveAccount, merged }) => {
        const ingress = getCliqIngressMonitorRegistry();
        await dispatchCliqInbound({
          runtime: (api as unknown as { runtime: CliqRuntime }).runtime,
          cfg: api.config as OpenClawConfig,
          account: liveAccount,
          parsed: merged,
          onError: (err, info) => {
            if (isCliqHistoryReadErrorKind(info.kind)) {
              api.logger.warn?.(
                formatCliqHistoryReadFailure(err, {
                  kind: info.kind,
                  chatType: merged.isGroup ? "group" : "dm",
                }),
              );
              return;
            }
            api.logger.error?.(formatCliqDeliveryFailure(err, info));
          },
          accountAbortSignal: ingress.getAccountAbortSignal(accountId),
        });
      },
      onDuplicateSkipped: (item) => {
        api.logger.warn?.(
          formatCliqInboundSkip({
            reason: "duplicate",
            messageId: item.parsed.messageId,
            senderId: item.parsed.senderId,
            detail: "already_dispatched",
          }),
        );
      },
    });
    // Delivery seam used by the monitor's drain when it claims a queued
    // event: dispatch through the existing pipeline with the Core
    // turn-adoption lifecycle bound into the reply options, so the durable
    // claim completes exactly when the turn is durably adopted.
    setCliqIngressDeliveryCallback(async (
      raw: { parsed: ParsedCliqInbound; accountId: string; receivedAt: number },
      turnAdoptionLifecycle: CliqTurnAdoptionLifecycle,
      accountAbortSignal?: AbortSignal,
    ) => {
      try {
        // Re-resolve the account at dispatch time so a config edit between
        // admission and delivery is picked up.
        const liveAccount = resolveCliqConfig(
          api.config as OpenClawConfig,
          raw.accountId === CLIQ_DEFAULT_ACCOUNT_ID ? null : raw.accountId,
        );
        await dispatchCliqInbound({
          runtime: (api as unknown as { runtime: CliqRuntime }).runtime,
          cfg: api.config as OpenClawConfig,
          account: liveAccount,
          parsed: raw.parsed,
          onError: (err, info) => {
            if (isCliqHistoryReadErrorKind(info.kind)) {
              api.logger.warn?.(
                formatCliqHistoryReadFailure(err, {
                  kind: info.kind,
                  chatType: raw.parsed.isGroup ? "group" : "dm",
                }),
              );
              return;
            }
            api.logger.error?.(formatCliqDeliveryFailure(err, info));
          },
          turnAdoptionLifecycle,
          accountAbortSignal,
        });
        return { kind: "completed" } as const;
      } catch (err) {
        // Reported to the Core monitor as retryable: the Core drain's
        // bounded retry / dead-letter policy owns replays (no Cliq-local
        // retry counter, issue #261).
        if (isCliqSessionConflictError(err)) {
          api.logger.warn?.(
            `[cliq] inbound dispatch conflicted (session init) — letting the Core queue retry the claim: ${String(err)}`,
          );
        }
        return { kind: "failed", error: err } as const;
      }
    });
    // Contribute Cliq-specific findings to `openclaw security audit`:
    // missing webhook secret (critical), wildcard allowFrom (critical), open
    // DM policy (warn), and plaintext secret storage (warn). The collector
    // is pure (config reads only) and never throws.
    api.registerSecurityAuditCollector(cliqSecurityAuditCollector);
    api.registerHttpRoute({
      path: "/cliq/webhook",
      auth: "plugin",
      handler: async (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.setHeader("Allow", "POST");
          // Route signature: lets `openclaw cliq webhook-route` distinguish
          // THIS route's 405 from an unrelated service that also rejects GET.
          res.setHeader(CLIQ_ROUTE_HEADER, CLIQ_ROUTE_HEADER_VALUE);
          res.end("Method Not Allowed");
          return true;
        }

        const cfg: OpenClawConfig = api.config;
        let account;
        try {
          account = resolveCliqConfig(cfg, null);
        } catch (err) {
          api.logger.error?.(
            `[cliq] webhook received but channel is not configured: ${String(err)}`,
          );
          res.statusCode = 503;
          res.end("cliq not configured");
          return true;
        }

        if (account.enabled === false) {
          api.logger.warn?.(
            "[cliq] webhook received but channels.cliq.enabled is false — inbound is disabled",
          );
          res.statusCode = 503;
          res.end("cliq channel disabled");
          return true;
        }

        if (!account.webhookSecret) {
          api.logger.error?.(
            "[cliq] webhook rejected because webhookSecret is not configured",
          );
          res.statusCode = 503;
          res.setHeader("Connection", "close");
          res.end("cliq webhook secret not configured");
          return true;
        }

        if (!verifyWebhookSecret(req, account.webhookSecret)) {
          rejectUnauthedWebhook({
            req,
            res,
            limiter: getFailAuthLimiter(),
            logger: api.logger,
          });
          return true;
        }

        const body = await readCliqWebhookBody(req, undefined, {
          multipartMaxBytes: account.media
            ? account.media.maxInboundBytes
              + CLIQ_MULTIPART_OVERSIZE_HEADROOM_BYTES
              + CLIQ_MULTIPART_ENVELOPE_BYTES
            : undefined,
        });
        if (!body.ok) {
          // Issue #224: this branch used to be the last silent drop on the
          // inbound path. An authenticated POST whose body is empty or
          // unparseable left NO trace at all, so "Zoho posted something we
          // could not read" was indistinguishable from "Zoho never called
          // us" — the exact ambiguity that cost days on a live incident.
          // Log the reason and the byte length only; never the body.
          api.logger.warn?.(
            formatCliqInboundSkip({
              reason: "empty_body",
              detail: `${body.error ?? "invalid payload"}; content-length=${
                req.headers?.["content-length"] ?? "<unset>"
              }`,
            }),
          );
          res.statusCode = body.error === "payload too large" ? 413 : 400;
          res.end(body.error ?? "invalid payload");
          return true;
        }

        if (body.repaired) {
          // Issue #223/#227: the body was structurally valid but its message
          // value was not JSON-escaped by Deluge's `toString()`. Repair is
          // value-free bookkeeping — dispatch proceeds normally below.
          api.logger.debug?.(
            "[cliq] inbound body repaired (unescaped Deluge message value)",
          );
        }

        const probe = parseCliqProbePayload(body.value);
        if (probe) {
          // Dedicated public-preflight protocol (issue #96). This branch must
          // stay immediately after JSON parsing and BEFORE welcome/message
          // parsing, dedupe, session creation, and inbound dispatch. A healthy
          // authenticated probe therefore proves that DNS, TLS, the reverse
          // proxy/tunnel, this route, and the shared-secret check all work,
          // without creating an agent turn or a user-visible Cliq message.
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(
            JSON.stringify(
              buildCliqProbeResponse({ nonce: probe.nonce, botId: account.botId }),
            ),
          );
          return true;
        }

        // Welcome-on-subscribe (issue #52): the Cliq Welcome Handler forwards a
        // subscribe event with `handler: "welcome"` (or `"subscribe"`) and no
        // message body. The regular parser rejects no-text payloads, so we
        // detect + route the welcome event BEFORE the message path. When
        // `welcome.enabled` is set, the bot posts a configurable greeting DM
        // to the subscriber (honoring `dmPolicy` / `allowFrom`); the event is
        // always acknowledged so Cliq does not redeliver it. A redelivery of
        // the same subscribe event is deduped by the synthetic
        // `welcome:<userId>` message id so the user is not greeted twice.
        if (isCliqWelcomePayload(body.value)) {
          const welcome = parseCliqWelcomePayload(body.value);
          if (!welcome) {
            res.statusCode = 400;
            res.end("invalid welcome payload");
            return true;
          }
          const claim = await claimCliqMessage(
            buildCliqWelcomeInbound(welcome),
            account,
          );
          if (claim && claim.kind !== "claimed") {
            // Issue #232: a replayed subscribe event used to be debug-only, so
            // "already greeted" looked identical to "nothing arrived".
            api.logger.warn?.(
              formatCliqInboundSkip({
                reason: "welcome_skipped",
                senderId: welcome.senderId,
                detail: claim.kind,
              }),
            );
            res.statusCode = 200;
            res.end("ok");
            return true;
          }
          try {
            await handleCliqWelcome({
              account,
              welcome,
              client: resolveCliqClient(account),
              onError: (err, info) => {
                api.logger.error?.(
                  formatCliqDeliveryFailure(err, info),
                );
              },
            });
            void commitCliqMessage(claim?.key ?? null);
          } catch (err) {
            releaseCliqMessage(claim?.key ?? null, err);
            api.logger.error?.(
              `[cliq] welcome greeting to ${welcome.senderId} failed: ${String(err)}`,
            );
          }
          res.statusCode = 200;
          res.end("ok");
          return true;
        }

        // Non-message participation events (issue #279):
        // When Zoho fires the participation_handler for control events like
        // "bot_added", "bot_removed", or "message_deleted", acknowledge
        // immediately with 200 OK so Zoho does not re-try.
        if (isCliqParticipationPayload(body.value) && !isCliqParticipationMessage(body.value)) {
          res.statusCode = 200;
          res.end("ok");
          return true;
        }

        const parsed = parseCliqWebhookPayload(body.value);
        if (!parsed) {
          // Issue #224: a rejected payload used to leave no trace, so a
          // dropped forward looked identical to "Zoho never called us".
          // Log key names only — never values, never secrets.
          api.logger.warn?.(
            formatCliqInboundSkip({
              reason: "parser_rejected",
              detail: describeCliqPayloadRejection(body.value),
            }),
          );
          res.statusCode = 400;
          res.end("invalid payload");
          return true;
        }

        // Generated v3 Message handlers forward Deluge FILE objects as
        // multipart parts. Keep their bytes outside the JSON parser, then add
        // the normalized descriptors to this single admitted turn.
        if (body.attachments?.length) {
          const byName = new Map(
            body.attachments
              .filter((attachment) => attachment.fileName)
              .map((attachment) => [attachment.fileName!, attachment]),
          );
          parsed.attachments = parsed.attachments.map((attachment) => {
            const multipart = attachment.fileName ? byName.get(attachment.fileName) : undefined;
            if (!multipart) return attachment;
            return {
              ...attachment,
              ...multipart,
              fileId: multipart.fileId ?? attachment.fileId,
              downloadUrl: multipart.downloadUrl ?? attachment.downloadUrl,
              mimeType:
                multipart.mimeType && multipart.mimeType !== "application/octet-stream"
                  ? multipart.mimeType
                  : (attachment.mimeType ?? multipart.mimeType),
              caption: multipart.caption ?? attachment.caption,
              fileName: attachment.fileName,
            };
          });
          const existingNames = new Set(
            parsed.attachments.map((attachment) => attachment.fileName).filter(Boolean),
          );
          parsed.attachments.push(
            ...body.attachments.filter(
              (attachment) => !attachment.fileName || !existingNames.has(attachment.fileName),
            ),
          );
        }

        // One redacted debug line per inbound event naming which native id
        // source resolved (field name or "none") without logging any id value
        // or message content (issue #390). Also persist coarse transition-only
        // stats so `openclaw cliq doctor` can report whether a native id was seen.
        const safeHandler =
          parsed.handler && /^[a-z0-9_-]{1,32}$/i.test(parsed.handler)
            ? parsed.handler
            : "unknown";
        const idSource = parsed.nativeMessageIdSource ?? "none";
        api.logger.debug?.(
          `[cliq] inbound id source: source=${idSource} hasNativeId=${Boolean(parsed.nativeMessageId)} handler=${safeHandler} chatType=${parsed.isGroup ? "group" : "dm"} schema=${parsed.handlerSchema ?? "missing"}`,
        );
        recordCliqInboundIdObservation({
          accountId: account.accountId,
          source: idSource,
        });
        const captureResult = captureCliqRedactedPayload({
          config: account.debugCapturePayloads,
          accountId: account.accountId,
          payload: body.value,
          handler: safeHandler,
          handlerSchema: parsed.handlerSchemaVersion ?? parsed.handlerSchema,
          nativeMessageIdSource: idSource,
          repaired: body.repaired,
        });
        if (captureResult.captured && idSource === "none") {
          rememberCliqCapturePathForMessage({
            accountId: account.accountId,
            messageId: parsed.messageId,
            path: captureResult.path,
          });
        }
        if (captureResult.captured && captureResult.autoDisabled) {
          api.logger.warn?.(
            `[cliq] debugCapturePayloads reached maxEvents=${captureResult.maxEvents} and auto-disabled; remove channels.cliq.debugCapturePayloads from config`,
          );
        }

        // A Zoho handler is separately stored code: an older handler must
        // remain able to deliver its ordinary text, but its contract lag must
        // be visible without logging any script or payload values. The helper
        // emits at most once per observed schema version for this process.
        warnCliqHandlerSchemaCompatibility(
          parsed.handlerSchemaVersion,
          api.logger.warn,
        );

        // Resolve bot identity with the existing, evidence-backed matching
        // helper. Cliq does not expose an `is_bot` field, so this is limited
        // to configured `botId`, `botName`, and `selfSenderIds`; it never
        // infers bot authorship from a sender shape or name.
        const selfMatch = isCliqSelfMessage(parsed, account);

        // Issue #283: a known bot sender is a hard pre-dispatch drop for DMs
        // and every group turn that lacks an explicit @mention. This prevents
        // a configured second bot from waking us on participation events or
        // reply chains and starting a ping-pong loop. Only an explicit
        // @mention remains an intentional bot-to-bot request.
        // A bot listed in selfSenderIds is dropped unless the message
        // explicitly addresses THIS bot (mention of our id/name, this bot's
        // Mention handler, or a form/button response). A mention of any
        // OTHER bot must not revive the drop (#285).
        if (
          selfMatch.self &&
          (!parsed.isGroup || !isCliqExplicitBotMention(parsed, account))
        ) {
          // Issue #232: promoted from debug. The matched *field name* is a
          // stable qualifier; the matched value is user-controlled content
          // (a display name or email) and must not reach a default-level log.
          api.logger.warn?.(
            formatCliqInboundSkip({
              reason: "self",
              messageId: parsed.messageId,
              senderId: parsed.senderId,
              detail: `matched_field=${selfMatch.matchedField}`,
            }),
          );
          res.statusCode = 200;
          res.end("ok");
          return true;
        }

        // Form-driven pairing approval: an approval-card button click
        // arrives as an inbound message carrying a pairing sentinel
        // (`__cliq_pairing_approve__ <code>` / `__cliq_pairing_deny__
        // <code>`). Short-circuit the dispatch path BEFORE the mention /
        // admission gates — the owner clicking the card may not themselves
        // be on the allowlist, and this is a control message, not an agent
        // turn (no LLM call).
        //
        // Cliq button clicks carry no proof of who clicked, so the handler
        // verifies the inbound sender against `pairing.notifyOwnerTarget`
        // before admitting or denying anything. When no owner target is
        // configured, the card is never posted, so a sentinel click is
        // rejected outright rather than dispatched — a sender must not be
        // able to smuggle a crafted sentinel into an agent turn.
        if (parsed.pairingAction) {
          const ownerTarget = account.pairing?.notifyOwnerTarget ?? null;
          try {
            await handleCliqPairingApprovalAction({
              account,
              action: parsed.pairingAction,
              actorId: parsed.senderId,
                onError: (err, info) => {
                  api.logger.error?.(
                    formatCliqDeliveryFailure(err, info),
                  );
                },
                onUnauthorized: (info) => {
                api.logger.warn?.(
                  `[cliq] pairing ${info.kind} rejected: sender ${info.actorId} is not the configured owner`,
                );
              },
            });
          } catch (err) {
            api.logger.error?.(
              `[cliq] pairing ${parsed.pairingAction.kind} failed: ${String(err)}`,
            );
          }
          if (!ownerTarget) {
            api.logger.warn?.(
              `[cliq] pairing ${parsed.pairingAction.kind} from ${parsed.senderId} rejected: no pairing.notifyOwnerTarget configured`,
            );
          }
          // Issue #232: a card click is a control message, never an agent
          // turn. Without this line the 200 looked like a lost message.
          api.logger.warn?.(
            formatCliqInboundSkip({
              reason: "pairing_action",
              messageId: parsed.messageId,
              senderId: parsed.senderId,
              detail: parsed.pairingAction.kind,
            }),
          );
          res.statusCode = 200;
          res.end("ok");
          return true;
        }

        const requireMention = parsed.isGroup
          ? (resolveCliqGroupRequireMention({
              cfg,
              groupId: parsed.channelUniqueName ?? parsed.channelId ?? parsed.chatId,
              groupChannel: parsed.channelName,
              accountId: account.accountId,
              senderId: parsed.senderId,
              senderName: parsed.senderName,
            }) ?? true)
          : false;

        const decision = resolveCliqMentionDecision(parsed, account, {
          requireMention,
          allowTextCommands: false,
        });
        if (decision.shouldSkip) {
          // Issue #232: group messages that do not address the bot were the
          // largest silent 200 path — no log at any level.
          api.logger.warn?.(
            formatCliqInboundSkip({
              reason: "not_mentioned",
              messageId: parsed.messageId,
              senderId: parsed.senderId,
            }),
          );
          res.statusCode = 200;
          res.end("ok");
          return true;
        }

        const runtime = (api as unknown as { runtime: CliqRuntime }).runtime;
        // Honor CLI approvals (`openclaw pairing approve cliq <code>`), which
        // land in the SDK allow-from store. Only DMs are gated by allowFrom,
        // so the read is skipped for group messages.
        let sdkAllowFrom: string[] = [];
        if (!parsed.isGroup) {
          try {
            sdkAllowFrom =
              (await runtime.channel.pairing?.readAllowFromStore?.({
                channel: "cliq",
                accountId: account.accountId ?? "",
              })) ?? [];
          } catch (err) {
            api.logger.warn?.(
              `[cliq] pairing allow-from store read failed: ${String(err)}`,
            );
          }
        }
         const admission = parsed.isGroup
           ? resolveCliqGroupAdmission(parsed, account)
           : resolveCliqDmAdmission(parsed, account, {
               sdkAllowFrom,
             });
        if (admission.decision === "deny") {
          // Issue #232: already default-visible, but reworded onto the shared
          // vocabulary so operators and doctor match one stable shape.
          api.logger.warn?.(
            formatCliqInboundSkip({
              reason: "not_admitted",
              messageId: parsed.messageId,
              senderId: parsed.senderId,
              detail: admission.reason,
            }),
          );
          res.statusCode = 200;
          res.end("ok");
          return true;
        }
        if (admission.decision === "pairing") {
          // Issue a pairing challenge for unknown senders under the `pairing`
          // DM policy: upsert a pending pairing request and, when a new
          // request is created, reply with the approval code + instructions.
          issueCliqPairingChallenge({
            runtime,
            account,
            parsed,
            onReplyError: (err) => {
              api.logger.error?.(
                `[cliq] pairing reply to ${parsed.senderId} failed: ${String(err)}`,
              );
            },
            onOwnerCardError: (err) => {
              api.logger.error?.(
                `[cliq] pairing approval card to owner failed: ${String(err)}`,
              );
            },
          }).catch((err) => {
            api.logger.error?.(
              `[cliq] pairing challenge for ${parsed.senderId} failed: ${String(err)}`,
            );
          });
          api.logger.warn?.(
            formatCliqInboundSkip({
              reason: "pairing",
              messageId: parsed.messageId,
              senderId: parsed.senderId,
              detail: admission.reason,
            }),
          );
          res.statusCode = 200;
          res.end("ok");
          return true;
        }

        const onInboundError = (err: unknown, info: { kind: string }) => {
          if (isCliqHistoryReadErrorKind(info.kind)) {
            api.logger.warn?.(
              formatCliqHistoryReadFailure(err, {
                kind: info.kind,
                chatType: parsed.isGroup ? "group" : "dm",
              }),
            );
            return;
          }
          api.logger.error?.(formatCliqDeliveryFailure(err, info));
        };
        const ingress = getCliqIngressMonitorRegistry();
        const ingressAccountId = account.accountId ?? CLIQ_DEFAULT_ACCOUNT_ID;

        // A bounded safety net for messages that existed in Cliq but never
        // became webhook turns. It is deliberately event-triggered by this
        // already-admitted live inbound (never a timer/polling loop), direct-DM
        // only, and opt-in. Existing native-id dedupe claims are acquired
        // before each recovered dispatch, so live and recovered paths cannot
        // double-run a tool turn. A history read failure only logs and leaves
        // this live webhook turn unchanged.
        const catchUpAfterLiveDispatch = async (viaQueue: boolean): Promise<void> => {
          if (
            parsed.handler === "catchup" ||
            parsed.isGroup ||
            !parsed.chatId ||
            !account.inboundCatchup?.enabled
          ) return;
          await withCliqInboundCatchupConversationLock({
            accountId: account.accountId,
            chatId: parsed.chatId,
            run: async () => {
          const client = resolveCliqClient(account);
          let cursor: string | undefined;
          try {
            cursor = readCliqInboundCatchupCursor({
              accountId: account.accountId,
              chatId: parsed.chatId,
            });
          } catch (err) {
            // No durable lower bound means no replay: the next live message can
            // retry after the operator repairs state storage. Never guess.
            onInboundError(err, { kind: "inbound-catchup-cursor-read" });
            return;
          }
          const inspected = await inspectCliqInboundCatchup({
            account,
            live: parsed,
            cursor,
            listChatMessages: (chatId, opts) => client.listChatMessages(chatId, opts),
            onError: onInboundError,
          });
          if (!inspected.attempted) return;
          if (inspected.reason === "history_fetch_failed") {
            api.logger.warn?.("[cliq] inbound catch-up unavailable: recent-history read failed; live inbound continued");
            return;
          }
          if (inspected.reason === "unanchored_live") {
            api.logger.warn?.("[cliq] inbound catch-up unavailable: live message was not safely anchored in the bounded history window");
            return;
          }
          let recovered = 0;
          for (const record of inspected.candidates) {
            const recoveredParsed = parseCliqHistoryMessage(record, parsed);
            if (!recoveredParsed) continue;
            if (viaQueue) {
              // Durable path: the queue tombstone is the replay source of
              // truth. An already-queued/processed candidate comes back
              // `duplicate` and is skipped; only a fresh admission counts
              // as recovered (the drain dispatches it).
              try {
                const candidateAdmission = await admitCliqEvent(
                  account.accountId ?? CLIQ_DEFAULT_ACCOUNT_ID,
                  recoveredParsed,
                );
                if (candidateAdmission.kind === "admitted") recovered++;
                if (
                  candidateAdmission.kind === "unavailable" ||
                  candidateAdmission.kind === "not_ready"
                ) {
                  // Durable surface went away mid-run: stop before the
                  // cursor moves so the next live inbound retries safely.
                  return;
                }
              } catch (err) {
                onInboundError(err, { kind: "inbound-catchup-admission" });
                return;
              }
              continue;
            }
            const recoveredClaim = await claimCliqMessage(recoveredParsed, account);
            if (!recoveredClaim || recoveredClaim.kind !== "claimed") continue;
            try {
              await dispatchCliqInbound({
                runtime,
                cfg,
                account,
                parsed: recoveredParsed,
                onError: onInboundError,
                client,
                accountAbortSignal: ingress.getAccountAbortSignal(ingressAccountId),
              });
              await commitCliqMessage(recoveredClaim.key);
              recovered++;
            } catch (err) {
              releaseCliqMessage(recoveredClaim.key, err);
              onInboundError(err, { kind: "inbound-catchup-dispatch" });
              return;
            }
          }
          if (inspected.advanceCursorTo) {
            try {
              recordCliqInboundCatchupCursor({
                accountId: account.accountId,
                chatId: parsed.chatId,
                cursor: inspected.advanceCursorTo,
              });
            } catch (err) {
              // A success without a durable cursor would be replayed next time;
              // log it, but never hide the already-completed live turn.
              onInboundError(err, { kind: "inbound-catchup-cursor-write" });
              return;
            }
          }
          if (recovered > 0) {
            // Content-free operational signal: message text, history records,
            // sender names/emails, and OAuth values never reach the log.
            api.logger.warn?.(`[cliq] inbound catch-up recovered ${recovered} bounded turn(s)`);
          }
            },
          });
        };

        // Durable admission before ack (issue #261): the default
        // `after_receive_record` policy (and its deprecated `immediate`
        // alias) records the parsed event in the Core ingress queue BEFORE
        // the HTTP 200 is written. The drain then dispatches through
        // `createChannelIngressMonitor` with the turn-adoption lifecycle
        // bound into the reply options, so a crash between ack and durable
        // turn adoption re-dispatches exactly once after restart.
        //
        // `after_dispatch` stays available as the explicit blocking
        // compatibility mode and skips this branch entirely. When the
        // install exposes no durable queue surface, the registry reports
        // `unavailable`, logs ONE actionable diagnostic, and the request
        // falls through to the pre-queue flow below — never a crash loop.
        if (account.ackPolicy !== "after_dispatch") {
          let admission: Awaited<ReturnType<typeof admitCliqEvent>>;
          try {
            admission = await admitCliqEvent(
              account.accountId ?? CLIQ_DEFAULT_ACCOUNT_ID,
              parsed,
            );
          } catch (err) {
            // Append failure: the event was NOT recorded, so it must never
            // be acknowledged — 503 makes Zoho redeliver instead.
            api.logger.error?.(
              `[cliq] durable ingress admission failed: ${String(err)}`,
            );
            res.statusCode = 503;
            res.end("ingress admission failed");
            return true;
          }
          if (admission.kind === "not_ready") {
            // Durable surface exists but the account lifecycle has not
            // started the monitor yet: fail closed with 503 rather than
            // falling back to unsafe ack-first dispatch.
            api.logger.warn?.(
              "[cliq] webhook received before the ingress monitor was ready (account lifecycle still starting) — answering 503 so Cliq redelivers",
            );
            res.statusCode = 503;
            res.setHeader("Retry-After", "5");
            res.end("ingress not ready");
            return true;
          }
          if (admission.kind === "admitted" || admission.kind === "duplicate") {
            if (admission.kind === "duplicate") {
              // Issue #232: a queue-tombstone hit is the durable replay guard.
              api.logger.warn?.(
                formatCliqInboundSkip({
                  reason: "duplicate",
                  messageId: parsed.messageId,
                  senderId: parsed.senderId,
                  detail: `queue_${admission.queueKind}`,
                }),
              );
            }
            // Liveness: record after the accept gates and a successful
            // durable admission (issue #98); queue duplicates stay out of
            // the traffic counters, matching the legacy dedupe path.
            if (admission.kind === "admitted") {
              recordCliqActivity({
                accountId: account.accountId,
                direction: "inbound",
              });
            }
            // Catch-up continuation must be reserved while the request is
            // still admitted (issue #122) — resolve before writing the 200.
            const runDetachedCatchup = await resolveCliqDetachedWebhookWork();
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ status: "received" }));
            const catchupWork = () => catchUpAfterLiveDispatch(true);
            void (runDetachedCatchup
              ? runDetachedCatchup(catchupWork)
              : catchupWork()
            ).catch((err) => onInboundError(err, { kind: "inbound-catchup" }));
            return true;
          }
          // `unavailable` → pre-queue fallback below. `ignored` → no stable
          // event identity: the in-memory content-derived claim protects it.
        }

        // Idempotency / de-dup: claim the message before dispatching so a
        // Cliq redelivery of an already-processed (or in-flight) `messageId`
        // is acknowledged without re-running the agent + side effects. On
        // successful dispatch we `commit` (record the tombstone); on a
        // retryable failure we `release` so the next redelivery can retry.
        // Kept for the explicit `after_dispatch` mode and the pre-queue /
        // no-stable-identity fallbacks only — the durable path above uses the
        // queue tombstones as the replay source of truth (issue #261).
        const claim = await claimCliqMessage(parsed, account);
        if (claim && claim.kind !== "claimed") {
          // Issue #232: a dedupe hit is the single most confusing silent 200 —
          // it is exactly what a lost message looks like from the Zoho side.
          api.logger.warn?.(
            formatCliqInboundSkip({
              reason: cliqDedupeSkipReason(claim.kind) ?? "duplicate",
              messageId: parsed.messageId,
              senderId: parsed.senderId,
            }),
          );
          res.statusCode = 200;
          res.end("ok");
          return true;
        }

        // Liveness: this is the only real inbound signal a webhook channel
        // has. Record after the accept gates (secret, self, mention,
        // admission, dedupe) so rejected or replayed deliveries do not look
        // like traffic, and before dispatch so a later agent/outbound
        // failure still shows that Cliq reached us (issue #98).
        recordCliqActivity({
          accountId: account.accountId,
          direction: "inbound",
        });

        // Durable-before-ack: by default await the inbound pipeline before
        // acknowledging Cliq so a crash mid-dispatch triggers redelivery
        // instead of a lost message. `ackPolicy: "immediate"` opts out
        // (legacy fire-and-forget) for setups whose Cliq/Deluge timeout is
        // tighter than the agent round-trip.
        //
        // Ack-first work must be detached from the request admission BEFORE
        // the 200 is written (issue #122): starting with `2026.8.1-beta.3`, the
        // continuation of an inherited, already-released admission is refused
        // as if the gateway were draining, so every post-ack turn died with
        // `GatewayDrainingError`. Resolve the helper first — it must be
        // invoked synchronously while the request is still admitted.
        // Pre-queue fallback only: a configured legacy `immediate` keeps its
        // ack-first behaviour on installs without the durable queue surface.
        const legacyImmediate = account.ackPolicyLegacyImmediate === true;
        const runDetached = legacyImmediate
          ? await resolveCliqDetachedWebhookWork()
          : null;

        let dispatchPromise: Promise<void> | undefined;
        const accountAbortSignal = ingress.getAccountAbortSignal(ingressAccountId);
        const debounceMs = preQueueDebouncer.getDebounceMs();
        const usePreQueueDebounce =
          (debounceMs > 0 && shouldDebounceCliqInbound(parsed, account)) ||
          preQueueDebouncer.hasPendingForKey(ingressAccountId, parsed);
        const dispatch = (): Promise<void> => {
          dispatchPromise ??= (async () => {
            if (preQueueDebouncer.isAlreadyDispatched(ingressAccountId, parsed)) {
              api.logger.warn?.(
                formatCliqInboundSkip({
                  reason: "duplicate",
                  messageId: parsed.messageId,
                  senderId: parsed.senderId,
                  detail: "already_dispatched",
                }),
              );
              void commitCliqMessage(claim?.key ?? null);
              return;
            }
            if (usePreQueueDebounce) {
              const runItem = {
                accountId: ingressAccountId,
                parsed,
                account,
                onCommitted: () => void commitCliqMessage(claim?.key ?? null),
                onFailed: (err: unknown) => releaseCliqMessage(claim?.key ?? null, err),
              };
              if (legacyImmediate) {
                await preQueueDebouncer.enqueue(runItem);
                return;
              }
              await preQueueDebouncer.enqueueAndWait(runItem);
              return;
            }
            try {
              await dispatchCliqInbound({
                runtime,
                cfg,
                account,
                parsed,
                onError: onInboundError,
                accountAbortSignal,
              });
              preQueueDebouncer.markDispatched(ingressAccountId, [parsed]);
              void commitCliqMessage(claim?.key ?? null);
            } catch (err) {
              releaseCliqMessage(claim?.key ?? null, err);
              throw err;
            }
          })();
          return dispatchPromise;
        };

        if (legacyImmediate) {
          // Reserve the independent admission root synchronously, while the
          // request is still admitted, and only then write the 200. Calling
          // it after `res.end` would be too late — that is the entire point
          // of the SDK contract. The dispatch is NOT awaited here: awaiting
          // would silently turn `immediate` into `after_dispatch` and
          // reintroduce the ~40 s Deluge timeout this policy exists to avoid.
          let detached: Promise<unknown>;
          try {
            detached = runDetached
              ? runDetached(async () => {
                  await dispatch();
                  await catchUpAfterLiveDispatch(false);
                })
              : dispatch().then(() => catchUpAfterLiveDispatch(false));
          } catch (err) {
            // A failing helper must never cost Cliq its acknowledgement: fall
            // back to the inherited chain (the pre-beta.3 behaviour).
            api.logger.warn?.(
              `[cliq] detached webhook work unavailable, dispatching on the inherited admission: ${String(err)}`,
            );
            detached = dispatch().then(() => catchUpAfterLiveDispatch(false));
          }
          detached.catch((err) => {
            // A "reply session initialization conflicted" error is transient
            // (a Cliq redelivery racing the first dispatch's session init).
            // Log at warn — not error — so operators don't panic; the dedupe
            // layer already serialized the redeliveries (issue #84 / #88).
            if (isCliqSessionConflictError(err)) {
              api.logger.warn?.(
                `[cliq] inbound dispatch conflicted (session init) — acking to stop retry: ${String(err)}`,
              );
              return;
            }
            api.logger.error?.(
              `[cliq] inbound dispatch failed: ${String(err)}`,
            );
          });
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ status: "received" }));
          return true;
        }

        try {
          await dispatch();
          await catchUpAfterLiveDispatch(false);
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ status: "received" }));
        } catch (err) {
          // A "reply session initialization conflicted" error is transient
          // (a Cliq redelivery racing the first dispatch's session init).
          // Ack 200 so Cliq stops retrying instead of 5xx → retry → same
          // conflict storm. The dedupe layer already serialized the
          // redeliveries; a genuine concurrent-turn conflict is rare and
          // best left to the SDK's own queue (issue #84).
          if (isCliqSessionConflictError(err)) {
            api.logger.warn?.(
              `[cliq] inbound dispatch conflicted (session init) — acking to stop retry: ${String(err)}`,
            );
            res.statusCode = 200;
            res.end("ok");
            return true;
          }
          api.logger.error?.(
            `[cliq] inbound dispatch failed: ${String(err)}`,
          );
          res.statusCode = 500;
          res.end("dispatch failed");
        }
        return true;
      },
    });
  },
});
