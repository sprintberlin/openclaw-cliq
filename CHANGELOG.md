# Changelog

All notable changes to `@sprintcx/openclaw-cliq` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each released version has a `## [X.Y.Z] - YYYY-MM-DD` heading; the ClawHub
publish workflow extracts the matching section as the release notes (see
[RELEASING.md](RELEASING.md)).

## [Unreleased]

## [0.8.2] - 2027-01-01

### Fixed

- Fetch agent-supplied outbound media URLs through the OpenClaw SSRF guard (`fetchWithSsrFGuard`). Loopback, private, link-local, and metadata addresses are refused, DNS is resolved once and the connection is pinned to the validated address, and every redirect hop is re-validated (at most 3 redirects, 30 s timeout). Non-2xx media responses now report only the HTTP status instead of echoing the remote body into the agent-visible error. No new config field or OAuth scope.


## [0.8.1] - 2027-01-01

### Fixed

- Bound the failed-auth webhook rate limiter and stop trusting attacker-controlled `x-forwarded-for` values. The limiter now drops expired windows and caps the number of tracked IP buckets, so a flood of distinct keys cannot grow gateway memory without bound. `x-forwarded-for` is honored only when the direct peer is a local proxy or tunnel and the forwarded value is a valid IP address. No new config field or OAuth scope.


## [0.8.0] - 2027-01-01

### Added

- Add `openclaw cliq provision --create-bot` and automatic `channel_participation` patching after bot creation ([#447](https://github.com/sprintberlin/openclaw-cliq/issues/447)). `CliqClient.updateBotChannelParticipation` sends `PATCH /api/v3/bots/<b-id>` with `["listen_message", "send_message", "auto_follow_thread"]` (`ZohoCliq.Bots.UPDATE`), and `provisionCliqBotAndHandlers` applies it right after `POST /api/v3/bots` (for `--create-bot`, `--handlers`, and `openclaw setup`), surfacing any `PATCH` failure in the plan evidence with a non-zero exit code. `--create-bot` also works without `--handlers` (and without `--public-webhook-url`). `openclaw cliq doctor` now prints `channel participation` in bot inspection evidence and points absent bots at `openclaw cliq provision --create-bot --handlers --yes` and the manual `POST` + `PATCH` contract. No new config field or OAuth scope.

### Fixed

- Stop `openclaw cliq doctor` from emitting stale `session.dmScope=per-channel-peer` and `channels.cliq.replyContextRecovery.enabled=true` remediation hints when other config warnings fire and those settings are already active ([#339](https://github.com/sprintberlin/openclaw-cliq/issues/339)). `buildConfigStage` now includes each hint only when the corresponding warning is actually emitted. No new config field or OAuth scope.

- Return exit code `1` from `openclaw cliq provision` when provisioning returns `plan.status: "blocked"` (such as a failed bot create or derived `unique_name` mismatch), and include `apply: { ok: false, applied: false, results: [] }` on those blocked results instead of exiting `0` ([#447](https://github.com/sprintberlin/openclaw-cliq/issues/447)).

- Document first-time setup gotchas across `README.md`, `skills/cliq/references/setup-and-provisioning.md`, `skills/cliq/references/bot-avatar.md`, and `docs/setup/provisioning-api-contract.md` ([#447](https://github.com/sprintberlin/openclaw-cliq/issues/447)): per-key `openclaw config set channels.cliq.<key>` fails on a fresh host because `clientId`, `clientSecret`, and `botId` are required together (use `openclaw cliq provision` or one-shot `openclaw config set channels.cliq '<json>' --strict-json`); `clientId` and `botId` are plain strings, not SecretRefs (only `clientSecret`, `webhookSecret`, and `refreshToken` accept SecretRefs); `POST /api/v3/bots` rejects `type` as `extra_key_found`; and `PATCH /api/v3/bots/<b-id>` bot avatar payloads over 3,000,000 characters fail with `input_maxlength_reached` (1024 px PNG can exceed the cap; 512 px works). No new config field or OAuth scope.

- Stop `openclaw cliq doctor` from showing the misleading `Grant and re-consent ZohoCliq.Bots.READ` remediation when a readable bot has narrower visibility (`personal` or `team`) ([#443](https://github.com/sprintberlin/openclaw-cliq/issues/443)). `toCliqDoctorBotInspection` now emits dedicated visibility remediation (change the bot's visibility to `organization` under Bots & Tools in Zoho Cliq and rerun `openclaw cliq doctor` to read it back) without re-consent text, emits the `Bots.READ` re-consent text only when a bot facet is `unknown` or `handlerConsistency.status === "skipped"` (and handlers are not simply unprovisioned), and keeps separate remediations independent so co-occurring warnings (such as uncovered reply/forward fields, unprovisioned handlers, or a forbidden subscriber list) are all surfaced. No new config field or OAuth scope.

- Enforce a bounded byte limit while fetching outbound HTTP media in `loadCliqMediaAttachment` instead of buffering the full response with `res.arrayBuffer()` / `res.text()` ([#441](https://github.com/sprintberlin/openclaw-cliq/issues/441)). `loadCliqMediaAttachment` now accepts `maxBytes` (defaulting to `DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES`, 20 MiB), validates it before fetching, rejects malformed or excessive `Content-Length` headers before reading, streams and cancels overflowing responses immediately via `readResponseBytesWithLimit`, and caps non-2xx error-body reads at 8 KiB via `readResponseTextPrefixWithLimit` (UTF-8 boundary-safe, marked `…(truncated)` when cut). Outbound call sites in `src/channel.ts`, `src/live-edit.ts`, and `src/message-actions.ts` pass `maxBytes` explicitly, and outbound limit errors report the outbound limit instead of `channels.cliq.media.maxInboundMb`. No new config field or OAuth scope.

- Enforce the configured inbound attachment byte limit (`channels.cliq.media.maxInboundMb`, default 20 MiB) while downloading in `CliqClient.downloadAttachment` / `downloadAttachmentUrl` instead of buffering the full response first ([#439](https://github.com/sprintberlin/openclaw-cliq/issues/439)). `prepareInboundMedia` now passes `{ maxBytes }` into the downloader, malformed or excessive `Content-Length` headers cancel the body before reading, chunked or under-reported responses stream and cancel as soon as cumulative bytes exceed the limit, and non-2xx error-body reads are capped at 8 KiB (UTF-8 boundary-safe, marked `…(truncated)` when cut). Oversized downloads still report `inbound-media-too-large` with the filename and limit and leave the rest of the turn unaffected. No new config field or OAuth scope.

### Changed

- Remove the mandatory GitHub issue-filing rule ("Issue Rule", "No issue, no done", "File anyway") and embedded `gh issue create` command from the bundled companion skill (`skills/cliq/SKILL.md`) ([#440](https://github.com/sprintberlin/openclaw-cliq/issues/440)). Issue filing is now optional, defaults to a local redacted draft, and requires explicit approval of the destination, title, and body before any external write; the existing redaction rules are kept as optional report-drafting guidance. Aligned the README companion-skill summary with the updated workflow and updated `src/skill-packaging.test.ts` to lock out mandatory issue-filing text across `SKILL.md` and `skills/cliq/references/`. No runtime behavior, config field, or OAuth scope changed.

## [0.7.0] - 2026-12-30

### Fixed

- Rotate the active progress draft below a message steered or queued as a follow-up into a running turn in `streaming.mode: "progress"` ([#432](https://github.com/sprintberlin/openclaw-cliq/issues/432)). When Core admits an overlapping inbound turn as `deferredToActiveRun: "steer" | "followup"`, `beginCliqActiveConversationTurn` signals only active peer turns on the same `(accountId, sessionKey, target)` lane (leaving other conversations unaffected and never leaking past turn exit). On the next progress update, any pending throttled edit on the old draft is aborted, a new draft message is sent first below the user's message while respecting `streaming.minEditIntervalMs` (`flush` bypasses the wait) and 429 backoff, and only then is the previous draft (or untouched thinking placeholder) retired via delete with `" "` edit fallback (logging the redacted `progress draft unretired` warn if both fail) — matching Core/Telegram/Slack deferred retirement so a failed send or arriving final reply never deletes the active bubble prematurely. Final replies follow `streaming.finalDelivery` (`"edit"` or `"new"`) on the active draft. No new config field or OAuth scope.

- `openclaw cliq provision` now resolves secrets that are already configured as SecretRefs (or `$ENV` shorthands) the same way the gateway and `openclaw cliq doctor` do, so the read-only plan works on an existing installation without exporting `CLIQ_*` variables ([#429](https://github.com/sprintberlin/openclaw-cliq/issues/429)). A configured SecretRef outranks the generic `CLIQ_*` environment variables, and with `--yes` it keeps its stored form — including a custom env id such as `PPS_CLIQ_CLIENT_SECRET` — instead of being rewritten to the canonical `CLIQ_*` names; a newly supplied `CLIQ_*` value is still converted to the canonical env-backed SecretRef. Only env-backed and plaintext refs resolve; a ref that does not resolve (missing env var, file/exec source) falls back to the `CLIQ_*` environment value and is rewritten to the canonical SecretRef on `--yes`.


### Added

- Document the automatic ack reactions (eyes on a fresh turn, hourglass on a message arriving while a turn is active) in the bundled Cliq skill, including the scope fix for DMs: OpenClaw's global `messages.ackReactionScope` default `group-mentions` skips DMs, so set `channels.cliq.ackReactionScope: "direct"` (Cliq-only) or `messages.ackReactionScope: "all"`. No runtime behavior, config field, or OAuth scope changed.
- Document the single-bot topic-channel setup in the bundled Cliq skill: channel membership, `channel_participation`, `participation_handler`, channel-specific `requireMention: false` (merged, existing `groupPolicy` kept), and `ownSenderIds` / `selfSenderIds` loop protection. Link the procedure from the bot setup steps in the README. No runtime behavior, config field, or OAuth scope changed.

- Clarify the `participation_handler` verification trap across `skills/cliq/SKILL.md`, `README.md`, and `docs/setup/running-multiple-agents.md` ([#421](https://github.com/sprintberlin/openclaw-cliq/issues/421)): Zoho does not trigger `participation_handler` for REST API- or MCP-posted channel messages (including user-context tokens, matching Zoho community reports), and `{"status":"Success"}` from `/api/v2/channels/{channel_id}/bots` proves only the REST call succeeded. Align the README MCP onboarding section (which previously suggested running channel end-to-end tests via MCP) to distinguish outbound MCP send checks from real Cliq client inbound verification. No runtime behavior, config field, or OAuth scope changed.

- Complete the scriptable bot-to-channel membership step in `skills/cliq/SKILL.md` (and link it from `README.md`) ([#420](https://github.com/sprintberlin/openclaw-cliq/issues/420)): document the `curl` call to `POST /api/v2/channels/{channel_id}/bots` with `{"bot_id":"<bot-internal-b-id>"}`, the full `ZohoCliq.Channels.CREATE` / `ZohoCliq.Channels.UPDATE` scope names, and the live-verified EU rejection responses (`400 input_pattern_mismatch` for unique name, `400 param_missing` for `bot_ids`, `404 request_url_invalid` for `/api/v2/channelsbyname/{name}/bots`). Record durable learning `189`. No runtime behavior, config field, or OAuth scope changed.

- The active-turn ack reaction (`channels.cliq.ackReactionActiveTurn`, #407) now also applies to channel follow-ups: a channel message arriving while another turn is already active on the same `(accountId, sessionKey, target)` lane gets the hourglass instead of the eyes reaction ([#411](https://github.com/sprintberlin/openclaw-cliq/issues/411)). All existing ack gates still apply; reactions stay add-only. No new config field or OAuth scope.

- **Cliq-only `channels.cliq.ackReactionScope` override for the automatic ack reaction (#409).**
  - Optional enum (`all` | `direct` | `group-all` | `group-mentions` | `off` | `none`; declared in all four manifest schema blocks, also per account). When set it replaces `messages.ackReactionScope` for Cliq turns only; when unset the global scope applies unchanged, so other channels are unaffected. Invalid values fall back to the global scope. Lets DMs get the `👀` reaction (and skip the `💭` placeholder) while the global scope stays e.g. `group-all`. No new OAuth scope.

- **Distinct add-only ack reaction (`channels.cliq.ackReactionActiveTurn`) when a DM arrives during an active turn (#407).**
  - Added `channels.cliq.ackReactionActiveTurn` (unicode or Zomoji shortcode, default `"⏳"`; declared in all four manifest schema blocks without a manifest `default`). When a DM arrives while another DM turn is already active on the same `(accountId, sessionKey, target)` lane (`hadActiveTurn`) and an ack reaction would otherwise be attempted, the plugin posts `ackReactionActiveTurn` instead of `ackReaction` (default `"👀"`). Setting `ackReactionActiveTurn: ""` disables only the overlapping-turn reaction while leaving fresh-turn acks unchanged; setting `ackReaction: ""` disables both.
  - Preserves all existing ack gates (native message id including the guarded `chat.history.id` lookup, `refreshToken`, `messages.ackReactionScope`, abort, redelivery, catch-up). Add-only: never calls `removeMessageReaction` and never rotates reactions on the first message. Failed or skipped overlapping-turn reactions never fail the turn and never post a second thinking placeholder.
  - Added value-free `ackClass=fresh|active_turn` to the `[cliq] inbound event` info log line. No new OAuth scope.

- **Opt-in `channels.cliq.streaming.finalDelivery: "new"` to deliver final answers as a new message (#400).**
  - Added `channels.cliq.streaming.finalDelivery` (`"edit"` default | `"new"`; declared in all four manifest schema blocks and `account-inspect`).
  - With `"new"`, when a progress or placeholder/partial/block draft exists and the turn ends with a visible final answer, the plugin sends the final answer as a **new** message first and then retires the draft: deleting it when delete succeeds (reusing `deleteProgressDraft` / `clearProgressDraft` and #352's per-chat refusal cache), or falling back to editing it to a short quiet closing line (`✓`).
  - If sending the new final message fails before any chunk lands, the draft is kept (never deleted) and edited in place as a fallback so the answer is never lost. Works for DMs and channels, `thinking.mode: "placeholder"` and `"card"`, and `streaming.mode: "progress"`, `"partial"`, `"block"`, and `"off"`. For media, cards, and chunked long replies, only the first outbound message replaces the edit (captions ride with the media upload instead of duplicating in the draft). Silent `NO_REPLY` turns and `failureNotice` edits keep their existing behavior unchanged. No new OAuth scope.

### Fixed

- Fix false-positive `channels.cliq.dm.locked` info findings in `openclaw security audit` when `channels.cliq.allowFrom` is configured ([#426](https://github.com/sprintberlin/openclaw-cliq/issues/426)): `security.dm` resolvers in `src/channel.ts` now read both the resolved runtime shape (`account.dmPolicy` / `account.allowFrom`) and the redacted `inspectAccount` shape (`account.config?.dmPolicy` / `account.config?.allowFrom`), matching what `openclaw security audit` passes into `resolveDmPolicy`. Top-level resolved fields keep precedence unchanged. No new config field or OAuth scope.

- Fix false-positive `channels.cliq.secrets.plaintext` warnings in `openclaw security audit` when `clientSecret`, `webhookSecret`, or `refreshToken` are stored as SecretRefs in `openclaw.json` ([#425](https://github.com/sprintberlin/openclaw-cliq/issues/425)): both the channel security adapter (`security.collectAuditFindings` in `src/channel.ts`) and the registered plugin collector (`cliqSecurityAuditCollector` in `src/security-audit.ts`) now forward `sourceConfig` to `collectCliqSecurityAuditFindings`, which classifies plaintext storage against the pre-resolve `sourceConfig` (falling back to `cfg` when omitted) while keeping all other audit checks on the resolved `cfg`. No new config field or OAuth scope.

- Fix `openclaw message edit --channel cliq` on DMs where the OpenClaw core CLI offers no `--chat-id` flag ([#419](https://github.com/sprintberlin/openclaw-cliq/issues/419)): outbound DM sends now record the returned `CT_...` `chatId` in a bounded, mode-600 state file (`<stateDir>/cliq/dm-message-chats.json`, 500-entry cap, 30-day TTL, keyed by SHA-256 of `accountId`, `userId`, and `messageId`) so a subsequent `openclaw message edit --channel cliq -t user:<id> --message-id <id>` resolves the DM chat automatically without cross-user or cross-account leakage. Also accept native `CT_...` / `chat:CT_...` chat ids directly via `-t` without hitting `channelsbyname`, and clarify the missing-`chatId` error message on `edit`. History reads (`action=read`) remain unaffected and keep requiring an explicit `chatId` for DMs. No new config field or OAuth scope.

- Close remaining inbound image/file caption and attachment gaps ([#413](https://github.com/sprintberlin/openclaw-cliq/issues/413)):
  - Extract structured attachments (`content`, `attachments`, `file`) from `data.message` (including when top-level `message` is `""`) and `message_details.message` (including stringified objects) before bare top-level `attachments` name arrays so Mention handlers (which omit `attachments`) and `message_details`-only payloads retain both the caption and the downloadable file descriptor without duplicating bare filenames.
  - Decode stringified `payload.data` objects, unwrap `params.message_details` / `params.data` / `params.comment` / `params.time`, and keep `message.content.comment` from being shadowed by a comment-less `payload.content`.
  - Match pre-merge `<file: name>` / `<file>` placeholders in `isCliqMediaPlaceholderText` after `index.ts` merges multipart `bytes` and `mimeType`, so history-based caption recovery still runs for caption-less multipart attachments.
  - Preserve parsed `fileId`, `downloadUrl`, `mimeType`, and `caption` when `index.ts` merges multipart file parts onto `parsed.attachments` (avoiding `undefined` overwrites).

- Preserve image/file captions sent in always-on channels (`participation_handler`) and in `message_details` attachment payloads across all handlers (`participation`, `message`, `mention`) ([#412](https://github.com/sprintberlin/openclaw-cliq/issues/412)). `src/inbound.ts` now reads `comment` from `message.comment`, `payload.comment`, `data.comment`, `data.message`, and `message_details.message` (in addition to `content.comment`), decodes stringified `content` objects, and includes `"comment"` in `CLIQ_MESSAGE_OBJECT_KEYS`. `parseCliqChatMessages` also tolerates top-level `comment`. When `channels.cliq.replyContextRecovery.enabled` is true with a user-context `refreshToken` and an attachment still arrives with only a synthesized `<media:...>` / `<file:...>` placeholder, `dispatchCliqInbound` best-effort recovers the caption from `GET /api/v2/chats/{chatId}/messages` (exact native id, unique `file.id`, or unique `file.name` + sender + timestamp window; value-free `inbound-caption-fetch` error logging). No new config field, handler schema bump, or OAuth scope.

- Default `channels.cliq.commands.unmentioned` to `"allowlist"` when `allowFrom` lists explicit non-wildcard user ids (not `"*"`), keeping `"off"` for empty/wildcard `allowFrom` and explicit `"off"` overrides so trusted humans can run native slash commands like `/new` in always-on channels without an `@mention` (#406). Bot senders (`botId` / `botName` / `ownSenderIds` / `selfSenderIds`) and unlisted senders stay unauthorized (#283/#285). Added a doctor warning when any always-on group (`requireMention: false`) resolves `commands.unmentioned` to `"off"`, a redacted `info` log line (`reason=commands.unmentioned=off`) when an allowlisted human's unmentioned slash command is left unauthorized, and updated the setup-wizard group help text and README. No new config field or OAuth scope.

- Stop `openclaw cliq doctor` and `openclaw cliq provision` from hammering Zoho's OAuth token endpoint once per scope and triggering Zoho EU's `400 Access Denied: You have made too many requests continuously.` rate limit (#403). `CliqClient` now supports multi-scope `prefetchAccessToken(scopes)` and reuses any valid cached `client_credentials` token whose covered (Zoho-reported when present, else requested) scopes satisfy a later request — keeping strict per-scope isolation when a token does not cover the requested scope. `doctor` prefetches its `client_credentials` scopes once before probing (`Webhooks.CREATE,Users.READ,Channels.READ,Bots.READ`), falls back to staggered per-scope requests on `invalid_scope`, and `provision` prefetches `SETUP_PROVISION_SCOPE_STRING` once. Zoho's HTTP 400/403/503 rate-limit phrasing and HTTP 429 responses now throw a redacted `CliqOAuthRateLimitError` (`code: "rate_limited"`, honoring `Retry-After` when present), activate a cooldown on uncached token fetches while keeping already-cached gateway tokens usable, and short-circuit remaining `doctor` stages with a clear rate-limit message instead of retrying every scope or reporting bogus missing-scope errors. No new config field or OAuth scope.

- Make the Vitest suite hermetic against ambient `CLIQ_*`, `OPENCLAW_CLIQ_AUTH_CODE`, and `OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE` shell environment variables (#402). Added `vitest.config.ts` with `src/test-setup.ts` (excluded from `tsconfig.build.json`) to clear ambient Cliq env vars before each test file loads, and tightened env isolation inside `src/setup-wizard.test.ts`, `src/provision-command.test.ts`, and `src/oauth-exchange-command.test.ts` so they remain self-contained even without the global setup file. No production behavior, config field, or OAuth scope changed.

- Stop posting a second eager thinking placeholder when a different DM arrives while another DM turn is already active on the same `(account, session, target)` lane (#385). Dispatch still proceeds normally so Core can accept a steer into the active run or queue a follow-up (whose reply is still delivered on its own path), while sequential turns and other DM lanes still receive a fresh placeholder. When a placeholder or progress draft cleanup cannot retire the bubble because both delete (`delete_unsupported` / failure) and the fallback `" "` edit (e.g. HTTP 400 `format_rejected`) fail, log a redacted `warn` line (`thinking placeholder unretired` / `progress draft unretired`) alongside the existing `thinking-placeholder-cleanup` error callback so the unretired bubble is reported accurately instead of appearing resolved. No new config field or OAuth scope.

- Honor OpenClaw's `messages.inbound.byChannel.cliq` (and global `messages.inbound.debounceMs` fallback; `0` / disabled when unset) for Cliq DMs so multi-attachment bursts sent by Cliq as one webhook invocation per file are merged into a single agent turn (#388). Consecutive DM events from the same `(account, chat, sender)` are held for the configured window, non-empty texts are joined with `"\n"`, and attachments are merged in arrival order (deduping identical non-empty `fileId`s). Commands (`/stop`, `/new`, other slash commands), abort intents, group messages, form submissions, confirm/pairing actions, and catch-up turns bypass the window immediately. Durable Core ingress (`createChannelIngressMonitor`) defers buffered claims with `deferredLaneOccupancy: "release"` and fans out `turnAdoptionLifecycle` so all claims in a burst complete together on adoption (and fail together for retry if dispatch throws), while `after_dispatch` / `immediate` pre-queue fallback paths share the same debouncer. Already-dispatched stable event IDs (`evt:` and native IDs; never `syn:`) are skipped to prevent duplicate turns, and cancelling on account shutdown releases buffered claims via `onCancelled`. No new config field or OAuth scope.

### Changed

- Documented the #393 duplicate DM user-message investigation (`docs/learnings/182-duplicate-dm-user-messages-originate-upstream-of-bot-handler.md`, README §5, and ROADMAP Phase 5). Static audit and prior isolated live evidence rule out the webhook HTTP body, the generated Deluge handler's `eventId` return map (kept for #231 execution-log correlation; never echoes user text and silent on 200/204), outbound bot sends, and `parseCliqChatMessages` as causes of duplicate **user** messages with distinct ids straddling the bot draft. `equivalent_event_inflight` already suppresses the second turn before any reaction, placeholder, or reply; added a regression test locking the handler response isolation contract. Distinguishing client double-send vs Zoho-side ingestion duplication (and verifying `reply_to` on v3 bot DMs once native message ids are observed) remains a live isolated-bot check.

### Added

- **Guarded chat-history lookup for ack-reaction native message ids (#398).**
  - When an inbound payload lacks a native message id (`message_details.message.id`, `message.id`, or `data.message.id`) — for example on v7 Message handlers where `message_details.message` omits `id` and `chat.recent_messages` holds only the previous message — `dispatchCliqInbound` performs at most one bounded `GET /api/v2/chats/{chatId}/messages` lookup per inbound event, only when an ack reaction would otherwise be attempted (skipping payload-id hits, `catchup` re-entry, redeliveries, aborts, empty `ackReaction`, missing `refreshToken`, and disallowed `messages.ackReactionScope`).
  - Accepts a history entry only when `senderId` matches the triggering user, trimmed `text` equals the inbound text, timestamp is within ±1500 ms of `message_details.time`, and exactly one candidate matches (duplicate DM entries ~1 s apart fail closed as `ambiguous`, and `evt:` / `syn:` ids are rejected). Merged multi-item DM bursts clear `messageDetailsTimeMs` so they cannot match a single history entry.
  - Added source label `chat.history.id` and value-free `historyCandidates` / `historyReject` fields to the `[cliq] inbound event` info log, `inbound-id-observations.json`, and `debugCapturePayloads` capture file headers (updated atomically in place with mode `0600` when a captured event resolves from history). Registered `ack-reaction-history-id` as a non-fatal history-read error kind so fetch failures log only HTTP status and allowlisted code. No new config field or OAuth scope.

- **Inbound native-id diagnostics and bounded redacted payload capture (#392).**
  - Each dispatched inbound event now emits one redacted `info` log line (`[cliq] inbound event: ...`) naming `handler`, `schema` (version + compatibility state), `chatType`, `nativeMessageIdSource` (or `none`), `hasNativeId`, `messageDetailsPresent`, sorted sanitized top-level key names of `message_details` and `message_details.message` (names only, never values), and the ack-reaction outcome (`ack=sent|failed|skipped` plus `ackSkip=emoji_empty|abort|redelivery|no_id|no_chat_id|no_refresh_token|scope`). No message text, ids, names, emails, or secrets are logged.
  - Added opt-in `channels.cliq.debugCapturePayloads` (`{ enabled: true, maxEvents: 1..20 }`, default off; declared in all manifest schema blocks). Fails closed unless both `enabled === true` and integer `maxEvents` in `1..20` are provided. Writes parsed webhook JSON with fail-closed redaction (all non-structural string values replaced by `"<len:N>"`, secret-like keys replaced by `"<redacted>"`, key names sanitized, nested JSON container strings redacted recursively) atomically under `<stateDir>/cliq/debug-captures/` with dir mode `0700` and file mode `0600`, and persists state so capture auto-disables after `maxEvents` events (including across restarts).
  - `openclaw cliq doctor` now includes `lastSeenAt` in its persisted native-id observation line, reports observations even if live bot inspection fails, and `inbound-id-observations.json` refreshes on disk periodically (at most once per 60 s) in addition to state transitions so counts stay current across processes. No reaction behavior change and no new OAuth scope.

- **Handler schema `v7` full payload forwarding, native message-id evidence logging, and add-only ack reactions (#390).**
  - Generated Message and Mention handlers now forward `message_details`, `mentions`, `location`, and (Message-only) `links` when non-null (text-only JSON body; flat scalar `messageTime` / `messageId` `stringPart`s on the Message multipart attachment branch so `payload.toString()` stays absent). Generated Participation handlers forward `data.time` (when non-null) and the full `data` map alongside `data.message`. The delivery-failure fallback (`detailed: true`, `responseCode`, `try`/`catch`, text-only error Map) and `eventId` echo behavior are preserved. Doctor and the provisioning planner flag pre-`v7` handlers and `v7` handlers missing the new fields as `stale_script` so `openclaw cliq provision --handlers` / `openclaw setup` rewrites them.
  - Inbound parsing now extracts a native Cliq message id from `message_details.message.id`, object-form `message.id`, or `data.message.id` (rejecting `evt:` / `syn:` synthetic ids and single-decoding URL-encoded ids), prefers it for turn identity, and exposes it as `nativeMessageId` / `nativeMessageIdSource`. Timestamp extraction also falls back to `message_details.time` and `data.time`. Each inbound webhook event emits one redacted debug log line naming the resolved id source field (or `none`) with no id value or message content, and transition-only counts are persisted to `<stateDir>/cliq/inbound-id-observations.json` so `openclaw cliq doctor` can report whether a native id was seen.
  - Added `channels.cliq.ackReaction` (default `"👀"`, `""` disables; declared in all manifest schema blocks). When a native message id and a user-context `refreshToken` with `ZohoCliq.messageactions.CREATE` are available, the plugin adds one ack reaction to the user's inbound message at turn start in DMs and channels, honoring `messages.ackReactionScope` (`all` | `direct` | `group-all` | `group-mentions` | `off` | `none`; defaults to DMs and directed channel turns when unset). On success the thinking placeholder bubble is suppressed for that turn; on any failure (no native id, missing scope, API error, thrown error) the thinking placeholder runs as usual and the turn never fails. Progress drafts are unchanged. No reaction removal or rotation.
  - `openclaw cliq doctor` now reports extended handler field declarations (`message_details`, `mentions`, `links`, `location`, `data`, `time`), whether a native message id was observed, and whether the refresh token reports `ZohoCliq.messageactions.CREATE` for add-only ack reactions. No new OAuth scope.

- Live progress drafts now append one italic local-time line (`_HH:MM:SS_`) in the host's local timezone on its own final line with no label, prefix, emoji, or date (#386). Because Cliq keeps an edited message's original send timestamp frozen, this line shows when the draft was last rendered for a real progress update — it is **not** a liveness heartbeat (no timer; it only advances when Core emits a new progress update). Markdown conversion of the progress body is unchanged, and final replies, failure notices, placeholders, and silent `NO_REPLY` cleanup never contain this line. No new OAuth scope.

- Lazy live progress drafts in unmentioned always-on channels for trusted human senders (#382). When `streaming.mode: "progress"`, `channelPost: "v3"` (default), `thinking.mode !== "card"`, and a `refreshToken` are active, `cliqUnmentionedProgressAdmitted` activates Core's progress-draft compositor with `deferUntilCommitment: true` by default for trusted humans (on `allowFrom`, including `*`, the CLI pairing store, or pairing-approved) without posting an eager `💭 …` placeholder (`thinking.unmentioned` remains `"silent"` by default, #283/#311). Screening posts nothing: tool calls, non-preamble items, and reasoning streams alone never start the draft timer or post anything (even past Core's 1.5 s start gate). The progress draft is created via v3 `sync_message: true` only on the first answer-directed commitment event (plan, approval, command output, patch summary, narration, or complete preamble), subsequent tool work updates that same draft, and the final reply edits it in place (no separate placeholder bubble). Screening `NO_REPLY` turns leave zero posts; if a draft was posted after commitment and the turn still resolves to benign silence (`NO_REPLY`), `deleteLiveEditProgressDraft` deletes it first (honoring the #352 per-chat refusal cache) and falls back to editing to `" "` when Zoho refuses delete, never rewriting it to the failure notice. Bot senders (`botId` / `botName` / `ownSenderIds` / `selfSenderIds`) and untrusted senders stay silent (#283/#285), and explicit `apiVersion: { channelPost: "v2" }` stays inactive without a placeholder. No new OAuth scope.

- Live in-place progress drafts and thinking placeholders in channels by default (#379). `CLIQ_API_FAMILY_DEFAULTS.channelPost` now defaults to `"v3"`, and v3 channel text posts (`POST /api/v3/channelsbyname/{name}/messages?bot_unique_name={bot}`) send `{ text, sync_message: true }` so Zoho returns HTTP 200 `{ message_id }` (URL-encoded, decoded once by `parseCliqMessageRef`) instead of HTTP 204 without an id. Editing still uses `PUT /api/v2/chats/{chatId}/messages/{messageId}` (`ZohoCliq.Messages.UPDATE` on a user-context `refreshToken`, no new OAuth scope) with the inbound chat id or `resolveChannelChatId`. No-id sends continue to degrade to the bounded single-progress-message fallback without losing the final answer; unmentioned always-on channel turns stay silent (#283/#311). Explicit `apiVersion: { channelPost: "v2" }` (or string `"v2"`) restores the v2 channel path. `openclaw doctor` / `openclaw cliq doctor` now warn when `streaming.mode` is not `"off"`, groups may be used, and `channelPost` resolves to `"v2"` or `refreshToken` is absent, naming the exact fix.

### Fixed

- `openclaw cliq doctor` no longer stays `degraded` (exit 1) on healthy installs because of unactionable warnings (#381): an offline run outside the gateway process (`hasDurableSurface()` returning `undefined`) now reports nothing for the durable-surface check (a known-missing surface still fails), and Stage 5 no longer warns for `history_recovery_configured` or `declared_unexercised` (uncovered handlers without recovery and unreadable handlers still warn). Removed the doctor's instruction to manually test native replies/forwards on an isolated test bot; neither state claims untested delivery was verified. No JSON report shape change and no new OAuth scope.

- In-flight Deluge handler retries that mint a fresh `eventId` while turn 1 is still running no longer send a second `💭 …` placeholder or start a duplicate turn (#363). `dispatchCliqInbound` now tracks active in-flight `evt:` turns by `(account, conversation, sender, content)` before the first `await` and suppresses an equivalent concurrent `evt:` delivery with `[cliq] inbound skipped: inflight (… detail=equivalent_event_inflight)` while releasing the slot in `finally` so sequential identical turns (e.g. `/new` → `/new`), genuine follow-ups with different text, abort intents (`/stop`), and retries after a failed turn remain unaffected. `createLiveEditDeliver` also serializes an in-flight initial `sendNew` when no thinking placeholder is configured so overlapping progress and final deliveries reuse one message id.
- Progress drafts on OpenClaw 2026.10.x now pass `showWorkStatus: true` and `toolIcons: true` to Core's `createChannelProgressDraftCompositor` and ignore incomplete `start`/`update` preamble chunks (#210). OpenClaw 2026.10.x changed Core's default `streaming.progress.toolProgress` in `"progress"` mode from `true` to `false`; without `showWorkStatus: true`, tool turns rendered only a bare `"Working"` headline until narration or preamble text arrived. Passing `showWorkStatus: true` restores Core's public operation/task status line (`Exec: running`, `Last activity: Exec`) by default while staying compatible with OpenClaw 2026.8.x.
- Lifecycle hardening around the `Plugin cliq consumer is closed` loop reported in #351. These are not a proven fix of that loop: its cause is not established, live replication remains open, and the issue stays open until live evidence exists.
  - Deferred follow-ups: when Core queues a Cliq turn as a follow-up, the turn registers an `onQueuedFollowupReplyBatch` callback. The callback is what keeps the follow-up consumer alive — omitting the property makes Core drop the source as unavailable, and a present callback receives the deferred batch instead. Progress batches are delivered as non-final updates and a progress delivery failure is logged without failing the follow-up; terminal batches are delivered as the final reply and their failure is still reported to Core.
  - Closed-consumer backoff and circuit breaker: when ingress drain encounters `consumer is closed` errors, retries back off exponentially (1 s up to 30 s) instead of retrying in a tight loop, and after 5 consecutive failures the wedged monitor generation aborts and stops while leaving queued events retryable for the next healthy generation.
  - Account restarts: a restart does not open a new ingress monitor while the predecessor's `stop()` is unresolved. The new start waits for that stop, bounded by the existing stop wait (default 3 s), and then answers `blocked` if the predecessor is still stopping. While it is blocked the webhook answers `503`, the account is not reported ready, and the start resumes only after the predecessor is stopped. A predecessor that never stops keeps the account unready rather than being replaced.
  - Shutdown timer abort: account shutdown or an aborted turn claim stops thinking animation from scheduling another frame, skips a frame whose edit has not started, cancels pending live-edit throttle and 429 backoff timers, and cancels pending progress-draft timers. `stop()` still waits for an edit that is already in flight. That request cannot be cancelled, and outbound Cliq HTTP calls have no per-attempt deadline, so this does not guarantee that channel stop finishes within the gateway's 5-second window.
- Cliq chat-history reads (inbound quote/reply recovery, forward recovery, catch-up, and media file-id resolution) classify provider errors as `CliqChatHistoryHttpError` and report failures without chat IDs, message text, user IDs, OAuth tokens, or raw provider bodies (#339). Gateway logs emit these non-fatal misses at `warn` as `[cliq] history read failed` with chat type (`dm`/`group`), HTTP status, and an allow-listed error code (`operation_failed`, `oauthtoken_scope_invalid`) when present — instead of mislabeling them as `delivery failed` or stripping the status/code — and continue inbound processing without the unrecovered context. Regression tests reproduce live 200/400 observations across DM lanes. Doctor stage 5 reports `history_recovery_configured` and warns rather than treating unverified history recovery as full shape coverage.
- A refused thinking-placeholder delete is no longer logged as an error or classified as a format problem (#352). Zoho answers a bot deleting its own message with HTTP 400 `{"code":"message_delete_failed"}`; that exact code is now classified `delete_unsupported` (a `delete` operation only — sends keep `format_rejected`) and logged at `warn` as `kind=delete_unsupported`, without the response body. Placeholder cleanup then edits the placeholder to a single space instead of leaving `💭 …` behind, and the cached per-account client remembers the refusal for that chat so later cleanups skip the doomed DELETE for the rest of the process. An unrelated delete 400 is now `fatal` rather than `format_rejected`. Explicit `message(action=delete)` calls and the doctor probe always retry the delete. Whether the refusal comes from the missing scope, a deletion window or the message type is still not established; the plugin only stops treating it as a fault.
- A replayed durable-ingress event that Core rejects with exactly `Pending input idempotency key conflicts with the accepted input` is dead-lettered on the first attempt as `input-idempotency-conflict` instead of being retried (#350). Core reports that a stable replay identity belongs to an accepted pending input whose request hash or run identity differs, so such a retry cannot succeed as submitted and each attempt could post another reply (up to ~24 h of backoff-capped retries). The row is now failed once, its lane is released, and a later redelivery of the same event is acknowledged as a duplicate without a second turn. This stops the loop and the duplicate replies, but the replayed event itself is not delivered — the user has to send it again. Transient `Pending input …` custody errors and every other dispatch failure keep the normal retry budget. Core raises this error as a plain `Error` without a code, so the classification matches that whole message exactly (a longer message that only mentions the phrase stays retryable); a future Core rewording would fall back to the retry path.
- Final-reply delivery failures are now diagnosable and transport failures are retried (#353). A failed final block no longer logs a bare `TypeError: fetch failed`: the `[cliq] delivery failed: kind=final` line keeps the underlying cause (`code=ECONNRESET syscall=read`), and when a live-edit fails and the reply is re-sent as a new message, one `fallbackId` correlates the `state=starting` line with its `state=accepted` or `state=failed` outcome (so the fresh send can no longer be mistaken for an unrelated message); `state=failed` means the fresh send did not succeed — it does not prove the reply is lost (the failed POST may still have been delivered, and an earlier chunk of a multi-chunk reply may already be visible); the placeholder delete that precedes the fallback is best-effort, and the turn's failure notice may follow. Transient network errors on the OAuth token fetch, the bot-message send, and the message edit are retried with bounded backoff: a mid-connection `send` failure that may already have been delivered is logged `delivery=ambiguous duplicateRisk=yes` and caps the send at a total of two attempts, so such a failure on the third attempt is not retried; provably-unsent failures and HTTP 5xx run to the full budget (three by default; 5xx retries are not duplicate-safe), and `edit`/token fetch retry up to three times. A network error does not always carry a recognizable cause, so a retry line may have no `code=`. Fatal HTTP responses, permanent TLS/DNS failures, and unrecognized errors are never retried; `openclaw cliq doctor` and `openclaw status` still surface a recognized OAuth failure code (`invalid_client`, `invalid_grant`, …) without exposing the raw response body. The new log lines carry only allowlisted error names, codes and syscalls plus opaque ids that match a strict safe pattern; they never include reply text, URLs, response bodies, or secrets.
- Inbound turns include channel-owned sender/chat IDs as `ChannelContext` for `OPENCLAW_CHANNEL_CONTEXT` (#347): the context now receives the sender id and, when a native chat id is present, a chat id. Core merges this context after any model-requested `env`, so previously unset variables are populated and model-supplied values cannot override them.
- `openclaw cliq doctor` now enforces the optimal Cliq config matrix and fails the config stage on anything blocking (#344): `ackPolicy: "after_dispatch"` without the new explicit `channels.cliq.allowBlockingAck: true` override (redelivery hazard on turns over Zoho's ~40 s `invokeUrl` timeout), `ackPolicy: "immediate"` (deprecated alias), a missing or unusable `webhookSecret` (inbound disabled, route answers 503), and `after_receive_record` (or unset) without a proven durable ingress surface (installed OpenClaw predates the queue or cannot be determined). A blocking finding also blocks a consented `--outbound-test` send. Missing `replyContextRecovery` and a shared-main DM session stay warnings. `openclaw doctor --fix` migrates `after_dispatch` and `immediate` to `"after_receive_record"` (never setting the override flag — keeping the blocking mode is always a deliberate manual edit), and `openclaw doctor` names the same migration as a warning plus a legacy-config rule. `allowBlockingAck` is declared in every manifest schema copy alongside `ackPolicy`.
- Reply and forward history recovery now compares bot mentions and whitespace consistently, uses native incoming IDs when available, and rejects ambiguous or stale text-only matches. An ID-only handler parent is enriched from history only when both parent IDs agree; otherwise the direct parent lookup remains available.
- Inbound quote, forward, and clarification envelope blocks now reach the agent model as intended: the inbound dispatch sets `BodyForAgent` explicitly on `finalizeInboundContext`. Previously, OpenClaw Core defaulted agent text to `CommandBody` (the user's cleaned input only) when `BodyForAgent` was unset, so recovered quotes, parent text, and forward attributions remained unseen in the prompt even after successful history lookups. Slash-command detection continues to read the cleaned `CommandBody`.
- Core `deferredToActiveRun: "steer" | "followup"` admissions retire the turn's placeholder without a false failure notice (#337). Non-deferred no-reply turns retain the existing failure notice.

### Added

- `openclaw cliq doctor --outbound-test --delete-test --target … --kind … --confirm` deletes exactly the labeled diagnostic message it just sent and reports `warn` (boundary `cliq_delete`) when Zoho refuses, no `refreshToken` is configured, or the send returned no message reference (#352). Default doctor stays read-only, `--delete-test` without `--outbound-test` is rejected, and only the HTTP status plus the `message_delete_failed` code are reported.

- Bounded `message(action=read)` accepts explicit `fromTimeMs`/`toTimeMs` Unix-millisecond filters and exposes them in the SDK schema alongside `chatId`. One read requests at most 200 records, validates inputs, returns sender/time metadata with `completeness: "unknown"`, and reports failures without raw provider errors; no pagination, polling, cross-provider guard bypass, or completeness claim is added. Existing recent-message lookups retain their default and cap.

- ClawHub OIDC trusted-publisher setup workflow (`.github/workflows/clawhub-trusted-publisher.yml`, #263 provenance hardening). Dispatching it with action `set` attaches the trusted-publisher config for `@sprintcx/openclaw-cliq` (`sprintberlin/openclaw-cliq`, workflow `publish-clawhub.yml`) using the `CLAWHUB_TOKEN` repository secret; `inspect` reads it back and `delete` rolls it back. Tag-push publishes keep the token fallback, and `verification.hasProvenance` flips only after a later supported publish. This is release-provenance hardening only — it confers neither OpenClaw Core trust nor ClawHub "Official" status.

- `media.maxInboundMb` (default **20**, range 1-100 MiB, per account overridable) raises the inbound attachment cap above the OpenClaw media-store default of 5 MiB (#318). Longer voice notes and larger files are now staged and reach the agent; `saveMediaBuffer` receives the configured cap as its `maxBytes` argument. An attachment above the cap is rejected for that file only, through the existing `onError` path as `inbound-media-too-large` with its name, size and the setting to change, and the rest of the turn is unaffected. The same value lifts the multipart webhook body limit above its 25 MiB default, so a cap above that is reachable; JSON webhook bodies keep their 1 MiB limit. Documented in the README and declared in `openclaw.plugin.json`.

- `commands.unmentioned: "allowlist"` (per channel `groups.<ch>.commandUnmentioned`) authorizes native slash commands on unmentioned always-on group turns for trusted human senders only: on `allowFrom` (including `*`), the CLI pairing store, or pairing-approved (#316). The default `"off"` keeps the #285 guard — unaddressed `/model` chatter still never executes a session-level command — and bot senders (`botId` / `botName` / `ownSenderIds` / `selfSenderIds`) are never authorized in any mode, so the #283/#285 bot ping-pong protection stays intact. DMs, explicit @mentions, and replies to the bot remain authorized regardless of this option (#91). A failing CLI pairing-store read fails closed (no authorization) and is reported as `commands-unmentioned-allowfrom`.

### Fixed

- Textless Cliq Message/Mention events with a valid sender and chat are admitted through the existing authorization, replay and durable-ingress gates instead of failing with HTTP 400 (#334). The agent receives any supplied quote and asks for missing context when it cannot be recovered. Raw `{@b-…}` tokens are stripped only for this bot's configured identities. Empty messages are not matched to arbitrary history; invalid payloads and undecodable attachments remain errors.

- Group progress and chat-id resolution on orgs where Zoho accepts a channel post with HTTP 204 and no message id (the Paula `operation_not_allowed` case, #195): the authenticated inbound group chat id now seeds placeholder, progress, and edit drafts directly instead of depending on the `/channelsbyname` metadata lookup, and an id-less group send never triggers that lookup. On a directed group turn the progress path posts at most ONE bounded progress update as a new message (clipped to the 5000-char cap, never one per event, never on unmentioned/silent turns) and waits for it before delivering the final answer, so no progress appears after the reply. DMs, snapshots, and unmentioned chatter keep the strict no-fallback behavior. Documented in the README streaming section.

- Inbound v6 `participation_handler` payloads that deliver `data.message` (or a top-level `message`) as a JSON string are normalized back into an object before parsing (#315). Channel messages without an @mention now reach the agent as plain text instead of raw JSON, and attachments carried inside that object — including voice notes — are preserved. A string that is not a JSON object is left untouched, and the existing object/`data` shapes are unchanged. No handler re-provisioning is needed.

### Changed

- Distribution and trust documentation now matches upstream's decision on the official-catalog request (#263): OpenClaw closed [openclaw/openclaw#175516](https://github.com/openclaw/openclaw/issues/175516) as ClawHub-scoped because the durable-ingress APIs (`openChannelIngressQueue` / `openChannelIngressDrain`) are available to every loaded plugin since [openclaw/openclaw#165063](https://github.com/openclaw/openclaw/pull/165063). The README gains a "Distribution & trust status" section (community plugin, ClawHub is the supported install route, no config can assert official trust), and `docs/REVIEW-DOSSIER.md` is rewritten as a public evidence pack with a data-flow/threat model, a verification matrix, explicit non-covered areas, and the maintenance commitment.

### Added

- `assets/icon.png`, the bundled catalog icon ClawHub reads from the published archive (manifest icon URLs are ignored), so the next release lists custom artwork instead of the category glyph (#263).

### Fixed

- Content-derived `syn:` message identities are no longer admitted to the durable ingress queue (#261, #114). A `syn:` id hashes sender, chat, and text, so a Core tombstone (retained for a day) would silently swallow a deliberate repeat of the same message. Only native message ids and Deluge-minted `evt:` ids are durable keys; `syn:` events keep the 60 s in-memory dedupe.
- Corrupt or identity-mismatched durable-queue records are now dead-lettered by Core's ingress drain instead of being retried forever: the monitor passes `drain.resolveNonRetryableFailure` so the codec's non-retryable claim errors (`invalid-version`, `identity-mismatch`) reach the dead-letter path. One poison record can no longer block its lane (#262).

### Added

- Doctor read-back now reports the installed handlers' serialization and failure-response contract evidence explicitly (#262): a pass names the current `handlerSchema` and the presence of the v6 delivery-failure fallback, and unreadable or stale contract evidence reads `skipped`, never `pass`. The gateway smoke's queue-recovery stage now also asserts the recovered event's durable queue record is completed/tombstoned in Core's state database before the HTTP replay.
- Reliability proofs for the durable ingress pipeline (#262): unit tests drive the real Core monitor over a queue double to prove corrupt-row dead-lettering, queue recovery after a crash before turn adoption (exactly one recovered turn, HTTP replay produces none), queue-append-before-ack ordering through the live webhook route, and retryable-delivery release. The gateway smoke gains a kill-restart stage: it acks an event, kills the isolated gateway between the durable ack and turn adoption, restarts against the same state, and asserts exactly one recovered turn/reply plus no second turn on HTTP replay. The stage runs only on runtimes that expose `runtime.state.openChannelIngressQueue` (2026.10.x); gated runtimes report a skip instead of a false pass. The latch is a test-only `OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE` env var with no production behaviour.

### Added

- `thinking.unmentioned: "allowlist"` (per channel `groups.<ch>.thinkingUnmentioned`) re-admits the thinking placeholder on unmentioned always-on turns for trusted human senders only: on `allowFrom` (including `*`), the CLI pairing store, or pairing-approved. The default `"silent"` is unchanged (#283): unmentioned chatter posts nothing. A Core `NO_REPLY` completion deletes the re-admitted placeholder instead of rewriting it to the failure notice, and bot senders (`botId` / `botName` / `ownSenderIds` / `selfSenderIds`) never get a placeholder in any mode (#311).

- Durable-before-ack ingest via OpenClaw Core's public channel-ingress queue (`runtime.state.openChannelIngressQueue` + `createChannelIngressMonitor`, #261): the webhook records the parsed event BEFORE the HTTP 200, drains through the Core monitor with the turn-adoption lifecycle threaded into the reply options, and relies on queue tombstones for replay protection. New default `ackPolicy: "after_receive_record"`; `after_dispatch` stays as the explicit blocking compatibility mode; legacy `immediate` is a deprecated alias with a one-time Doctor migration warning. Account lifecycle owns monitor start/stop; the route answers 503 on append failure or missing monitor readiness; installs without the durable surface keep the pre-queue behaviour with one diagnostic. `inboundCatchup` admits recovered candidates through the same queue so catch-up, redelivery, and queued events cannot produce two turns (#258).

## [0.6.1] - 2026-10-17

### Added

- The release workflow now also publishes the verified tarball to npm (`@sprintcx/openclaw-cliq`) with provenance, in addition to ClawHub. The official OpenClaw channel catalog pins an exact npm version plus its integrity hash (#263).
- `docs/REVIEW-DOSSIER.md`: public review dossier for maintainers (package facts, security posture, provenance, maintenance commitment) (#263).

### Changed

- `package.json` now declares built JavaScript runtime entrypoints (`openclaw.runtimeExtensions` = `./dist/index.js`, `openclaw.runtimeSetupEntry` = `./dist/setup-entry.js`). Source entries stay for workspace development. Installed packages no longer depend on TypeScript sources (#263).

## [0.6.0] - 2026-10-16

### Added

- Generated Message and Mention handlers now use **schema v6**: `invokeUrl` runs with `detailed: true` inside `try`/`catch`, reads `responseCode`, and returns exactly one generic content-free fallback `text` ("Your message could not be processed (Ref <eventId>). Please send it again.") when the webhook answers a non-2xx status or the call throws (timeout/transport). A 2xx keeps the eventId-only Map and stays silent; failure replaces it with a text-only Map with the eventId reference embedded in the message. Zoho silently discards `text` when `eventId` is another key in that Map, confirmed on an isolated test bot. There is no retry (durable retry belongs to #261) and no status text, exception details, URLs, or user content. The constructs were live-validated on an isolated Zoho test bot (both handler types accepted the script) before the generator changed. Welcome and Participation handlers keep the fire-and-forget post. Read-back and the confirmation-gated repair mark pre-v6 scripts and v6 scripts without the fallback as `stale_script` (#260).
- The plugin package now bundles a `cliq` companion skill for setup, provisioning, diagnostics, and defect reporting. OpenClaw publishes it to `~/.openclaw/plugin-skills/cliq/` for both ClawHub installs and linked local checkouts; the skill defines an explicit agent protocol for searching and filing issues via native `gh` without wrapper scripts (#274).
- Always-on Cliq channels (`groups.<uniqueName>.requireMention: false` plus a provisioned `participation_handler`) now honour Core's exact `NO_REPLY` silent-turn contract without leaking a thinking placeholder or rewriting it to `⚠️ Couldn't process that message.` Unmentioned channel chatter posts no eager placeholder or progress draft; the Core `NO_REPLY` guidance is attached via `GroupSystemPrompt`; a resolved zero-count dispatch is treated as benign only on those undirected turns. Directed DMs, `@mentions`, and replies to the bot keep today's placeholder and genuine-failure notice. Known other bots listed in `selfSenderIds` remain dropped before dispatch so a second agent cannot ping-pong on the failure bubble (#283).
- The generated Message Handler attachment branch now uses **schema v5**, which replaces the single ambiguous `payload.toString()` stringPart with flat scalar stringParts (`handler`, `handlerSchema`, `message`, `eventId`, `userId`, `userName`, `chatId`, `chatType`) sent alongside the original Deluge FILE objects. Every part value is a flat string or scalar `.get()`, so Deluge never serializes nested Maps or Lists on the wire. Commas, brackets, braces, equals signs, quotes, and line breaks in user captions are transmitted unambiguously within their own multipart boundary without requiring any Deluge-side JSON escaping or custom string routines (#275).

### Changed

- Compatibility matrix now smoke-tests the production runtime 2026.9.8 as well (2026.8.2, 2026.9.3, 2026.9.8, 2026.10.2). `check:sdk-compat` rejects unknown es-module-lexer record shapes and has negative tests (missing subpath, missing symbol, zero imports). A nightly, non-blocking run smokes the newest stable OpenClaw (#301).

### Fixed

- `cliq doctor` checks required send scopes (`dm_send`, `channel_send`, `message_edit`, native typing) against the scope set Zoho reports when it mints the token, instead of warning on every read-only run. A missing scope fails the stage. A reported scope is `granted`, not a probe pass, because Zoho can still reject it at call time. A token response with no scope list stays unverified and still warns. `--outbound-test` remains the optional live send and is no longer required for a green doctor (#306).
- `cliq doctor` can reach `pass` for bot/handler inspection again. Before, every possible reply/forward coverage status (`unknown`, `uncovered`, `declared_unexercised`) forced `warn`, so the stage was permanently degraded on every install. With `channels.cliq.replyContextRecovery.enabled=true` and a user-context `refreshToken`, the plugin recovers reply/quote and forward context from Cliq chat history at runtime, and the stage now reports `recovered_from_history` and passes (the gate mirrors the runtime gate). Known limit: a forward with no caption arrives with an empty `message` and is rejected by the parser before recovery runs (logged as `parser_rejected`). Without recovery the stage still warns, and the remediation now names `replyContextRecovery` instead of the misleading "re-consent `ZohoCliq.Bots.READ`" hint, which is kept only for genuinely unreadable bot/handler facts (#305).
- Load on OpenClaw 2026.10.2: `openclaw/plugin-sdk/infra-runtime`, `channel-message`, and `config-runtime` are no longer exported there, so the channel activity, passive gateway lifecycle, and reply-mode imports moved to `channel-activity-runtime`, `channel-outbound`, and `config-contracts`. The 2026.8.2 build floor is unchanged; one artifact is verified across 2026.8.2, 2026.9.3, and 2026.10.2 (#302).
- Gateway smoke installs a private copy of the plugin on OpenClaw 2026.10+ (a linked checkout fails startup there with "Plugin entry is outside its captured source package"), tolerates the 2026.10.2 package-ownership install warning only for that case, and its stub model ignores the new `OpenClaw runtime context:` message (#303).
- Channel live-edit now recognizes the live Zoho v2 channel lookup envelope `{ url, type, data: { chat_id, channel_id, ... } }` returned by `GET /api/v2/channelsbyname/{name}`. Previously the resolver only inspected the top level or a `channel` wrapper, so valid channel metadata was reported as having no chat id, every channel turn repeated the lookup and warning, and streaming could not edit its draft in place. Truly id-less records are now negative-cached for five minutes before retrying; HTTP/OAuth failures remain immediately retryable (#290).
- Directory user and channel lookups unwrap the live `{ data: [...] }` envelope; `listUsers` and `listChannels` previously missed it, so the directory search returned no users (#299).
- One corrupt inbound event is isolated from the next valid DM; a malformed event no longer poisons the queue for the following message (#295).
- Fresh-host setup accepts `CLIQ_CLIENT_ID` and `CLIQ_CLIENT_SECRET` for `openclaw cliq oauth-exchange` before Cliq config exists, and the local checkout install documents `--accept-capabilities` (#257).
- Handler provisioning treats Zoho HTTP 400 `execution_handler_not_found` as an absent handler that can be created, while unrelated HTTP 400 codes remain blocked (#257).
- Document that a direct REST bot create with `scope: "organization"` can read back as `personal` and requires a visibility change in Bots & Tools; no REST correction is verified (#257).
- The legacy Deluge `Map.toString()` fallback parser (`src/inbound-deluge-repair.ts`) is retained for stale v4 and earlier handlers as a narrow, fail-closed compatibility layer: it accepts only the generated handler envelope in strictly monotonic insertion rank, enforces byte, nesting, and key limits, rejects duplicate and prototype-pollution keys at every depth, and rejects ambiguous delimiter-bearing user text rather than silently restructuring it (#275).
- A group `@mention` of **another** workspace bot is no longer treated as a mention of this bot. Participation/Message payloads can list any bot in `mentions[]`; only this bot's Mention handler, forms/buttons, and mentions matching `botId` / `botName` / `ownSenderIds` count as directed. `selfSenderIds` still drops other bots as senders, but no longer makes a reply to Paula look like a reply to Zora. Unaddressed `/model` chatter on an always-on channel is no longer authorized as a native command. The silent-dispatch fallback ignores Core `failedCounts` so a delivery error is not classified as `NO_REPLY` (#285).

## [0.5.0] - 2026-09-18

### Fixed

- Inbound Message-handler multipart requests are now recognized from their bounded `payload` part when Zoho Deluge omits or mislabels `Content-Type`, instead of being parsed as form fields and dropped before agent dispatch.
- `Content-Disposition` parameters of a Deluge multipart part are now accepted in double-quoted, single-quoted, and unquoted token form; live traffic showed `name=payload` without quotes, which previously fell through the sniffer into form parsing (#270).
- Multipart recovery now accepts LF-only part framing in addition to canonical CRLF framing; a live replay showed Deluge-compatible payloads can reach the webhook with bare `\n` separators (#270).
- Deluge `body: payload` serialized as one multipart field per map entry (`handler`, `handlerSchema`, `message`, `user`, `chat`, `eventId`, `attachments`) is reconstructed even when the request falsely declares `Content-Type: application/json`; live text DMs at 16:53 on 2026-09-16 showed exactly that shape and were previously dropped as `parser_rejected` (#272).
- Deluge multipart bodies whose payload part has no `Content-Disposition` at all (JSON starts immediately after the boundary) are now parsed instead of falling through to form parsing and being dropped as `parser_rejected`; live text DMs at 09:19 on 2026-09-16 showed exactly that shape, with the boundary token surfacing as the first form key (#272).
- Deluge multipart bodies whose part headers run directly into the part content with no blank separator line are now parsed instead of falling through to form parsing and being dropped as `parser_rejected`; live attachment DMs (2026-09-16) showed exactly that framing, with the boundary token surfacing as the first form key (#272).
- Inbound file attachments are no longer dropped as `empty_body` when the Deluge payload carries a raw C0 control character inside a JSON string. Live attachment DMs (2026-09-19 18:22 and 18:50, `content-length=76847`/`76303`) delivered correctly quoted JSON that `JSON.parse` still rejected, because JSON forbids unescaped characters below U+0020 in a string and Cliq forwards them verbatim. Such characters are now escaped in string interiors only, so structural whitespace keeps its meaning; a body without them is left to the existing repairs. Verified live: the same MP3 upload that failed twice was accepted at 19:52 with no `empty_body` (#273).
- The multipart rejection now names the observed part list and the masked shape of the first text part, and persists the unparseable part to an owner-only file under the system temp directory (mode 600, path reported but content never logged or transmitted). The previous message was identical for every framing failure, which forced a guess-and-restart cycle per attempt (#273).
- Deluge `Map.toString()` payloads (bare keys joined by `=`, emitted by the attachment branch for nested maps) are parsed as a fallback when neither `JSON.parse` nor the quote/newline repair applies, and the multipart payload-part sniffer recognizes that shape so the part is identified at all (#273).

### Changed

- **Breaking for doctor JSON consumers:** `openclaw cliq doctor` no longer has `--roundtrip` or `--timeout`. The operator-driven nonce challenge, chat-history polling, roundtrip stage, optional `correlation` report field, and the matching setup-wizard prompt are gone. The JSON schema version is now `2`. Read-only doctor, webhook preflight, handler inspection, and consented one-way `--outbound-test` remain. Native reply/quote/forward coverage stays a real-client check (#267).
- Text-only generated Message, Mention, Welcome, and documented Form handlers now pass the Deluge Map itself to `invokeUrl body:` instead of `payload.toString()`, so Zoho owns JSON escaping. The Message Handler multipart attachment `stringPart` still uses `payload.toString()` until that branch is proven live. Existing installs must repair/re-paste handlers; `handlerSchema` is now `v4` (#259).

## [0.4.0] - 2026-09-15

### Added

- `openclaw cliq provision` provisions config and handlers without a TTY. Secrets are read from the environment rather than argv; without `--yes` the run is read-only, prints the redacted plan, and exits non-zero (#246).
- `openclaw cliq print-handlers` renders the canonical Message and Mention Deluge scripts for the manual console-paste path from the same builder the provisioning flow uses. The configured secret is never printed implicitly; the output carries a `<webhookSecret>` placeholder unless a secret is passed explicitly (#247).
- `openclaw cliq oauth-exchange` converts a self-client authorization code into `channels.cliq.refreshToken` with an atomic write, reports the granted scopes against the combined profile, and never prints the token or the code. `--check` verifies an existing token without writing (#248).

### Fixed

- Direct automation delivery now accepts Core-normalized Cliq targets such as `channel:<uniqueName>` and `user:<id>` in addition to full `cliq:` targets; this prevents `channel:` from being URL-encoded into the Zoho `channelsbyname` path and failing with `request_url_invalid`.
- Incoming Cliq voice notes and file attachments no longer stop at `inbound-media-no-fileid` when Zoho exposes only a generated filename. Attachment normalization now recognizes nested Zoho/Deluge file-id, MIME/name, and download-URL variants (including `params` wrappers and Files-API URLs); URL downloads are restricted to HTTPS on the configured Cliq v2 API origin. The generated Message Handler now forwards the original Deluge FILE objects as multipart data, while retaining JSON metadata and the history-lookup fallback, so the webhook can stage the actual bytes locally even when no API file id is present. Existing installations must repair/re-paste the Message Handler after upgrading; Mention remains attachment-free.
- Deluge-corrupted inbound bodies are now repaired when Zoho varies whitespace or generated-field order after an unescaped multi-line `message` value. Long rejected-body diagnostics preserve a content-masked suffix instead of truncating the structural boundary that explains the failure (#225).
- Native v3 typing no longer posts to channels/groups by default, because Cliq attributes `/chats/{chatId}/activities` to the human refresh-token owner and exposes no bot sender override. New `heartbeat.typing: "off" | "dm" | "all"` defaults to `"dm"`; ambiguous raw chat IDs fail closed, while `"all"` is an explicit opt-in to the human attribution (#222).
- Animated thinking placeholders now remain active during otherwise silent tool/reasoning phases even when partial, block, or progress streaming is enabled, then stop and drain any in-flight frame edit before the first real draft update so animation cannot overwrite generated text (#211).
- Doctor distinguishes an unprovisioned Message/Mention handler (`400 execution_handler_not_found`) from missing `ZohoCliq.Bots.READ` consent, points new bots to handler provisioning, and leaves unrelated failures as unreadable state (#249).

### Documentation

- Bot-creation instructions now match the Zoho API/MCP schema: Cliq assigns `unique_name`; API callers provide `name`, required `scope`, `execution_type`, and `channel_participation` (#243).
- Public-webhook setup documents the domain-free sslip.io/nip.io + Caddy path and its security/availability caveats (#245).
- Handler provisioning warns that Zoho MCP handler sub-resource tools return `400 request_url_invalid`; use direct REST or `openclaw setup` (#250).

## [0.3.0] - 2026-09-09

### Changed

- **Breaking: OpenClaw `2026.8.2` is now the minimum supported runtime.** `2026.8.1-beta.3` is no longer a supported floor: the plugin is now typechecked, built, and smoke-tested against the stable `2026.8.2` release, which is the version this plugin has been exercised on in production. The plugin API range, minimum gateway version, peer dependency, compatibility matrix (`.github/openclaw-compat.json`), and build metadata all state `2026.8.2`. Newer OpenClaw releases are expected to keep working but are not part of the tested matrix. Historical changelog entries, learnings, and recorded live evidence keep naming the version they were actually observed on.

- **Bounded inbound catch-up (issue #229).** Opt-in `inboundCatchup` recovers a direct-chat Cliq record that exists in `GET /api/v2/chats/{chatId}/messages` but never became a webhook turn. It is triggered only by the next admitted DM; first enablement baselines the live native record instead of importing a backlog; later runs require a same-sender/same-text live anchor plus a persisted opaque cursor and dispatch only the bounded gap oldest-first through the existing native-id dedupe gate. There is no timer/polling loop, global Cliq MCP enablement, content-bearing log line, or recovery after an unanchored/failed history read. Requires `ZohoCliq.Messages.READ` on the existing refresh-token grant; Doctor says enabled catch-up is unavailable when that prerequisite is missing.

### Added

- **Tolerant parser and context propagation for Cliq reply and quote context (issue #230).** The inbound quote parser now recognizes parent-message and reply references (`reply_to`, `parent`, `parent_message`, `quoted`, `quoted_message`, `reply_to_message`) both at the payload root and nested under `message` (including through the `params` wrapper), and propagates resolved parent IDs, sender information, and quoted bodies into the inbound context (`ReplyToId`, `ReplyToMessageId`, `ReplyToText`, `ReplyToSenderId`, `ReplyToSenderName`) and the agent envelope. When only the parent ID is provided and a user-context refresh token is configured, the parent text is enriched via `GET /api/v2/chats/{chatId}/messages`. Unverified Deluge handler symbols are explicitly not assumed in the generated handler template to protect against `execution_handler_update_failed`.

- **Doctor roundtrips now exercise multiline, quoted, entity-like text and name the shapes they cannot prove (issue #225).** A consented `openclaw cliq doctor --roundtrip` challenge now requires the complete copied multi-line body — nonce, reserved `example.invalid` email, fictional `+1 202-555-0100`, and quoted string — before it treats inbound delivery as observed; a nonce-bearing first line no longer passes. The report contains no challenge/message content, only the coverage result. Bot/handler inspection also lists literal `payload.put` field declarations for reply/quote and forwarded-message context: missing fields are explicit uncovered gaps, while declarations remain `declared_unexercised` because bot sends cannot synthesize native Cliq forwards or reply relationships. A real-client reply/quote plus forward remains the required live acceptance check.

- **Forwarded messages now reach the agent (issue #223).** A forward's original content is not part of the plain `message` string the bot Message handler delivers, so a caption-less forward was rejected as `invalid payload` and disappeared without a trace — the originating incident saw a business instruction forwarded three times never arrive. The parser now recognizes `forwarded_message` / `forwarded` / `forward` / `original_message` (and camelCase / `forwarded_content` variants, at the payload root, under `message`, and through the `params` wrapper) plus `is_forwarded` markers, promotes the original text to the turn body when there is no caption, renders a `⤷ Forwarded message from <author>` attribution block distinct from the reply quote block, and still dispatches a marker-only `<forwarded message>` turn instead of dropping it. See the new `src/inbound-forward.ts` and learning 146.

- **Bot handlers now return their `eventId` instead of a bare `{}` (issue #231).** The generated Deluge script ended with `response = Map(); return response;`, so *every* row in the Zoho Bot execution log read `output: "{}"` — a delivered message, a rejected webhook, a transport failure and a handler that returned before `invokeUrl` were indistinguishable in the only log Zoho exposes. The 2026-09-05 forward incident had four executions, two agent turns and two missing turns, and `{}` could not explain the difference (issue #227). All three handlers (message, mention, welcome) now echo their generated `eventId`, so a Zoho execution row can be correlated with the gateway's own `evt:` identity. `openclaw cliq doctor` and the provisioning planner report a handler that does not echo it as `stale_script` with a confirmation-gated repair. The response carries the event id only — never the payload, the message text, the webhook secret or any token; the `invokeUrl` HTTP status is deliberately not captured, because a new Deluge symbol risks the permanent, non-retryable `execution_handler_update_failed` that the Mention Handler already demonstrated with `attachments`.

- **Rich, edited and unknown non-text Cliq messages now behave deterministically (issue #233).** An object-form message could carry its body in `content.text` / `description` rather than `text`, and an authenticated message whose `type` was neither `text` nor `file` returned `null` from the parser and disappeared with no turn. Body extraction now also reads `content.text`, `content.description` and `message.content` (attachments included), and an unknown type with no usable text, attachment or form content dispatches a deterministic `<cliq <type> message>` placeholder instead of being dropped. Only safe protocol labels reach the agent context — `CliqMessageType`, `CliqRichText`, `CliqRevision`, `CliqIsEdited` — with the type label normalized and length-bounded; card, location, contact and thumbnail payload objects are never retained. Rich markup is preserved as text rather than converted, because the `rte` shape has no stable webhook contract. No new Deluge symbol is introduced, so no handler faces the permanent `execution_handler_update_failed`. Edits remain correlated by real message id: Zoho supplies no distinct event identity for a revision, so a re-delivered edit is still seen as the same message by the dedupe layer.

### Fixed

- **Media replies no longer display the caption twice when reconciling the live placeholder (issue #237).** The reply caption is already carried by the new Cliq Files-API message. When an editable thinking placeholder is present, the placeholder now carries the visible text instead of duplicating it as the upload caption; non-editable/no-draft cases retain the caption on the attachment. This removes the duplicate text observed in the live end-to-end test on 2026-09-08 while preserving the reply text in every delivery mode.

- **File uploads now use Zoho's Files API instead of the message endpoints, which reject multipart outright (issue #242).** `sendMediaMessage` posted attachments as `multipart/form-data` to `POST /api/v2/bots/{bot}/message` (DM) and `POST /api/v2/channelsbyname/{name}/message` (channel). That contract was only ever held against unit-test mocks. Live probes against `cliq.zoho.com` (2026-09-08) show the real API refuses multipart on those endpoints altogether: with an `attachments` or `file` part it answers `404 operation_failed`, and even a multipart body carrying **no file at all** answers `400` — so the failure was never about the field name. Uploads now go to the dedicated endpoints from Zoho's published OpenAPI document (`files.yml`): `POST /api/v2/bots/{bot}/files` with the binary in `files` and the recipient in `user_id` (not `userids`), and `POST /api/v2/channelsbyname/{name}/files` with the sending bot in the `bot_unique_name` form field. The caption rides in `comments`, which must be a JSON **array** — a bare string is rejected with `input_json_invalid`. Both endpoints authorize with `ZohoCliq.Webhooks.CREATE`, so channel attachments no longer require a user-context refresh token. The success body is `{"user_ids":[…]}` and carries no message id, so `messageId` is normally `undefined`. Verified live: an XLSX reached a real Cliq DM with `HTTP 200`. Without this, the issue #237 / #238 delivery paths were wired correctly but still died at Zoho's 404.

- **`message(action=send)` no longer drops file attachments while reporting success (issue #238).** An agent send carrying `media` / `attachments` was resolved for text, buttons and cards only; the attachment params were unknown to the adapter, so the call fell through to the plain `sendMessage` text path and returned `Sent message to …`. Live evidence (2026-09-08): an XLSX send logged `[cliq] send: dm … textLen=90 api=v3` and the user received text without the file, while the agent had been told the delivery succeeded. A send with one loadable `media` / `attachments[].media` source now loads the bytes through `loadCliqMediaAttachment` (honouring the caller's `mediaReadFile` / `mediaAccess`) and posts them via the v2 multipart `sendMediaMessage`, with the message text as caption and an explicit `media: true` result detail. Attachment shapes Cliq cannot load (buffer/fileId sources), more than one attachment, and media combined with form/buttons/poll/slides/sections/thumbnail are now explicit failures instead of silent text-only sends; an unreadable source or a rejected upload also fails loudly. Text-only sends are unchanged.

- **A successful `message`-tool send no longer leaves an error bubble next to the delivered answer (issue #240).** `cleanupStrayPlaceholder` equated "no block consumed the thinking placeholder" with "the turn failed", but a turn whose visible output goes out through the `message` TOOL never touches the live-edit deliver — so a delivered reply and a dead turn were indistinguishable at cleanup time. Live evidence (2026-09-08): a tool-routed reply logged `send ok: status=200 … messageId=1788872980623` while the placeholder of the same turn was edited to the 33-character `⚠️ Couldn't process that message.`, leaving the user with both the answer and a failure notice. Successful tool sends are now reported through a turn-scoped observer (`observeCliqOutboundSends` / `notifyCliqToolSend`) and, when one targeted this conversation, the redundant placeholder is deleted instead of rewritten. Only TOOL-origin sends count: the plugin's own placeholder, progress-draft and reply sends must never mark a turn as answered, so genuinely failed or empty turns still show the notice and the #91 / #123 regression tests stay green.

- **A reply's `MEDIA:` attachment now reaches the chat instead of being rendered away (issue #237).** Core hands final-block media to the dispatcher's `deliver` as `mediaUrl` / `mediaUrls`, but the inbound wrapper forwarded only `text` and `channelData`, and the live-edit deliver declared `mediaUrl` in its payload type without ever reading it — so the plugin's working v2 multipart path (`sendMediaMessage`, locked by the issue #65 regression tests) was unreachable from a normal turn. Live evidence (2026-09-08): a reply carrying `MEDIA:…/gregor_sprint_crm_pruefung.xlsx` delivered the sentence without the file, and seven days of gateway logs contained **zero** `[cliq] send media` lines. Both fields are now forwarded and posted as attachments, with the reply text as the caption of the first file and overflow text following as plain messages. A Cliq attachment cannot be edited into an existing message, so the thinking placeholder / progress draft is reconciled exactly as the card path does it (edited to the caption, else deleted) instead of being left for the stray-placeholder failure notice. Media on a progress draft is skipped so the preview keeps its own lifecycle, and a media source that cannot be loaded or posted falls back to the text path — a lost attachment never swallows the answer.

- **`user:`-prefixed targets are accepted and bare numeric ids reach the DM they name (issue #239).** `parseCliqTarget` only recognized a direct target in the fully-prefixed `cliq:user:<id>` form. An agent-supplied `user:<id>` was rejected outright (`Unknown target "user:929484733" for Zoho Cliq`), and a bare `<id>` fell through to the documented group default — so a numeric Zoho user id was posted to `/api/v2/channelsbyname/<id>/message` and answered `404 request_url_invalid`, even though the advertised `targetResolver` hint (`<channelUniqueName|userId>`) explicitly invites a bare user id. Provider-less `user:` / `dm:` / `channel:` / `chat:` / `group:` kind prefixes are now parsed as explicit targets, and a bare **all-numeric** id resolves to a direct target (Zoho user ids are numeric; channel unique names never are, so no legitimate channel name is swallowed). Bare non-numeric ids keep the group default, and an unknown provider-less `foo:bar` prefix is still rejected rather than guessed.

- **Corrupt Deluge webhook bodies are repaired instead of dropped (issues #223 / #227).** Zoho's `payload.toString()` does not JSON-escape string values, so any message containing a double quote or line break arrived as structurally-complete but unparseable JSON and died at `JSON.parse`. Live evidence (2026-09-05): a forwarded business instruction arrived as an authenticated 1091-byte POST with the full original text — and was rejected as `empty_body`. Because the generated handler's grammar is known (`"handler":"…","message":"<free text>","user":…`), the webhook now re-escapes the message value at the last structural `","user":` boundary and re-parses; unrepairable bodies log a content-free syntax fingerprint (`shape: …`, words masked, punctuation preserved) in the `empty_body` skip line. A body that already parses is never touched, and the repair cannot force a value the re-parse rejects. See the new `src/inbound-deluge-repair.ts`.

- **Every acknowledged inbound that creates no agent turn now logs a reason at the default level (issue #232).** `POST /cliq/webhook` has many paths that answer `200` without dispatching — self-message protection, dedupe, mention gating, admission, pairing, welcome replays. Most logged at `debug` or not at all, so a default gateway/journald view showed no inbound line even though Zoho had posted successfully. During the 2026-09-05 forward incident that made a short Zoho handler execution with `output: {}` indistinguishable between "the POST never arrived" and "the POST arrived and was silently skipped" (issue #227). Each of those paths now emits exactly one `[cliq] inbound skipped: <reason> (message=… sender=… detail=…)` line at `warn`, drawn from a stable vocabulary — `empty_body`, `parser_rejected`, `self`, `duplicate`, `inflight`, `not_mentioned`, `not_admitted`, `pairing`, `pairing_action`, `welcome_skipped` — that doctor and log pipelines can match on. Identifiers and reason codes only; never message text, display names, email addresses, scripts, tokens, or the webhook secret (the self-message line reports the matched *field name*, not the matched value). Admission and dedupe policy are unchanged. See the new `src/inbound-outcome.ts`.

- **Parser rejects are no longer silent (issue #224).** `POST /cliq/webhook` logged nothing when `parseCliqWebhookPayload` returned `null`, making an unsupported message shape indistinguishable from "Zoho never called us". The reject path now logs the rejection reason (missing `user.id` vs. no usable body vs. textless forward) plus the payload's top-level key names only; never values, never secrets. It uses the shared `inbound skipped: parser_rejected` vocabulary above.

- **An unreadable webhook body no longer disappears (issues #224 / #232).** An authenticated POST whose body was empty or unparseable was the last fully silent drop on the inbound path, so "Zoho posted something we could not read" was indistinguishable from "Zoho never called us". It now logs `inbound skipped: empty_body` with the parse-failure reason and the content length — never the body.

## [0.2.0] - 2026-08-31

### Added

- **Progress-draft delivery is now proven end to end by one complete-turn integration suite (issue #210).** A dispatch-level harness drives the real `dispatchCliqInbound` path — Core reply callbacks, the progress controller, the renderer, and the live-edit transport — against a stateful Cliq client that records one ordered call trace. It covers progress work plus final, absence of `onPartialReply` in progress mode, fast no-flash turns, plan/tool line replacement and truncation, approval wait and resume, no-reply / error / cancellation / benign-skip cleanup, edit-failure final fallback, long-final overflow, the `progress` / `partial` / `block` / `off` matrix, legacy `streaming.preview` resolution, and the absence of duplicate standalone tool-progress messages — asserting message identity, call order, final content, and that no stale progress draft survives. README and the config UI hints now distinguish the four lanes explicitly: `progress` renders Core work events without answer snapshots, `partial` shows answer previews only when the model emits them, `block` is Core block semantics rather than token streaming, and `off` delivers the final normally. Controlled live acceptance on Mara (Tier-1) and Franzi (Tier-2) is still outstanding.

- **Core progress drafts now render and finalize through Cliq's one-message live-edit transport (issue #209).** `streaming.mode: "progress"` converts Core-composed status headlines, plan checklists, and sanitized rolling lines once through `markdownToCliq`, reuses a text thinking placeholder or creates one editable draft, honors the existing edit throttle plus Core `flush`, and caps the temporary status at 5000 characters. Fitting finals replace that draft in place, long finals reuse it for the first chunk, and failed replacements still send the complete final while stale-draft deletion remains best-effort. Card-only finals, no-reply errors, and benign skips retire editable text drafts through the existing edit fallback. Unsupported v2 DM, v3 channel-post, and v3 thinking-card surfaces remain final-only.

- **Progress-mode turns now feed OpenClaw Core's compositor (issue #208).** `channels.cliq.streaming.mode: "progress"` instantiates `createChannelProgressDraftCompositor` and wires Core `onToolStart` / `onItemEvent` / `onPlanUpdate` / `onApprovalEvent` / `onCommandOutput` / `onPatchSummary` / `onNarrationUpdate` into one draft. `onPartialReply` stays on `"partial"` only, so answer snapshots cannot clobber progress before final delivery. Fast turns still honor Core's 1.5s start gate, default standalone tool-progress messages are suppressed while the draft owns them, and reasoning is forwarded only when the existing OpenClaw `reasoningDefault` / session `reasoningLevel` is `"stream"`. End-to-end gateway and isolated live acceptance remain in issue #210.

### Fixed

- **A tiny first streaming snapshot no longer clobbers the thinking placeholder (issue #203).** OpenClaw `onPartialReply` snapshots do fire on some live turns, and the first one can be a single character before meaningful text is formed. A live Mara DM showed the 4-character placeholder replaced by a `textLen=1` edit before growing to the answer. Snapshots are now ignored while the placeholder is still active until one carries more content than the placeholder text itself, so the acknowledgement bubble stays readable until real output arrives.

- **Repeated identical commands no longer collapse to a `syn:` identity when the Deluge payload wraps `eventId` in `params` (issue #204).** The parser now keeps a wrapped `eventId` / `event_id` through the params unwrap, so a live `/new` → `test` → `/new` sequence reaches OpenClaw as distinct `evt:` turns. `openclaw cliq doctor` also fails a matching handler that still omits `payload.put("eventId")`. When OpenClaw Core reports a content-derived duplicate as a zero-count dispatched turn (it keeps `processedOutcome` off the plugin-visible `inbound.run` result on `2026.8.1-beta.3`), the thinking placeholder is deleted instead of rewritten to `⚠️ Couldn't process that message.`

### Changed

- **Cliq streaming config now uses OpenClaw Core's shared mode and progress schema (issue #207).** `channels.cliq.streaming.mode` accepts `"off"`, `"partial"`, `"block"`, and `"progress"`; `streaming.progress` accepts the Core compositor settings, and `minEditIntervalMs` still controls the v2 Cliq edit throttle. Existing unset config keeps today's effective `"partial"` answer-preview behavior. Legacy `streaming.preview: "on" | "off"` remains loadable as `"partial" | "off"`; explicit `mode` wins, and `openclaw doctor --fix` rewrites the legacy key at the root and per-account levels without exposing secrets.

- **README streaming docs now name both switches and the live model matrix (issue #205).** `channels.cliq.streaming.preview` is the Cliq one-message live-edit path and asks Core for block/partial delivery on that turn; `agents.defaults.blockStreamingDefault` is the fleet/global Core default. The working config is both on, `thinking.mode: "placeholder"`, `thinking.animate: "off"`, and a `refreshToken`. Live A/B on Mara (OpenClaw `2026.8.1-beta.3`, plugin `7ab02f9` / 0.1.10): `sprintcx/tier-1` + `thinking=medium` stayed `textLen=4` then one `edit textLen=4097`; `sprintcx/tier-2` grew `4 → 68 → 1269 → 2075 → 2878 → 3493 → 4187 → 4942`. The guarantee is same message plus in-place final; progressive intermediate growth only when the selected model emits intermediate text.

- **The generated Deluge handlers now forward a per-execution `eventId` (issue #196).** Cliq's bot Message Handler exposes no native message or event id, so the plugin previously fell back to a content hash (`syn:`) that made two deliberate identical commands indistinguishable from a redelivery. Inbound identity now resolves as `message.id` → forwarded `eventId` → legacy `syn:` hash, and an `eventId` is treated as a real event: it becomes `MessageSid` and keeps full 30-minute replay protection instead of the 60-second content TTL. Repeating `/new` twice is now two independent turns, while an exact webhook replay is still deduped. **Existing installs must rerun `openclaw setup` (or re-paste both handler scripts)** to pick up the new line; the setup planner detects a missing `eventId` and offers a confirmation-gated repair.

- **README streaming/thinking docs no longer oversell live growth (issue #194).** The operator-facing `thinking` / `streaming` entries are split into short subsections: default preview is block-streaming, not Telegram-style token growth; `onPartialReply` is not guaranteed on OpenClaw `2026.8.1-beta.3`; HTTP 204 is API acceptance only (the Cliq client may keep showing `⏳ …` until the chat is reopened); and `streaming.preview: "off"` / `thinking.mode: "off"` restore a normal message. The 2026-08-29 Mara DM (`textLen=4` → one final `textLen=117`) is the first documented live miss; #175/#185 never recorded a live Cliq round-trip. The issue #185 changelog line described plugin-side snapshot wiring, not a verified default UX.

- **Block-streaming live-edit no longer claims token-level growth on every OpenClaw `2026.8.1-beta.3` turn (issue #195).** The plugin still wires `onPartialReply` into the same Cliq draft. Some openai-completions thinking streams (live: `sprintcx/tier-1` + `thinking=medium`) stamp `openclawDelivery.textPhaseRequiresTerminal` and stay on the placeholder until one final edit ([openclaw/openclaw#132615](https://github.com/openclaw/openclaw/issues/132615)); others (live: `sprintcx/tier-2` + `thinking=medium`) grow in place. See issue #205 for the model matrix.

- **README now documents that named Cliq accounts are outbound/diagnostics-only (issue #191).** Inbound `POST /cliq/webhook` traffic is resolved against the root account only. Running multiple conversational bots still requires a separate gateway deployment per bot, as described in `docs/setup/running-multiple-agents.md`.

- **New installations are now directed to the combined 14-scope OAuth profile first (issue #192).** README §3b recommends one initial consent covering runtime messaging plus bot/handler inspection and provisioning. The 11-scope runtime-only profile remains available as an explicitly minimal alternative, with a warning that Zoho does not add scopes retroactively: expanding it later requires re-consent and a regenerated refresh token.

- **Breaking: OpenClaw `2026.8.1-beta.3` is now the minimum supported runtime (issue #189).** Older OpenClaw versions are no longer supported or tested. The plugin API range, minimum gateway version, peer dependency, compatibility matrix, and current installation guidance now require Beta 3 or later; the build metadata and development dependency remain pinned to exactly `2026.8.1-beta.3`.

- **Block streaming is now the default (issue #181).** An unset
  `channels.cliq.streaming.preview` resolves to `"on"`, so complete response
  blocks live-edit one Cliq message instead of arriving as a single final
  reply. This applies on upgrade too: installs that never set the key change
  behavior without a config edit, and no migration rewrites their config. Set
  `channels.cliq.streaming.preview: "off"` (per account under
  `channels.cliq.accounts.<id>` if needed) to opt out explicitly; an explicit
  `"on"` is unchanged. The edit throttle/coalescing default stays 1000 ms.
  Live-edit still needs a user-context `refreshToken`
  (`ZohoCliq.Messages.UPDATE`) — without one, previews degrade to one normal
  final response and `openclaw doctor` now warns for the default-on case, not
  only for an explicit opt-in.

- **The OpenClaw build floor is now `2026.8.1-beta.3` (issue #156).** Typecheck, build, and the development tree pin that version. At the time of this change, existing installs on `2026.7.1-2` remained supported and runtime-smoked.

### Added

- **Block-streaming live-edit of one Cliq response (issue #175).** `channels.cliq.streaming.preview` controls whether complete response blocks update one message; it now defaults to `"on"` (issue #181), while `"off"` keeps one final reply. The thinking placeholder, when present, is that same message rather than a second progress surface. Preview edits are throttled and coalesced (`streaming.minEditIntervalMs`, default 1000 ms), unchanged content is not sent, and a late edit cannot overwrite newer content. A 429 backs off before retrying the latest preview. Edit failures fall back to one normal final response without failing the turn. Message edit stays on the v2 chat-messages path. Independent of native v3 typing (issue #178); no live Cliq DM round-trip was run in this increment.

- **Native v3 chat typing (issue #178).** `heartbeat.sendTyping` posts `{"action":"typing"}` to `POST /api/v3/chats/{chat_id}/activities` (scope `ZohoCliq.Chats.UPDATE`, success is empty HTTP 204) when a refresh token is configured and a real inbound chat id is known. A user id is never used as a chat id. Pulses are throttled to at most one request every 4.5 s and stop after 60 s; a 429 stops further activity for the rest of the turn; `clearTyping` posts `text_cleared`. Failures never fail or delay the agent turn. HTTP 204 is API acceptance only — Cliq client UI visibility is unconfirmed and currently looks negative. Independent of block-streaming live-edit (issue #175).

- **Required runtime OAuth scope `ZohoCliq.Chats.UPDATE` for native v3 chat typing.** Operators must re-consent the Self Client including this scope and regenerate the refresh token. Previously consented tokens without this scope fail typing with `oauthtoken_scope_invalid`.

- **Doctor can adopt a verified Zoho handler URL when `publicWebhookUrl` is missing (issue #172).** Default `openclaw cliq doctor` stays read-only: if both Message and Mention handlers agree on one valid HTTPS `/cliq/webhook` URL and their secret fingerprints match config, it names that candidate and points at `--adopt-handler-url`. That explicit path runs a full authenticated preflight first, then writes the URL and `inboundVerifiedAt` in one mutation. Disagreement, an invalid URL, a secret mismatch, a failed or inconclusive preflight, a foreign-secret probe, or a write error leaves config unchanged and never mutates Zoho handlers.

- **Guided Cliq onboarding is now one resumable flow (issue #92).** `openclaw setup` integrates the existing capability, SecretRef, provisioning, preflight, doctor, and first-contact work into a single wizard: it checks the installed OpenClaw package against the shared support matrix, names the unavoidable Zoho Self Client and Deluge UI actions, stores newly entered secrets as canonical env-backed SecretRefs, validates generated config, offers the read-only doctor plus an optional consented roundtrip, and prints a machine-readable final report covering config, OAuth, bot, handlers, lifecycle, webhook, admission, and delivery. Reruns preserve existing credentials and handlers unless a change is confirmed. Partial completion reports the next required action; cancelled optional message tests are not treated as failures.

### Fixed

- **Fresh bot provisioning now includes Zoho's required description (issue #193).** `openclaw setup` sends a non-empty `description` in `POST /api/v3/bots`; omitting it is rejected by Zoho with `param_missing`. Zoho still derives `unique_name` from the display name, so the plugin does not send that field.

- **Gateway smoke no longer auto-installs Perplexity from a developer shell (issue #182).** `scripts/smoke-gateway.sh` now unsets `OPENROUTER_API_KEY` and `PERPLEXITY_API_KEY` so OpenClaw cannot auto-enable `@openclaw/perplexity-plugin` from inherited provider credentials and refuse to report the gateway ready.

- **Block-streaming previews now grow during generation, even with `thinking.animate: "off"` (issue #185).** OpenClaw's buffered `deliver()` only flushes coalesced blocks, so a long turn could sit on the static placeholder until one final edit. The inbound path now also forwards `onPartialReply` snapshots into that same Cliq message when Core emits them. Independent of the thinking animator (issue #184). This is plugin-side wiring, not a promise that every model emits snapshots: `sprintcx/tier-1` + `thinking=medium` can still stay on the placeholder until one final edit (issue #195 / openclaw/openclaw#132615); `sprintcx/tier-2` grows in place (issue #205).

- **Thinking animator no longer overwrites the block-streaming preview (issue #184).** With `streaming.preview: "on"` (the default) and `thinking.animate: "dots"`, both loops previously PUT the same Cliq message, so users saw only `💭 .` / `💭 ..` / `💭 ...` until the final answer. The animator now runs only when block streaming is off; the placeholder remains the same draft the live-edit path grows. `thinking.animate` is unchanged for the explicit `streaming.preview: "off"` path.

- **Transient gateway startup failures no longer erase valid inbound
  verification (issue #171).** The public webhook preflight now retries bounded
  `502`, `503`, `504`, connection-refused/reset, and timeout outcomes at the
  method/reachability boundary. A route that becomes ready continues through
  secret enforcement normally; exhausted transient conditions are reported as
  inconclusive with attempt and retry-delay evidence, return a nonzero exit,
  and preserve both `inboundVerifiedAt` and `inboundVerificationFailedAt`.
  Stable route, edge/WAF, and secret-enforcement failures remain definitive.

- **`$NAME` / `${NAME}` env shorthands are resolved instead of used as
  literal credentials (issue #170).** The security audit already classified
  those strings as SecretRefs, but runtime resolution and the staged doctor
  treated them as available plaintext, so OAuth, webhook, and refresh secrets
  could become the placeholder text itself. All three secret-bearing fields
  now coerce the shorthand first, honor `secrets.defaults.env` and provider
  allowlists, report a missing or empty environment value as unresolved, and
  never print the resolved value.

- **Multi-user Cliq bots no longer enter service with a shared DM session
  silently (issue #104).** `channels.cliq.dmPolicy` / `allowFrom` control who
  may contact the bot, but only global `session.dmScope` isolates those users'
  conversation history. OpenClaw resolves an absent `session` block to
  `dmScope: "main"`, including on fresh installs; every sender and every
  channel then collapses into `agent:<agentId>:main`, which can leak context
  between users and leave the shared session's latest delivery route pointing
  at another channel. Setup now shows a prominent privacy warning and offers
  (default no) to set `per-channel-peer`, never silently overwriting the global
  value. `openclaw cliq doctor` covers the absent-session case, and
  `openclaw security audit` emits the critical
  `channels.cliq.session_scope.shared` finding for `open`, `pairing`, wildcard,
  or multi-sender allowlist configurations. Single-sender allowlists and
  disabled DMs are not warned; `per-account-channel-peer` is documented as the
  stricter multi-account option.

- **Canonical structured SecretRefs are accepted again (issue #95).** The
  plugin manifest typed `clientSecret`, `webhookSecret`, and `refreshToken` as
  bare strings in all four schema locations, so the exact shape
  `openclaw secrets apply` writes was rejected with
  `invalid config for plugin cliq: must be string`, while `$ENV_VAR`
  interpolation passed. All three representations — structured SecretRef,
  environment interpolation, and a literal value — are now accepted at the
  channel root and under `channels.cliq.accounts.<id>`, and are verified
  against both supported OpenClaw versions (`2026.7.1-2` and
  `2026.8.1-beta.3`), so no version-gated fallback is needed.
- **`openclaw secrets audit` no longer reports Cliq plaintext as clean.** The
  plugin's secret contract was published under export names OpenClaw's
  contract loader does not read, so it silently registered zero targets: a
  config with three plaintext Cliq secrets audited as `"status": "clean"`.
  The contract is now exposed as `secret-contract-api.ts`, the artifact the
  loader actually resolves. Secrets stored under a named account
  (`channels.cliq.accounts.<id>.*`) are registered too — previously they were
  never scanned even though `apply` would have rewritten them.
- **Setup no longer reports success for a config the gateway would reject.**
  The generated `channels.cliq` section is now validated against the real
  manifest schema using OpenClaw's own validator before setup finishes, and
  fails closed if the validator is unavailable. Validation failures name the
  offending path only; secret values never appear in the message.
- **The advertised compatibility floor matches the range actually tested.**
  `openclaw.compat` and the `openclaw` peer dependency claimed `>=2026.6.6`,
  a version no longer built, smoke-tested, or checked by `check:sdk-compat`.
  Both now state `>=2026.7.1-2`, matching `.github/openclaw-compat.json`.
- **`openclaw cliq doctor` distinguishes an unresolved secret reference from
  an unset field.** A configured-but-broken reference — a missing environment
  variable, an unavailable or mis-sourced provider, or a `file`/`exec` ref
  that cannot resolve at runtime — used to be indistinguishable from an
  optional field that was never set. Each secret is now reported as resolved,
  unresolved, provider-unavailable, plaintext, or absent, identified by
  `source:provider:id` and never by value.

- **OAuth capability evidence is no longer conflated with consent (issue #93,
  including #110).** The capability matrix now distinguishes four outcomes
  instead of three: a capability is `pass` only when a real read-only API call
  succeeded, `not verified` when no safe non-destructive probe exists, and
  `reported from the granted scope set, not proven` when the only real proof
  would mutate Zoho (bot creation). A copied scope string, or a token response
  that echoes a scope Zoho later rejects, can no longer read as proof. Every
  unprobeable capability must now state *why* it cannot be probed, which also
  prevents a destructive "probe" (a real send, a live handler `PATCH`, a bot
  create) from being added later to make an honest gap look green.
  `ZohoCliq.Bots.READ` gained a genuine read-only probe
  (`GET /api/v3/bots?limit=1`).
- **Bot and handler provisioning now fails closed without capability
  evidence.** A failed bot listing is treated as "existence unknown" instead
  of "bot absent", so a token lacking `ZohoCliq.Bots.READ` can no longer
  conclude the bot is missing and create a duplicate on every setup run. When
  the granted scope set is known, a missing `ZohoCliq.Bots.CREATE` or
  `ZohoCliq.Bots.UPDATE` blocks the mutation and names the exact scope and
  regeneration step rather than surfacing a generic
  `oauthtoken_scope_invalid` from Zoho. A read failure after a create no
  longer fabricates a bot record. The gate is one-directional: a missing
  scope blocks, but a present scope never authorises on its own.
- **The setup wizard printed an incomplete scope list.** It hardcoded six
  scopes and omitted `ZohoCliq.Bots.CREATE`, so operators who followed it
  could not provision a bot. The wizard, README §3c, and the multi-agent guide
  now all derive from the capability matrix. Missing-capability warnings quote
  the matrix's per-capability scope and regeneration instructions instead of a
  generic README pointer.

### Added

- **Idempotent bot and handler provisioning from `openclaw setup` (issue #94).**
  Setup now inspects the Zoho-held Message and Mention handlers (plus the
  Welcome handler when the greeting is opted in) and reports a redacted
  read-only dry-run before offering any change. Missing handlers are created;
  when Zoho answers the full-script create with a generic `operation_failed`,
  a minimal handler is created and then completed with `PATCH`, and that
  fallback stays visible in the report. `execution_handler_update_failed` is
  reported as a probable script-validity fault rather than retried, because
  the Mention Handler does not receive the `attachments` parameter. Every
  mutation needs its own explicit confirmation that defaults to no, and each
  write is read back and only reported as successful when Zoho stored the
  configured URL and secret.
  **"Bot exists, handlers exist, URL matches, secret does NOT" is treated as
  a first-class conflict**, never as "already configured, nothing to do": a
  matching unique name is not proof that a bot belongs to this deployment,
  and that exact state otherwise yields a green preflight while real inbound
  traffic is rejected with `401`. An unreadable handler, an unrecognised
  hand-written script, and a bot whose Zoho-derived unique name differs from
  `channels.cliq.botId` all block instead of being overwritten. Handler
  bodies, secrets, and OAuth material never reach the plan, the wizard notes,
  or any report — only SHA-256 fingerprints.

- **Read-only bot/subscription inspection and consented first-contact onboarding
  (issue #99).** `openclaw setup` can now resolve an optional user and channel
  by name, email, id, or handle through the existing directory adapter; show
  the configured bot's documented active state, visibility scope, subscriber
  count, and handler consistency; and send one clearly labeled first-contact
  DM only after a separate explicit confirmation. The result exposes only
  non-reversible redacted chat/message identifiers. Subscriber membership is
  listed only when Zoho grants the bot-creator/organization-admin read;
  unavailable, incomplete, unscoped, or unrecognised data is explicitly
  `unknown` rather than guessed as unsubscribed. The same shared inspector now
  powers doctor stage 5. Setup also exposes the existing greeting behavior as
  an explicit Welcome Handler opt-in, preserves custom greeting text, and
  explains bot discovery/subscription plus channel add, admission, mention,
  and trusted-organization behavior without mutating any real channel.

- **Explicit trusted-organization admission mode (issues #100, #103).**
  Organization-wide deployments can now be declared deliberately via
  `channels.cliq.trustedOrganization.acknowledged`, which `openclaw setup`
  writes only after showing the resulting DM, group, and tool exposure and
  asking for confirmation. The acknowledgement is never inferred from
  `allowFrom: ["*"]` or `dmPolicy: "open"`, and upgrades never modify an
  existing open configuration. `openclaw security audit` keeps reporting an
  unacknowledged wildcard/open policy as critical, and downgrades an
  acknowledged deployment to informational alongside a finding that records
  the deliberate policy; `openclaw doctor` restates the real boundary.
  Group admission is now enforced at the webhook: `groupPolicy: "allowlist"`
  admits only channels listed in `groups`, `disabled` blocks all group
  traffic, and configurations without `groupPolicy` keep the previous open
  behavior. Fresh generic setup offers group access as disabled and resolves
  DM and channel allowlist entries through the existing `openclaw directory`
  adapter; entries the directory cannot resolve are kept exactly as entered
  rather than silently broadened.
  **Runtime organization verification is not implemented, because it is not
  possible:** Zoho Cliq webhook payloads carry no signed tenant claim
  (`user.organization_id` is handler-forwarded JSON) and the directory API
  offers no independent sender-to-organization proof. The enforced boundary
  remains the constant-time verified `x-cliq-webhook-secret` plus the
  installed bot-handler context, and the config, README, doctor, and audit
  wording now say exactly that instead of implying stronger isolation. The
  normalized organization evidence is surfaced on inbound DM, mention,
  welcome, form, and button-callback turns for diagnostics.

- **Multi-agent rollout guide (issue #109).** The setup documentation now
  distinguishes the shared OAuth app and same-org user-context refresh token
  from each agent's dedicated bot identity, webhook secret, public URL, and
  handlers. It also records per-organization data-center selection, the
  setup-scope error and re-consent requirement, and the need to diff an
  existing bot's stored handler URL and secret before treating a matching
  unique name as this deployment.
- **`openclaw cliq webhook-route` (issue #108).** A local, unauthenticated
  check that asks the running gateway whether `/cliq/webhook` is registered.
  Registration is only claimed on a `405` that also carries the plugin's own
  route-signature header, so an unrelated service that rejects `GET` cannot
  pass; every other outcome (unreachable port, a bare `404` a proxy may have
  generated, any unexpected status) is reported as inconclusive with a
  non-zero exit code, so the command is safe as a deploy gate. The report
  always explains why `openclaw plugins inspect cliq --runtime --json` prints
  `"httpRoutes": 0` even for a healthy install: that command loads plugins
  without activating them, so `registerFull` (the only place the route is
  registered) never runs for it. Tracked upstream as
  [openclaw/openclaw#130773](https://github.com/openclaw/openclaw/issues/130773).

### Fixed

- **Webhook preflight resolves the configured bot unique name before reading
  handlers (issue #149).** Zoho handler-management routes require the internal
  `b-…` bot id, while `channels.cliq.botId` normally stores the unique name
  required by message delivery. The preflight now uses the complete paginated
  bot listing to resolve that name, caches the result for the run, and passes
  an already-internal id through without a lookup. Missing or ambiguous
  matches, incomplete listings, API failures, and missing
  `ZohoCliq.Bots.READ` are explicit skipped states rather than false passes;
  their CLI and JSON diagnostics never expose raw API responses, handler
  bodies, webhook secrets, or OAuth tokens.
- **Directory listing no longer sends a query param Zoho rejects, and a failed
  directory read no longer blocks the consented doctor send (issue #146).**
  `GET /api/v2/users` and `GET /api/v2/channels` accept only `limit` (maximum
  100) and the `next_token` cursor; the offset-style `from` the list calls
  added was answered with HTTP 400 `extra_param_found` even on an account
  whose `ZohoCliq.Users.READ` / `ZohoCliq.Channels.READ` probes passed, so
  `openclaw directory`, setup allowlist resolution, and `openclaw cliq doctor`
  all came back empty or failed. The shared request construction now sends
  only the documented params, clamps the page size to 100, and stops when a
  response carries no cursor instead of retrying with an offset — the same
  class of bug fixed earlier for `listChatMessages`. `openclaw cliq doctor`
  additionally treats stage 7 as a target-selection aid: a rejected directory
  read warns (run `degraded`, exit `1`) instead of failing, and the consented
  `--outbound-test` / `--roundtrip` still run against an explicit `--target`.
  Failures in the config, runtime, OAuth, capability, bot-handler, and public
  webhook stages keep blocking the send.
- **Local checkout install is documented with the version-specific `--force`
  rule (issue #126).** `openclaw plugins install --link <path>` is cancelled on
  OpenClaw `2026.8.1-beta.3` unless `--force` acknowledges that the source is
  outside ClawHub trust metadata; the same `--force` is rejected with `--link`
  on the retained runtime baseline `2026.7.1-2`. The README now states both commands, why
  the confirmation exists, that the manifest-id / package-name line is
  expected, and that every later `git pull` on a `--link` install needs a
  rebuild plus a gateway restart.
- **`channels.cliq.enabled` is a valid channel switch (issue #125).** The
  schema now accepts the boolean used by every bundled OpenClaw channel and
  already written by this plugin's setup wizard, instead of rejecting it as
  an additional property. Omitted/`true` keeps current behaviour; `false`
  stops the account from starting while leaving credentials in place.
  `plugins.entries.cliq.enabled: false` still unloads the plugin entirely and
  cannot be overridden from the channel section. The documented
  `channels.cliq.accounts.<id>` shape is now in the schema as well, so a
  multi-account config no longer fails validation for the same reason.
- **A green webhook preflight no longer falsely claims Zoho holds the same
  secret as the gateway (issue #124).** When `botId` and
  `ZohoCliq.Bots.READ` are available, a sixth stage reads the bot's Message and
  Mention handlers, compares SHA-256 fingerprints of their `webhookSecret`
  literals with the resolved config secret, and compares their `webhookUrl`
  with the public URL. A mismatch fails and names the handler without exposing
  either secret. Missing scope, unreadable handlers, hand-written script
  shapes, and missing `botId` are explicitly skipped rather than passed; the
  report warns that the original five stages only prove the configured secret
  works against this install's own endpoint.
- **`ackPolicy: "immediate"` no longer fails every turn with a false gateway
  drain on OpenClaw 2026.8.x (issue #122).** The webhook now reserves the SDK's
  independent admission root with `runDetachedWebhookWork` before writing the
  HTTP 200, so the post-ack continuation remains accepted instead of failing
  with `GatewayDrainingError` / *"Couldn't process that message"*. The helper
  is resolved dynamically for dual-version safety: `2026.7.1-2` keeps its
  working fire-and-forget path, while `>= 2026.8.1-beta.3` uses detached work.
- **Redelivered slow turns no longer show a false failure placeholder (issue
  #123).** When Deluge redelivers a content-derived message after the short
  dedupe TTL while its original turn is still running, the duplicate no longer
  posts a second thinking placeholder; if the runtime reports the benign skip
  after a placeholder was posted, the plugin deletes that placeholder instead
  of editing it into *"Couldn't process that message"*. Genuine failed or empty
  turns still produce the configured failure text.
- **The public webhook preflight now identifies itself explicitly at the edge
  (issue #107).** Every reachability, secret-enforcement, and authenticated
  probe request sends the documented User-Agent
  `openclaw-cliq-preflight/<package-version> (+https://github.com/sprintberlin/openclaw-cliq)`
  instead of relying on Node's runtime-dependent default or sending no identity
  at all — avoiding false diagnostics when an edge WAF blocks unfamiliar bot
  clients before they reach an otherwise healthy gateway. Operators can pass
  `--user-agent <value>` to reproduce Zoho/Deluge's identity, and an HTTP `403`
  is now classified as a probable edge/WAF/bot-rule block with allowlisting
  guidance rather than blamed on the route or reverse proxy.
- **A passing CLI preflight now records the inbound verification (issue
  #106).** `channels.cliq.inboundVerifiedAt` was only ever written by the setup
  wizard, so an operator who configured the channel by hand and verified the
  endpoint with `openclaw cliq webhook-preflight` still saw "inbound: NOT
  verified" — a real proof of reachability was silently discarded. The CLI now
  records `inboundVerifiedAt` on a passing run and the new
  `inboundVerificationFailedAt` on a failing run (clearing any stale
  verification), but **only** when the checked URL is the configured
  `channels.cliq.publicWebhookUrl`: running the command against any other
  endpoint never touches config, `--no-write` keeps it a pure read-only probe,
  and an inconclusive run (upstream `429`, no resolvable secret) preserves the
  previous state instead of destroying a genuine verification. Setup status
  now distinguishes three states — verified, last check FAILED, never checked —
  instead of folding two of them into "NOT verified".
- **Cliq security audit delivery (issue #111).** Route Cliq-specific findings through the channel security adapter so `openclaw security audit` includes them in its default output. `--deep` remains reserved for live gateway probes.
- **Documented and contained the Deluge handler secret exposure (issue #113).**
  Zoho stores the webhook secret as a literal in each handler script and
  returns that script — secret included — to anyone with bot-edit access or
  `ZohoCliq.Bots.READ`; handler creation responses also echo it. The setup
  guide now explains the blast radius, requires distinct per-agent secrets,
  recommends rotation whenever bot-edit access changes, warns that
  `Bots.READ` grants secret-reading power, records Zoho's lack of handler
  secret storage, and cross-links the two-copy drift diagnostic gap in #124.
  A regression audit locks the invariant that plugin tooling never logs
  handler scripts, raw provisioning responses, or configured secret values.
- **`ZohoCliq.Bots.CREATE` added to the capability matrix (issue #110).**
  The setup/maintenance profile previously documented only `Bots.READ` and
  `Bots.UPDATE`, which suffice to inspect bots but not to create one: a token
  consented with the full documented set is issued successfully and still
  fails `POST /api/v3/bots` with `oauthtoken_scope_invalid`. Bot creation is
  now its own `client_credentials` capability, the setup profile is split
  into an inspect-only string (`Bots.READ`) and a provisioning string
  (`Bots.READ,Bots.CREATE,Bots.UPDATE`), the combined consent string
  includes the new scope, and a missing `Bots.CREATE` produces a message
  naming that exact scope. Because creating a bot is destructive, the
  capability is reported from the granted scope set and labelled
  consent-reported, never proven by a live probe.
- **Zoho provisioning guidance now matches the live v3 API contract (issue
  #112).** The setup guide distinguishes the configured bot unique name from
  the internal `b-...` ID required by bot/handler CRUD, records the verified
  create/read/handler endpoint methods and body fields, and no longer claims
  that Message and Mention handlers use byte-identical Deluge. Mention handlers
  must omit the Message Handler's `attachments` block; an
  `execution_handler_update_failed` response can indicate invalid handler
  script references rather than a transient failure.

- **Webhook accounts now report as running, configured, and event-driven
  (issue #98).** A configured Cliq account keeps a passive `startAccount`
  lifecycle so OpenClaw does not treat the webhook transport as `stopped` /
  `health:not-running` and restart it. Status surfaces agree that the
  account is `configured` (the Health table no longer contradicts the
  Channels table for the same credentials), identify the integration as
  `mode: webhook` at `/cliq/webhook`, and populate `lastInboundAt` /
  `lastOutboundAt` after a verified round-trip. The lifecycle resolves
  cleanly on abort; `/cliq/webhook` registration and delivery are unchanged.
- **Pairing Approve/Deny buttons now enforce owner identity (issue #117).**
  Button clicks are short-circuited before the agent turn and may only be
  performed by the DM identity configured in `pairing.notifyOwnerTarget`;
  non-owner, self-approval, channel-target, and unconfigured-owner attempts are
  rejected without revealing whether a code is valid. Approved senders are
  persisted in a plugin-owned store with single-use, one-hour codes, so button
  approval works on both `2026.7.1-2` and `2026.8.1-beta.3` while CLI approvals
  remain honored through the SDK allow-from store.
- **OpenClaw 2026.8 load compatibility (issue #116).** Version-dependent SDK
  pairing approval is resolved dynamically instead of through a static named
  import, and the secret-contract helpers use the SDK subpath shared by
  `2026.7.1-2` and `2026.8.1-beta.3`. The plugin now loads and registers the
  Cliq channel on both versions; where button-based pairing approval is absent,
  the owner receives the portable `openclaw pairing approve cliq <code>`
  command instead of a false success.
- **Repeated identical slash commands no longer disappear for 30 minutes
  (issue #114).** Live Cliq Message Handlers can forward `message` as a bare
  string with no `message.id` or `message.time`, so the plugin derives a
  content-based synthetic id. That id now uses a 60-second dedupe TTL, matching
  Cliq's practical retry window: a short redelivery (including caption-less
  files) is still suppressed, while a deliberate later `/status`, `/new`, or
  other identical command starts a new agent turn. Real message ids and
  plugin-owned event ids retain the 30-minute replay-protection TTL.

### Added

- **Staged Cliq doctor with optional end-to-end roundtrip (issue #97).**
  `openclaw cliq doctor` orchestrates a nine-stage diagnostic over the existing
  static doctor warnings, OAuth capability probes, public webhook preflight,
  and directory listing. Default mode is read-only (no messages, handler
  updates, config writes, or restarts). `--outbound-test` and `--roundtrip`
  require an explicit target, kind, and `--confirm`. `--roundtrip` posts a
  nonce-bearing challenge and waits for the exact nonce reply in the same
  chat, so a completed roundtrip proves the inbound webhook, agent turn,
  configured policy, and outbound reply; a timeout or partial failure names
  the boundary that broke. `--json` emits a documented stable report
  (`schemaVersion: 1`). Exit codes distinguish healthy (`0`), degraded (`1`),
  failed (`2`), and invalid invocation (`3`). Secrets, tokens, auth codes, and
  sensitive response bodies are redacted. The config stage also warns about a
  shared `session.dmScope: main` on a multi-user bot and about
  `ackPolicy: "immediate"`. Bot/handler inspection is used when a subsystem is
  available and otherwise reported as `skipped` (degrading the run) rather
  than guessed — including the Zoho-held webhook-secret comparison that a
  green public preflight cannot see.
- **Declared OpenClaw support range, enforced in CI (issue #118).** The
  supported versions live in a single file (`.github/openclaw-compat.json`).
  A compatibility workflow builds once against the pinned floor and loads that
  identical artifact on every supported version via the real gateway smoke,
  and `npm run check:sdk-compat` fails when any static runtime SDK import
  resolves to a module or symbol missing from a supported version.
- **Public HTTPS webhook preflight (issue #96).** A reusable, non-dispatching
  preflight (`src/webhook-preflight.ts`) validates the whole public path to
  `/cliq/webhook` and reports which boundary failed: URL syntax/HTTPS, public
  DNS, TLS (hostname, validity, chain), route reachability through the reverse
  proxy, `GET` method handling, and shared-secret enforcement (both a missing
  and a wrong secret must be rejected). Redirects and HTML challenge pages in
  front of the route are called out explicitly, because a healthy tunnel does
  not prove that requests reach the origin — as is the OpenClaw web UI, which
  means the request reached the gateway but the plugin route is not
  registered. A `429` from an upstream rate limiter is reported as an
  inconclusive `warn` rather than counted as proof that the secret check ran.
  The authenticated probe must echo the correlation nonce, so an unrelated
  endpoint that merely answers `200` cannot pass. The report has a stable JSON
  shape for reuse by the staged doctor (#97), and secrets are redacted from
  every stage detail, including thrown network errors.
- **Dedicated webhook probe protocol (`src/webhook-probe.ts`).** The preflight
  finishes with an authenticated probe carrying `handler: "openclaw-probe"`.
  The webhook route answers it directly — before welcome/message parsing,
  dedupe, and dispatch — so a successful probe reaches the plugin but never
  creates an agent turn, session entry, outbound reply, or user-visible Cliq
  message. The response echoes a correlation nonce and reports
  `dispatched: false` so callers can assert the no-dispatch guarantee.
- **Setup verifies inbound instead of assuming it.** `openclaw setup` now asks
  for the public webhook URL (stored as `channels.cliq.publicWebhookUrl`) and
  runs the preflight before finishing. Complete credentials alone no longer
  count as inbound-ready: when the endpoint is unreachable or unauthenticated,
  setup reports inbound Cliq as NOT ready and prints the specific failing
  boundary plus a pointer to the setup guide. The verdict is persisted as
  `channels.cliq.inboundVerifiedAt` and surfaced in the channel's setup status
  lines, so the claim survives the wizard run instead of being a transient
  note; a later failing run clears a stale timestamp. The webhook secret is
  resolved through the canonical SecretRef path, so an install configured by
  `openclaw secrets apply` is verified rather than skipped. Neither a crashing
  preflight nor a failing prompter aborts the wizard.
- **`openclaw cliq webhook-preflight <url>` CLI command.** Runs the same
  preflight on demand, defaulting the secret to `channels.cliq.webhookSecret`
  (`--secret` to override, `--json` for the machine-readable report). Exits
  non-zero when inbound is not ready, so it works as a deployment gate.

### Documentation

- **Corrected the documented webhook authentication headers (issue #128).**
  The README claimed the endpoint also accepts `x-webhook-secret` or
  `Authorization: Bearer <secret>` "for convenience". The runtime has always
  enforced single-header authentication and rejects both, so operators who
  followed that note configured a header the gateway answers with `401`. Only
  `x-cliq-webhook-secret` is documented now.
- Added [docs/setup/public-webhook.md](docs/setup/public-webhook.md): how to
  make the webhook publicly reachable, with five options (VPS + reverse proxy,
  Cloudflare Tunnel, an existing reverse proxy, temporary dev tunnels, and
  self-hosted tunnels), secure Caddy and nginx examples with trust-boundary
  notes, and a symptom/cause troubleshooting table. README now links to it
  from the prerequisites, the webhook setup step, and the gateway-reachability
  note.

## [0.1.10] - 2026-08-20

### Documentation

- Added a prominent link identifying the GitHub repository as public and open
  source on both GitHub and the rendered ClawHub package page.
- Replaced repository-relative footer links with absolute GitHub URLs so they
  also work when the README is rendered on ClawHub.
- Updated README image URLs to follow the public `main` branch and removed an
  accidental line of unrelated text.

## [0.1.9] - 2026-08-20

### Added

- **OAuth capability profiles with non-destructive validation (issue #93).**
  A centralized capability matrix (`src/capabilities.ts`) defines every OAuth
  scope the plugin uses, organized into two profiles: **runtime** (DM send,
  channel send, message edit, user/channel lookup, reactions, media, streaming)
  and **setup/maintenance** (bot read, bot/handler update). Each capability
  declares its required grant type (`client_credentials` vs `refresh_token`),
  whether it is optional (degrades features, not messaging), and a
  non-destructive API probe for validation. `openclaw doctor` now warns when
  a configured account is missing `refreshToken` — identifying blocked
  capabilities by name and degraded optional features — instead of silently
  failing at delivery time with `oauthtoken_scope_invalid`. Canonical
  comma-separated scope strings for runtime, setup, and combined profiles are
  documented in README §3b. The `inspectAccount` output now includes
  `scopeProfiles` (runtime/setup/full canonical strings). Grant-type
  requirements are documented for every capability. Optional features
  (reactions, media download, message read, message delete, channel card v3)
  are reported as degraded/skipped when their scopes are missing, not as
  errors that block unrelated messaging.
- **Real OpenClaw gateway ingress integration coverage (issue #102).** The CI
  smoke test now loads the built plugin into an isolated gateway, exercises
  authenticated DM and group webhook delivery, verifies deduplication and
  outbound routing, and checks that credentials never leak into captured logs.

### Fixed

- **Passive webhook accounts now remain running (issue #98).** The Cliq channel
  registers a passive gateway lifecycle task, reports `mode: "webhook"` and
  `/cliq/webhook`, and no longer appears stopped or enters the health monitor's
  restart loop while its HTTP webhook transport is healthy.
- **Webhook ingress fails closed without a configured secret (issue #101).** A
  missing server-side `webhookSecret` returns `503`; a missing or incorrect
  request secret returns `401`. Neither path parses or dispatches the payload.

## [0.1.8] - 2026-08-05

### Fixed

- Missing `channels.cliq.thinking` objects now resolve to the documented
  animated placeholder defaults (`mode: "placeholder"`, `animate: "dots"`).
  OpenClaw applies defaults to fields inside an existing object but does not
  create an omitted parent object, so existing single-account configs silently
  fell back to `off` despite the manifest defaults.
- Top-level single-account configurations are now discovered as the implicit
  `default` account, so deep health checks no longer report Cliq as
  "not configured" while the channel is active and replying normally.
- Status snapshots now accept OpenClaw's redacted `inspectAccount` shape as
  well as the runtime account shape; the previous resolver looked for secret
  credentials in the redacted snapshot and incorrectly marked it disabled.

### Documentation

- Corrected the single-account example: the default account belongs directly
  under `channels.cliq`, not under `channels.cliq.accounts.default`.
- Added an agent-assisted Zoho MCP onboarding and verification workflow, while
  documenting that OAuth credentials and the webhook secret still need to be
  supplied separately.
- Removed a duplicated/corrupted REST API compatibility sentence.

## [0.1.7] - 2026-07-09

### Fixed

- **DM messages are no longer wrongly dropped as duplicates (intermittent "bot went silent" / "command did nothing").**
  A Cliq bot Message handler delivers `message` as a bare string with no
  `message.id` **and** no `message.time`, so the plugin derives a synthetic
  message id. That id hashed only `sender + chat + (time?) + attachments` — for a
  text DM (no time, no attachment) it reduced to a **constant** `hash(sender +
  chat)`, identical for every message a user sent in that chat. With the 30-min
  dedupe TTL, the first message was processed and **every subsequent message was
  dropped as a "duplicate" for 30 minutes** (until a gateway restart cleared the
  in-memory cache) — which looked like random flakiness: `/model` worked once,
  then a follow-up `hallo`/`/model`/`/models` "did nothing" and the bot appeared
  dead. The synthetic id now includes the message **text**, so distinct messages
  get distinct ids and are all processed; a genuine Cliq redelivery of the same
  message still hashes identically and is still correctly deduped. See
  `docs/learnings/110-*`.

- **Slash commands (`/model`, `/models`, `/commands`) now work in Cliq DMs with the thinking placeholder active (issue #91).**
  The SDK's `resolveCommandTurnContext` requires `CommandSource: "native"` and
  `CommandAuthorized: true` on the inbound context to route a message through the
  native command handler (which calls `build*ChannelData` and produces interactive
  buttons). The Cliq plugin only set `CommandBody` — the SDK defaulted to
  `kind: "normal"`, treating `/model` as plain text. The native command handler
  never fired, `deliver` was never called with `channelData`, and the placeholder
  was cleaned up to `⚠️ Couldn't process that message.` The context now sets
  `CommandSource: "native"` + `CommandAuthorized: true` for all `/`-prefixed
  messages (except abort intents, which keep `CommandSource: "text"`).

- **A no-block turn no longer wedges the DM session (issue #91, Part 2).**
  When a turn produced no reply block (agent error, empty response, or a
  mis-routed command), the thinking placeholder was edited to the failure notice
  via a raw `client.editMessage` call that bypassed the live-edit deliver path.
  The SDK's delivery lifecycle never saw a `deliver` call for the turn, leaving
  the session in `state=processing` and queuing all subsequent messages until
  stuck-session recovery (~127 s). The cleanup now routes through the live-edit
  `deliver` callback, which (a) sets `placeholderConsumed`, (b) handles edit
  failures gracefully (delete placeholder + fresh send fallback), and (c)
  completes the delivery lifecycle so the session is released promptly.

- **Command menus (`/model`, `/models`) now deliver as plain text instead of failing the send.**
  Follow-up to #91: with native routing fixed, the model-menu *card* still failed
  live with HTTP 400 — the Cliq REST API rejects the `invoke.bot` button action
  the quick-reply menus rely on (`Unidentified value passed for the 'type' key`
  on both the bot-message and chat endpoints; nested `card.buttons` is rejected
  as `extra_key_found`). `invoke.bot` is the only action that re-posts a slash
  command back to the bot, so an interactive menu is not deliverable on this
  Cliq API — the failed card send left the placeholder as
  `⚠️ Couldn't process that message.` The `cliqCommandsAdapter` now returns `null`
  for the model-menu builders, so the runtime delivers the command's own reply
  **text** (which lists the `/model <provider>/<model>` refs to type) — model
  switching works without the interactive menu. The button builders + their tests
  are retained to restore the menus if Cliq starts accepting `invoke.bot`. See
  `docs/learnings/109-*`.

- **Inbound image/file DM no longer aborts or leaves an orphaned placeholder (issue #88).**
  Three bugs that caused a real Cliq bot-DM image to show `💭 …` then nothing:

  1. **Placeholder cleanup now edits instead of deleting.** Zoho rejects
     `DELETE /api/v2/chats/{chatId}/messages/{messageId}` for bot messages with
     HTTP 400 `message_delete_failed`, so the old cleanup path left an orphaned
     `💭 …`. The cleanup now always edits the placeholder into a user-visible
     notice (`thinking.failureText` or the default `⚠️ Couldn't process that
     message.`); no delete is attempted. The `thinking.failureText` field is
     unchanged — if set, it is used; otherwise the default notice is used.

  2. **`ackPolicy: "immediate"` now handles session-init conflicts gracefully.**
     The `after_dispatch` branch already treated `"reply session initialization
     conflicted"` as a benign transient (warn, ack 200, stop retrying). The
     `immediate` branch logged it as an error. Now both branches handle it the
     same way: warn-level log, no scary error state.

  3. **Empty-id image/file messages now get a stable synthetic message id.** A
     Cliq bot Message handler delivers `message` as a plain string, so
     `message.id` is empty for image/file messages. Without a stable id,
     `MessageSid` was empty and the dispatch path could self-conflict on retries
     (`"reply session initialization conflicted"`). The parser now derives a
     deterministic `syn:<hash>` id from sender + chat + attachments + timestamp
     when the real id is absent, so dedupe and session init are robust. The
     dedupe layer uses the synthetic id directly as the key (the `mid:` path),
     so duplicate/retied deliveries are suppressed instead of self-conflicting.

- **Inbound image analysis requires a vision-capable model or explicit
  `tools.media.image` provider (issue #88, documented limitation).** Plugin
  channels (like Cliq) attach images via `MediaPath` flat fields, which the
  runtime routes through the `media-understanding` describe pipeline. Bundled
  channels (Telegram/Discord) can pass images inline to the LLM directly. When
  the primary model is text-only and no `tools.media.image` provider is
  configured, the describe pipeline fails with `"Model does not support images"`.
  The turn now degrades gracefully (placeholder edited to a notice, no orphan)
  instead of aborting. To get image analysis, configure a vision-capable primary
  model, a `tools.media.image` provider, or ensure a vision-capable model is in
  the fallback chain. See `docs/learnings/106-*.md` for the technical details.

- **Inbound bot-DM image/file upload now works end-to-end (issue #87).** Three
  latent bugs from #84 only surfaced on a real image send:
  1. `listChatMessages` sent an invalid `from=0` query param that Zoho rejects
     with HTTP 400 (`extra_param_found`). Removed — `?limit=N` alone returns 200.
  2. `parseCliqChatMessages` required a `chat_id` on each message object, but
     `GET /api/v2/chats/{chatId}/messages` returns no per-message `chat_id`
     (the chat id is only in the request URL). The parser now accepts the
     request-context chat id as a fallback, so file messages are no longer
     silently discarded.
  3. Downloaded media was written to a plugin-chosen temp dir (`/tmp`) that the
     agent's image tool refused as "not under an allowed directory". The
     download now stages into the media-store `inbound` bucket via
     `saveMediaBuffer` (the SDK's canonical pattern), producing a `media://`
     path the runtime trusts automatically. The vestigial `mediaDir` plumbing
     and dead helpers (`sanitizeFileName`, `inferExt`, `MIME_TO_EXT`) were
     removed.

- **The `apiVersion` manifest schema no longer forces a `"v2"` default that
  silently overrode the per-family code defaults (issue #86).** The manifest
  declared `apiVersion` as a string with `"default": "v2"`; OpenClaw injects
  manifest config-schema defaults at runtime, so the resolved config got
  `apiVersion: "v2"` even when the operator set nothing — which
  `normalizeCliqApiVersionConfig` then read as a GLOBAL `"v2"` override,
  defeating the `dmPost: "v3"` code default shipped in #85. Net effect: the
  v3 bot-DM path (and the thinking-placeholder + DM live-edit-in-place it
  unlocks) was dead unless the operator manually set `apiVersion: "v3"`. The
  schema now accepts BOTH the string global override AND the per-family
  object `{ dmPost?, channelPost?, channelCard?, delete? }` (each
  `enum ["v2","v3"]`), and declares **no default** — so an omitted
  `apiVersion` stays `undefined` through resolution and the code's
  `CLIQ_API_FAMILY_DEFAULTS` apply (`dmPost → "v3"`, the rest `"v2"`). The
  temporary global `apiVersion: "v3"` override on the live bot can now be
  removed so the channel-card / channel-post families fall back to v2
  correctly.

### Added

- **Animated "thinking" placeholder (issue #86).** A new `thinking.animate`
  config optionally cycles the placeholder through text frames on an interval
  while the agent turn runs (Cliq has no native typing indicator — this
  simulates one via periodic edits), then edits it into the final reply when
  the reply arrives. `"off"` (default) is a static placeholder; `"dots"`
  cycles `💭 .` → `💭 ..` → `💭 ...`; `"spinner"` cycles braille-spinner frames
  prefixed with a fixed `thinking…` label; `"custom"` cycles
  `thinking.animateFrames` (a string array — needs ≥2 non-empty entries or it
  degrades to the static placeholder). The interval is
  `thinking.animateIntervalMs` (default 1200 ms, **hard-floored to 800 ms** to
  protect the Cliq edit rate limit) and the total animation duration is capped
  (default 60 s — past the cap the animation stops and holds the last frame).
  The animation reuses the existing `editMessage` path (`Messages.UPDATE`,
  same `refreshToken` precondition as the placeholder itself); a failed frame
  edit stops the animation but never breaks the turn (the reply is still
  delivered). Only one animation runs per in-flight message — it is stopped
  the moment the reply (or failure text) arrives so a late frame edit can
  never clobber the reply. New config fields under `channels.cliq.thinking`:
  `animate`, `animateFrames`, `animateIntervalMs`. No new OAuth scope.

### Fixed

- **The v3 bot-DM send path no longer 400s, and DMs now return the sent
  message id (issue #85).** The v3 "Send a bot message" endpoint
  (`POST /api/v3/bots/{botId}/messages`) requires the recipient key
  **`userids`** (v2-style, no underscore) — the plugin was sending `user_ids`,
  which the endpoint rejected with `extra_key_found`. With `sync_message: true`
  the response carries the sent `message_id` + `chat_id` under
  `message_details.<userId>` (URL-encoded — `…995%20…547`, `%20` = a space);
  the parser now decodes it once so the v2 edit/delete URL builder encodes it
  exactly once (no double-encode / stray `%2520`). This is what the
  `thinking.mode: "placeholder"` acknowledgement and DM live-edit-in-place
  need to edit the placeholder into the final reply; on the broken path they
  silently left an orphaned `💭 …`.

### Changed

- **`apiVersion` is now per-family, and the bot-DM family defaults to v3
  (issue #85).** `apiVersion` now accepts EITHER a string global override
  (`"v2"` / `"v3"` — forces all migratable families) OR a per-family object
  `{ dmPost?, channelPost?, channelCard?, delete? }`. The built-in defaults
  now flip **`dmPost` → `"v3"`** (the sole family where v3 is strictly
  better: it returns the sent message id, unlocking the thinking placeholder
  + DM live-edit-in-place that v2 DM cannot support); `channelPost`,
  `channelCard`, and `delete` stay `"v2"` (v3 channel text post returns no
  message id; v3 channel card posts as the authenticated user, not the bot;
  v3 delete offers no functional win). The bot-DM v3 path uses the *same*
  `ZohoCliq.Webhooks.CREATE` scope as v2 DMs (`client_credentials`, **no
  refresh token needed**), though some orgs may additionally require
  `ZohoCliq.BotMessages.CREATE` — if yours does, restore the v2 path with
  `apiVersion: { dmPost: "v2" }`. Locked families (message edit, reactions,
  media posts, directory listing, file download, channel-chat-id resolution,
  message list) stay on `/api/v2/...` regardless — v3 has no endpoint for
  them (a v3-posted DM is edited via the v2 edit endpoint; that hybrid is
  intended). See README §4 for the full per-family table. There are no
  foreign installations yet, so the default change is safe.

### Fixed

- **Inbound file / image messages sent to the bot no longer fail (issue #84).**
  A Zoho Cliq bot **Message handler** delivers `attachments` as an array of bare
  file-name strings (no file id, no MIME) — unlike the rich *message object*
  the inbound-media path was built against. A caption-less image was rejected
  as `400 invalid payload` (no text, no resolvable attachment); an image with a
  caption dispatched but the file never reached the agent, and a redelivery
  during session init tripped a `reply session initialization conflicted`
  retry storm. Two independent fixes:

  - **Robustness.** The parser now recognizes name-only `attachments` (string
    entries and object entries without an `id`); a caption-less file
    dispatches with a useful body (`<file: <name>>`, or `<file: <name>>` + the
    caption when present) instead of `400 invalid payload`. The dedupe key
    incorporates the attachment names when `messageId` is empty, so Cliq's
    ~20 s retries of the same upload are deduped as `duplicate`/`inflight`
    (acked `200`) instead of re-dispatched. A `reply session initialization
    conflicted` dispatch error is acked `200` so Cliq stops retrying instead of
    looping the conflict.
  - **File-id resolution.** A name-only attachment is enriched with a real file
    id (best-effort) via `GET /api/v2/chats/{chatId}/messages` — the uploaded
    file exists as a `type:"file"` message with `content.file.{id,name,type}`,
    which `downloadAttachment` then fetches. Only attempted when an attachment
    is name-only, a `chatId` is present, and a `refreshToken` is configured; a
    failed resolution degrades to "no media for that attachment" (the name
    still surfaces in the body). Never breaks the turn.

### Added

- **`ZohoCliq.Messages.READ` scope** (refresh-token grant). Required to resolve
  an inbound attachment's file id from the chat-messages list (and to fetch the
  quote/reply parent text). Added to the §3b scope list and the §3c scope
  string; skip it for a text-only bot and inbound images degrade to name-only.

### Changed

- **The §5 Deluge Message/Mention handler now forwards the `attachments`
  argument.** Existing installs that don't update the handler keep working
  exactly as before (text messages unaffected); updating is required for
  inbound image / file messages to dispatch (without it, a caption-less image
  is still `400 invalid payload` and an image with a caption still drops the
  file). The forward guards against a null `attachments` (text-only messages).

## [0.1.6] - 2026-07-07

### Changed

- **Scopes (§3b) and Configuration (§4) reference sections are now lists, not
  tables.** ClawHub renders README tables with `table-layout: fixed` and a very
  narrow (~60px) first column, which char-wrapped the first-column code
  identifiers (e.g. `clientSecret` stacked one letter per line). Rewriting these
  two dense reference tables as bullet lists renders cleanly on ClawHub while
  staying readable on GitHub. The Data centers table is kept (short region names
  in the first column wrap fine). Documentation only — content is unchanged.

## [0.1.5] - 2026-07-07

### Fixed

- **Header logo now renders on the ClawHub package page.** In 0.1.4 the logo
  pointed at an external CDN (`sprintcx.net`); ClawHub proxies README images
  through Vercel image optimization, which rejects non-allowlisted domains with
  HTTP 400, so the logo showed as broken there (the file itself was reachable).
  It now uses the same tag-pinned `raw.githubusercontent.com` URL as the
  screenshots — an allowlisted domain that the proxy optimizes. Documentation
  only; no plugin or runtime behavior change.

## [0.1.4] - 2026-07-07

### Fixed

- **README renders correctly on ClawHub.** The logo and screenshots now use
  absolute image URLs (the logo via CDN, the screenshots via tag-pinned GitHub
  raw URLs) instead of repo-relative `assets/…` paths, which ClawHub could not
  resolve on its package page — the images showed as broken. Separately, the
  **Features** section is now a bullet list instead of a two-column table:
  ClawHub renders README tables with `table-layout: fixed` and a very narrow
  first column, which char-wrapped the feature labels (e.g. "Messaging" became
  "Mess aging"). Purely a documentation/presentation change — no plugin or
  runtime behavior is affected.

### Documentation

- Document the ClawHub publish source-commit gotcha in
  [RELEASING.md](RELEASING.md): a manual publish must pass the **commit** SHA
  (`git rev-parse vX.Y.Z^{commit}`), not an annotated tag's object SHA, or
  ClawHub builds a broken `raw.githubusercontent.com` image URL. CI is
  unaffected — it uses `github.sha`.

## [0.1.3] - 2026-07-07

### Added

- **Cliq Forms — parameter capture (button-click re-entry as structured
  input).** An agent-rendered form's prompt-card button click now re-enters
  as a structured `FormValues` entry on the inbound context (structured
  params for a tool call) rather than plain text. Each prompt-card button
  posts a `__cliq_form__ <fieldName>=<value>` sentinel payload back to the
  bot; the inbound path recognizes the sentinel, parses the
  `<fieldName>=<value>` pair (split on the first `=`, so a value may contain
  `=` or spaces), and surfaces it as `FormValues: { <fieldName>: <value> }`
  on the inbound context — the same surfacing the Cliq platform Form Handler
  path uses, so an agent tool can read the answer as structured data. The
  agent envelope body is the clean `<fieldName>: <value>` rendering (sentinel
  stripped). A button click is a directed action at the bot, so a group form
  response is admitted without a separate @mention, and it bypasses the
  `thinking.confirm` sensitive-keyword gate (a structured submission is an
  explicit action, not free text). Free-text replies to the summary card
  (text / number fields, or overflow select options) are NOT sentinel-
  prefixed and re-enter as ordinary message text. No new OAuth scope, no new
  config field — the structured re-entry is automatic for any
  `message(action=send, form=…)` prompt-card button click. The final
  increment of the Phase 3 "Outbound Cliq Forms" item (sub-part c —
  parameter capture). See README §5c.

- **Cliq Forms — outbound structured-input renderer.** The agent can now
  **solicit** structured input by rendering a form as a native Cliq `prompt`
  card with a button per option — the portable equivalent of a Cliq platform
  Form, emitted on demand. The shared `message` tool accepts a new `form`
  param (`message(action=send, to=…, form={ title?, fields: [{ name, label?,
  type?: "select"|"text"|"number", options?, placeholder? }] })`). Each
  `select` field with ≥2 options becomes a `prompt`-theme Message Card (a
  button per option, capped at 5; extras listed in the card body); `text` /
  `number` fields fold into a single `modern-inline` summary card posted
  first, listing each as a question with a `reply with <name>: <value>` hint.
  Tapping a button posts a `__cliq_form__ <fieldName>=<value>` sentinel back
  to the bot (see the parameter-capture entry above for the structured
  re-entry). An optional `message` param prefixes the first card's text as
  extra context. A degenerate form (no viable fields) returns an error so
  the agent can correct and retry. The `form` param takes precedence over
  `buttons` / `theme` / `slides` when present. No new OAuth scope — prompt
  cards reuse the same card-path scopes (`Webhooks.CREATE` for DM cards via
  `client_credentials`; `Channels.UPDATE` on v2 / `Channels.CREATE` on v3
  for channel cards) the existing `message(action=send, buttons=…)` path
  uses. No new config field. The first increment of the Phase 3 "Outbound
  Cliq Forms" item (sub-part a — the renderer). See README §5c.

- **Form-driven DM pairing approval.** When `dmPolicy` is `pairing`, an
  unknown sender's pairing request can now be approved inline from Cliq
  instead of running `openclaw pairing approve cliq <code>` on the CLI. Set
  the new `channels.cliq.pairing.notifyOwnerTarget` config field to a Cliq
  route target (`cliq:user:<zohoUserId>` / `user:<zohoUserId>` /
  `cliq:channel:<uniqueName>` / `channel:<uniqueName>`; a bare string is a DM
  user id) and the pairing flow additionally posts an approval **prompt
  card** to that target (Approve / Deny `invoke.bot` buttons carrying the
  sender id + pairing code). The owner taps **Approve** to admit the sender
  (the plugin calls the SDK's `approveChannelPairingCode`, writing the
  sender to the channel allowFrom store, and DMs the sender that they were
  approved) or **Deny** to dismiss (the pending request is left in place;
  the sender is re-challenged idempotently if they message again). The CLI
  step keeps working alongside the card. The button click arrives as an
  ordinary inbound message and is short-circuited before the mention /
  admission gates so the owner need not be on the allowlist to approve.
  Optional overrides: `approveLabel` / `denyLabel` / `approvalTitle` /
  `approvedOwnerText` / `deniedOwnerText`. Requires `botId`; no new OAuth
  scope (reuses the card-path scopes). The second increment of the Phase 3
  "Outbound Cliq Forms" item (sub-part b — pairing approval); parameter
  capture (sub-part c) follows. See README §4 (`pairing` config row).

- **Cliq Forms — inbound structured input.** When a Zoho Cliq platform
  **Form** is submitted, the bot's **Form Handler** Deluge script can forward
  the submitted field values to the OpenClaw webhook (`/cliq/webhook`) and
  the plugin now recognizes it as a form submission, synthesizing the
  agent-readable message body from the submitted values (e.g. `Form:
  approval_request\napprover: alice@corp.com\npriority: High`). The raw
  structured values are ALSO surfaced on the inbound context as `FormValues`
  (a string-keyed map) and `FormName` (the form's display name) so an agent
  tool or downstream flow can read them as structured data rather than
  parsing the body text — the foundation for approval / collection flows
  (pairing approval, parameter capture) instead of free-text parsing. A form
  submission is treated as a directed action at the bot: a group form
  submission is admitted without a separate @mention (the same way a reply
  to the bot is). DM admission (`dmPolicy` / `allowFrom`) and self-message /
  dedupe guards apply unchanged; form submissions bypass the `thinking.confirm`
  sensitive-keyword gate (a structured submission is an explicit action, not
  free text to keyword-match — a "reason: delete prod" field does not trip
  the gate). A form whose every field is empty is dropped (no agent-readable
  content). The payload is recognized when `handler: "form"` and/or a non-
  empty `values` object is present (also accepted under `form.values` /
  `form_data` / `formvalues`, including inside a `params` wrapper); field
  values may be primitives, arrays (multi-select), or Cliq `{ label, value }`
  dropdown objects. No new OAuth scope — the Form Handler is a bot handler
  that posts to the webhook over the same `x-cliq-webhook-secret`-
  authenticated transport as Message / Mention / Welcome. No opt-in config
  field — if no form is wired up, no form submissions arrive. The first
  increment of the Phase 3 "Cliq Forms for structured input" item. See
  README §5b for the Deluge Form Handler script + payload reference.

- Confirmation buttons for sensitive actions (`thinking.confirm`): when
  `thinking.mode === "card"` and `thinking.confirm` is set (`"sensitive"` or
  `"always"`), a sensitive inbound message is gated behind an explicit
  Confirm / Cancel button card instead of dispatching the agent immediately.
  A `prompt`-theme Message Card titled `thinking.confirmText` (default
  `⚠️ Confirm action?`) with `thinking.confirmLabel` / `thinking.cancelLabel`
  buttons (defaults `Confirm` / `Cancel`) is posted and the agent turn is
  held until the user taps a button. **Confirm** re-posts the original
  message (prefixed with a `__cliq_confirm__` sentinel) so the next webhook
  call dispatches the agent with the gate skipped (no re-prompt loop);
  **Cancel** posts a `__cliq_cancel__` sentinel that short-circuits the turn
  with `thinking.cancelledText` (default `🚫 Cancelled.`) and no agent
  dispatch. The button clicks arrive as ordinary inbound messages via the
  bot's Message handler (`invoke.bot`) — no Cliq Context handler is required,
  so this works with the existing Deluge webhook wiring. `"sensitive"` mode
  matches the cleaned message against `thinking.confirmKeywords` (case-
  insensitive word-boundary match; defaults to a conservative destructive-
  verb list — `delete`, `drop`, `reset`, `wipe`, `purge`, …); `"always"`
  gates every turn (apart from abort intents and Confirm re-dispatches).
  Messages longer than 1500 chars bypass the gate (cannot be safely encoded
  in the confirm button payload). The gate is a UX guardrail, not a security
  boundary — the agent's own tool / permission policy still applies to the
  confirmed action. A failed confirm-card post is swallowed + reported and
  falls through to a normal dispatch. New optional `thinking.confirm`,
  `thinking.confirmKeywords`, `thinking.confirmText`, `thinking.confirmLabel`,
  `thinking.cancelLabel`, and `thinking.cancelledText` config fields (under
  `channels.cliq.thinking`, card-mode only). No new OAuth scope (reuses the
  card-path + `Messages.UPDATE` scopes). Completes the Phase 3 "interactive
  status card: confirmation buttons for sensitive actions" item.
- Status card phase transitions (`thinking.mode === "card"`): the status
  card now advances its title through explicit phases as the turn runs rather
  than only swapping for the reply. The card is first posted with the
  "thinking" phase title (`thinking.thinkingText`, default `💭 thinking…`),
  then edited in place to the "generating" phase title (`thinking.text`,
  default `Generating…`) right before the agent turn dispatches, and finally
  edited into the reply text when the reply arrives (the existing
  edit-into-reply path). The thinking→generating edit reuses the v3
  `modern-inline` card renderer and the existing `editMessage` path; it is
  best-effort (swallowed + reported on failure, never breaks the turn) and
  resolves the chat id lazily for group posts (cached on the client). The
  `failed`/no-reply tail (edit to `thinking.failureText` or delete) is
  unchanged. New optional `thinking.thinkingText` config field (under
  `channels.cliq.thinking`, card-mode only, default `💭 thinking…`). No new
  OAuth scope. The second increment of the Phase 3 "interactive status card
  (thinking → generating → done)" item — the phase transitions.
- Thinking status card mode (`thinking.mode === "card"`): a new instant-
  acknowledgement style that posts a v3 Message Card status indicator (a
  `modern-inline` card titled with `thinking.text`, default `Generating…`)
  instead of the plain-text `💭 …` placeholder. On `apiVersion: "v3"` this is
  a real card posted via `CliqClient.sendCard` (DM via
  `POST /api/v3/bots/{botId}/messages` with scope `ZohoCliq.Webhooks.CREATE`,
  channel via `POST /api/v3/channels/{name}/message` with scope
  `ZohoCliq.Channels.CREATE`); on v2 it degrades to the plain-text placeholder
  (v2 has no buttonless card). The card becomes the `initialDraft` the
  existing live-edit flow replaces — when the reply arrives the card is edited
  into the reply text in place (when the edit API accepts a card→text swap) or
  deleted + the reply sent fresh (the existing edit-failure fallback); on a
  no-reply turn the card is edited to `thinking.failureText` or deleted (the
  existing cleanup path). Same gating as `placeholder` mode: a no-op when
  `streaming.preview` is `"on"`, when no `refreshToken` is configured, or for
  an abort-intent turn. No new OAuth scope (reuses the card-path +
  `Messages.UPDATE` scopes). The first increment of the Phase 3 "interactive
  status card (generating → done)" item — the "generating" card surface.
- Thinking-placeholder cleanup on no-reply turns: when the instant-
  acknowledgement placeholder (`thinking.mode === "placeholder"`) is enabled
  and the agent turn ends **without producing a reply** (the turn threw, or
  the dispatcher flushed no blocks), the untouched `💭 …` placeholder is no
  longer left stray. New optional `thinking.failureText` (string, under
  `channels.cliq.thinking`) edits the placeholder into an explicit failure
  indicator (e.g. `⚠️ No reply generated.`) instead of deleting it; when
  `failureText` is unset (the default), the placeholder is **deleted** so no
  stray `💭 …` lingers (consistent with the existing "no stray placeholder"
  contract on edit failure). The cleanup runs in a `finally` so a throwing
  `inbound.run` still cleans up; the failure-text edit falls back to a delete
  if the edit is rejected, and a failed cleanup is swallowed + reported via
  `onError` (`kind: "thinking-placeholder-cleanup"`) so it never breaks the
  turn. Group/channel placeholders resolve the chat id lazily before cleanup
  (the send response carries no chat id). The feature reuses the existing
  `ZohoCliq.Messages.UPDATE` scope (no new OAuth scope). Exposed
  `getLiveEditPlaceholderConsumed(deliver)` on the live-edit deliver for the
  inbound path to detect the untouched-placeholder case. The first increment
  of the Phase 3 "interactive status card (thinking → generating → done /
  failed)" item — the "failed" tail.
- REST API v3 Message Card `modern-inline` `sections` + `thumbnail`
  (issue #73): the remaining v3 Message Card surfaces per
  <https://www.zoho.com/cliq/help/restapi/v3/messagecards/>. Both are
  `modern-inline`-only in-card fields (NOT top-level slides — they nest
  inside `card` alongside `title` / `buttons`) and are ignored for `prompt` /
  `poll` themes and on v2. `thumbnail` (string) is a publicly accessible HTTPS
  URL shown in the card header next to the title; non-HTTPS / empty / over-
  length URLs are dropped silently. `sections` is an array of
  `{ title?, fields: [{ title, value }] }` labeled field groups; the renderer
  (`normalizeV3Section` / `normalizeV3Sections` in `src/v3-card.ts`) clamps
  section titles + field values, drops fields with an empty title OR value,
  drops empty sections, and caps sections (10) + fields-per-section (50) at
  defensive limits — invalid entries never fail the whole send. Wired behind
  `apiVersion: "v3"` in `CliqClient.sendCard` for BOTH the channel
  (`POST /api/v3/channels/{name}/message`, scope `ZohoCliq.Channels.CREATE`)
  and DM (`POST /api/v3/bots/{botId}/messages`, scope
  `ZohoCliq.Webhooks.CREATE`) v3 paths via new optional `thumbnail` + `sections`
  fields on `SendCardMessageOptions` / `CliqV3CardInput`. The agent-facing
  surface is the shared `message` tool: `message(action=send,
  thumbnail="https://…", sections=[{ title, fields: [{ title, value }] }])`
  attaches a header image + labeled field groups to a card send (combined with
  `buttons` / `theme` / `pollOptions` / `slides` / `message` text as usual);
  on v2 / unconfigured v3 the fields are ignored. No new OAuth scope (reuses
  the existing card-path scopes).
- REST API v3 Message Card supporting-content `slides` (issue #70): the
  remaining v3 Message Card slide surfaces per
  <https://www.zoho.com/cliq/help/restapi/v3/messagecards/>. `slides` is a
  top-level array that sits alongside `card` (NOT nested inside it) and is
  compatible with ALL card themes (`modern-inline`, `prompt`, `poll`). Each
  entry is a discriminated-union `{ type, title?, ... }` block whose `data`
  payload structure is per-type: `table` (`{ headers: string[], rows:
  Record<header,string>[] }` — a data table), `list` (`string[]` — a bulleted
  list), `label` (`Array<{ label, value }>` — key/value pairs), `images`
  (`string[]` — publicly accessible HTTPS image URLs; non-HTTPS dropped), and
  `text` (`string` — a plain / formatted text block). The renderer
  (`normalizeV3Slide` / `normalizeV3Slides` in `src/v3-card.ts`) validates +
  clamps each slide (drops empty headers / list items / label pairs, enforces
  HTTPS-only image URLs, caps headers/rows/items/images/slides at defensive
  limits, ellipsizes over-length cells + titles) and silently drops invalid
  slides so a malformed slide never fails the whole send. The input `slides`
  are appended to the payload's `slides` array AFTER the text-remainder slide
  derived from the card `text` (so a card with a multi-line body + a table
  slide emits `[ { type: "text", data: <remainder> }, { type: "table", ... } ]`).
  Wired behind `apiVersion: "v3"` in `CliqClient.sendCard` for BOTH the channel
  (`POST /api/v3/channels/{name}/message`, scope `ZohoCliq.Channels.CREATE`)
  and DM (`POST /api/v3/bots/{botId}/messages`, scope
  `ZohoCliq.Webhooks.CREATE`) v3 paths via a new optional `slides` field on
  `SendCardMessageOptions` / `CliqV3CardInput`. The agent-facing surface is
  the shared `message` tool: `message(action=send, slides=[{ type: "table",
  headers: [...], rows: [...] }, ...])` attaches structured content to a card
  send (combined with `buttons` / `theme` / `pollOptions` / `message` text as
  usual); on v2 / unconfigured v3 the slides are ignored. No new OAuth scope
  (reuses the existing card-path scopes).

### Changed

- Directory list calls (`listUsers`, `listChannels`) now follow the v3
  `next_token` cursor convention. v3 standardizes ALL list endpoints on a
  two-token model (`next_token` for paging, `sync_token` for incremental
  sync); v2 used six different tokens and the directory endpoints stayed on
  v2 (v3 has no org-directory equivalent — see learning 094). The new
  `paginateList` helper (`src/pagination.ts`) follows a `next_token` cursor
  when the v2 response carries one (v2 `next_token` was one of its six
  tokens) and falls back to `from`/`limit` offset pagination otherwise, so
  the directory is forward-compatible with v3's standardized pagination
  model and is the primitive the future v3 CRUD list endpoints (Phase 4)
  will build on. No config change; behavior is strictly more correct for
  Zoho orgs whose v2 endpoints return a `next_token`.

### Changed

- Outbound error classification + the data-center hint now parse the v3
  `{"message":"…"}` error envelope (issue #67). v3 endpoints return a
  consistent JSON error envelope whose auth-failure phrasings differ from
  v2's tokens (a v3 401 is `Request was rejected because of invalid
  AuthToken.` and a 403 is `The user does not have enough permission…`),
  so the previous pattern set — which matched raw substrings like
  `invalid_token` / `unauthorized` — never fired for v3: a non-EU account
  hitting the EU endpoints via a v3 endpoint got an opaque error with no
  `verify your Zoho data center` pointer. The new `parseCliqErrorBody`
  helper extracts the `message` field; `appendCliqDataCenterHint` and
  `classifyCliqSendResponse` now match patterns against both the raw body
  and the extracted message, and `CliqSendError` exposes an `errorMessage`
  field carrying the extracted text. v2 opaque-string bodies are passed
  through unchanged.

### Changed

- Confirmed channel media posts (`sendMediaMessage`) stay on the v2 multipart
  endpoints indefinitely regardless of `apiVersion` (issue #65). v3 has no
  byte-upload surface — the v3 Messages post endpoints take a JSON
  `{ text, reply_to?, sync_message? }` body with no `attachments` field, v3
  has no Files API, and the only v3 image option is a Message-Card `images`
  slide that accepts public HTTPS image URLs only (no raw bytes) via the
  Message-Card channel endpoint, which posts as the authenticated user (not
  the bot) and needs the user-context refresh token. That path is strictly
  worse than the v2 multipart path (bot sender identity, raw bytes, any MIME
  type), so `CliqClient.sendMediaMessage` stays on `/api/v2/...` for both
  DMs and channel posts even when `apiVersion === "v3"` (locked by a
  regression test in `src/channel.test.ts`). The §3c / §4 v3 opt-in notes in
  the README now state this explicitly. No behavior change — media already
  used the v2 path; this just documents the v3 dead end.

### Added

- REST API v3 `poll` Message Card theme (issue #64): the third v3 Message
  Card theme (alongside `modern-inline` and `prompt`) per
  <https://www.zoho.com/cliq/help/restapi/v3/messagecards/>. The `poll`
  theme renders a voting card — a `title` (the poll question, ≤200 chars,
  same first-line split as the other themes) plus 2–10 `options` (each
  `{ text }`, ≤100 chars). Cliq tracks live vote counts + percentages
  **natively** — a vote does NOT post anything back to the bot (votes are
  counted in-place by Cliq, not surfaced as an inbound message), so poll
  options are NOT action buttons (the `buttons` field is ignored for a
  poll). `options` is REQUIRED (min 2) per the v3 docs, so the renderer
  returns `null` when fewer than 2 options survive (empties / whitespace
  dropped before counting; options capped at 10, over-length clamped to
  100 chars with an ellipsis) and the caller falls back to the v2 /
  plain-text path (never emits an invalid card). The top-level `text`
  fallback and `slides` (a `text` slide carries the body remainder) apply
  exactly as for the other themes. Wired behind `apiVersion: "v3"` in
  `CliqClient.sendCard` for BOTH the channel
  (`POST /api/v3/channels/{name}/message`, scope `ZohoCliq.Channels.CREATE`)
  and DM (`POST /api/v3/bots/{botId}/messages`, scope
  `ZohoCliq.Webhooks.CREATE`) v3 paths via a new optional `pollOptions`
  field on `SendCardMessageOptions` / `CliqRenderedCard` (a string array;
  `theme: "poll"` selects the theme). The agent-facing surface is the
  shared `message` tool: `message(action=send, theme="poll",
  pollOptions=["A","B",...])` posts a poll (the `message` text is the poll
  question; on v2 / unconfigured v3 it degrades to plain text). The
  `message` tool schema is `null` (params flow through regardless), so the
  new `theme` + `pollOptions` params are documented in the agent prompt
  hints instead. No new OAuth scope (the `poll` theme reuses the same
  scopes as the other card themes: `Channels.CREATE` for channel cards,
  `Webhooks.CREATE` for DM cards). See README §4.

- REST API v3 `prompt` Message Card theme (issue #63): a second v3 Message
  Card theme (alongside the existing `modern-inline`) per
  <https://www.zoho.com/cliq/help/restapi/v3/messagecards/>. The `prompt`
  theme renders a focused quick-reply card — a `title` (the question / alert
  text, ≤200 chars, same first-line split as `modern-inline`) plus 1–5
  action buttons (no `sections` / `thumbnail`, which are `modern-inline`-
  only). `buttons` is REQUIRED for a `prompt` (min 1) per the v3 docs, so the
  renderer returns `null` for a buttonless prompt and the caller falls back
  to the v2 / plain-text path (never emits an invalid card). The same
  v2→v3 button action mapping (`openurl` → `open.url`, `invoke` →
  `invoke.bot` carrying `{ bot_name, message }`), v3 limits (title ≤200
  chars, max 5 buttons, label ≤30 chars), top-level `text` fallback, and
  `slides` (a `text` slide carries the body remainder) apply. Wired behind
  `apiVersion: "v3"` in `CliqClient.sendCard` for BOTH the channel
  (`POST /api/v3/channels/{name}/message`, scope `ZohoCliq.Channels.CREATE`)
  and DM (`POST /api/v3/bots/{botId}/messages`, scope
  `ZohoCliq.Webhooks.CREATE`) v3 paths via a new optional `theme` field on
  `SendCardMessageOptions` / `CliqRenderedCard` (`"modern-inline"` default).
  The slash-command quick-reply buttons emitted by `src/commands.ts`
  (`/models`, `/model`) now set `theme: "prompt"` on their `cliqCard`
  channel-data marker so they render as a Cliq quick-reply prompt under v3
  (the v2 path ignores the field and keeps the raw `buttons` array — no
  behavior change on the default). No new OAuth scope (the `prompt` theme
  reuses the same scopes as `modern-inline`: `Channels.CREATE` for channel
  cards, `Webhooks.CREATE` for DM cards). See README §4.

- REST API v3 opt-in for DM card/button posts (issue #60): the v3 path for
  sending interactive cards (buttons) to a **DM** recipient. Under
  `apiVersion: "v3"`, `CliqClient.sendCard` routes a DM card through the v3
  "Send a bot message" endpoint `POST /api/v3/bots/{botId}/messages` — the
  SAME endpoint the v3 DM **text** post uses — with a top-level `card` field
  carrying the `modern-inline` Message Card body rendered by `src/v3-card.ts`
  (the renderer introduced for v3 channel cards). The v3 bot-message endpoint
  accepts a `card` object directly and posts **as the bot** (sender identity
  preserved — the bot unique name is in the URL path, unlike
  `POST /api/v3/chats/{chatId}/messages` which posts as the authenticated
  user), so **no chat-id resolution is needed**: recipients are addressed via
  `user_ids` (comma-separated), exactly like the v3 DM text post. The scope is
  `ZohoCliq.Webhooks.CREATE` (obtainable via `client_credentials` — **no
  refresh token required** for DM cards in v3 mode, unlike v3 *channel* cards
  which need the user-context `Channels.CREATE` scope). `sync_message: true`
  is set so the response carries `{ data: { message_id, chat_id } }`
  (unwrapped by `parseCliqMessageRef`), giving live-edit streaming for DM
  cards the message id without the nested `message_details` parse the v2
  path needed. The same v2→v3 button mapping, v3 limits (title ≤200 chars,
  max 5 buttons, label ≤30 chars), and "fall back to v2 when the v3 renderer
  yields no payload" contract as v3 channel cards apply. The v2 default is
  unchanged (DM cards use `POST /api/v2/bots/{botId}/message` with `userids`
  + top-level `buttons`). No new OAuth scope (DM cards reuse
  `ZohoCliq.Webhooks.CREATE`). See README §3c and §4.

- REST API v3 opt-in for channel card/button posts (issue #59): the Phase 3
  v3 **Message Cards** renderer. A new `src/v3-card.ts` module converts the
  plugin's existing v2 card/button shape (`CliqButton` / `CliqRenderedCard`)
  into a v3 `modern-inline` Message Card payload per
  <https://www.zoho.com/cliq/help/restapi/v3/messagecards/> — a `card` object
  with `theme: "modern-inline"`, a `title` (first line of the card text,
  ≤200 chars), optional `slides` (a `text` slide carrying the remainder when
  the body text exceeds the title), and action `buttons`. The v2 button
  action mapping: `openurl` + `url` → `{ type: "open.url", data: { web: url } }`;
  `invoke` + `data` (the slash command / message text the Deluge Message
  Handler receives) → `{ type: "invoke.bot", data: { bot_name, message } }`
  (the closest v3 analog, which posts `message` back to the bot so the
  Deluge handler receives it — same loop as v2 `invoke`). v3 limits honored:
  title max 200 chars, max 5 buttons per card (vs v2's 10), button label max
  30 chars. Wired behind `apiVersion: "v3"` in `CliqClient.sendCard` for the
  **channel** (non-DM) path: when `apiVersion === "v3"` and the send targets a
  channel, the card routes through `POST /api/v3/channels/{name}/message`
  (note: `channels`, NOT `channelsbyname`, and singular `message`) with the
  `ZohoCliq.Channels.CREATE` scope (user-context, refresh-token grant — same
  constraint as `Channels.UPDATE`, so a `refreshToken` is still required for
  channel cards in v3 mode) and the `modern-inline` Message Card body. DM
  cards in v3 mode route through the v3 bot-message endpoint's `card` field
  (see the dedicated DM card entry below). When the v3 renderer yields no payload (no text AND all
  buttons dropped during conversion — e.g. all `action: "api"`), the send
  falls back to the v2 path so a degenerate card never fails. The v3 Message
  Card docs do not document a `bot_unique_name` query param, so a v3 channel
  card posts **as the authenticated user** (the OAuth client owner), not as
  the bot — a behavior difference from the v2 channel card path; users who
  need bot sender identity for cards stay on `"v2"`. The 2xx response is
  `{ data: { id, card: {...} } }` (the existing `parseCliqMessageRef` already
  unwraps the v3 top-level `data` wrapper and reads `id`). This is the fourth
  increment of the incremental v3 migration (one endpoint family at a time,
  keeping v2 as the default so the core never regresses): channel media
  posts, message edits / list, reactions, directory, file download, and
  channel-chat-id resolution stay on v2 until their own increments. New
  OAuth scope `ZohoCliq.Channels.CREATE` added to README §3b (scope table)
  and §3c (scope string) — only needed when `apiVersion: "v3"` is set AND you
  send cards to channels; the v2 channel card path reuses `Channels.UPDATE`,
  so if you stay on the `"v2"` default you can skip it. See README §3c and §4.

- REST API v3 opt-in for message delete (issue #56): extending the existing
  `apiVersion` config (`"v2"` (default) | `"v3"`) to also cover the message
  **delete** family. When set to `"v3"`, message deletes route through the v3
  "Delete multiple messages" endpoint
  `DELETE /api/v3/chats/{chatId}/messagess?message_ids=<id>` (the path's
  triple-s `messagess` is the published v3 path, not a typo) instead of the v2
  `DELETE /api/v2/chats/{chatId}/messages/{messageId}` endpoint. v3 Messages
  has NO single-message delete endpoint — only the bulk one — so a single
  delete is a 1-element delete-multiple call. The v3 endpoint uses the
  `ZohoCliq.Messages.DELETE` scope, a user-context scope the
  `client_credentials` grant cannot obtain a usable token for (same
  constraint as `Messages.UPDATE` — see issue #27), so the path routes through
  the refresh-token grant and still requires `refreshToken` to be configured
  (the v2 delete path reuses `Messages.UPDATE`, so the `"v2"` default is
  unchanged). The v3 2xx response is a per-message result list
  `{ type: "message.delete_result", data: [{ id, status, error? }] }` where
  `status` is `"success"` or `"failed"`; for a 1-id delete the response
  carries exactly one entry, and success is `data[0].status === "success"`.
  A 2xx with no/empty/unmatched data is treated as a logical failure
  (returns `false`) — the caller (live-edit best-effort placeholder cleanup,
  message-action `delete`) degrades gracefully, matching the v2 delete
  contract; a non-2xx is classified + retried by `withSendRetry` (transient
  429/5xx retried with backoff, 4xx fatal → throws `CliqSendError`). This is
  the third increment of the incremental v3 migration (one endpoint family
  at a time, keeping v2 as the default so the core never regresses): channel
  card / button posts, channel media posts, message edits / list, reactions,
  directory, file download, and channel-chat-id resolution stay on v2 until
  their own increments. Confirmed against the v3 OpenAPI / REST docs that v3
  Messages has no single-message edit or get endpoint (only delete-multiple,
  post, forward, search) and v3 Chats has no message operations at all, so
  the v2 edit + list-by-chat paths stay v2 indefinitely (dead end for v3).
  Per-account overrides supported (one account can pilot v3 while others
  stay on v2). New OAuth scope `ZohoCliq.Messages.DELETE` added to README §3b
  (scope table) and §3c (scope string) — only needed when `apiVersion: "v3"`
  is set; consent it alongside the existing scopes. See README §3c and §4.

- REST API v3 opt-in for bot DM posts (issue #55): extending the existing
  `apiVersion` config (`"v2"` (default) | `"v3"`) to also cover the bot **DM**
  send family. When set to `"v3"`, bot DMs route through the v3 "Send a bot
  message" endpoint `POST /api/v3/bots/{botId}/messages` instead of the v2
  `POST /api/v2/bots/{botId}/message` endpoint. The v3 endpoint posts **as the
  bot** (sender identity preserved — the bot unique name is in the URL path,
  unlike `POST /api/v3/chats/{chatId}/messages` which posts as the
  authenticated user), uses the `ZohoCliq.Webhooks.CREATE` scope obtainable
  via `client_credentials` (so **no user-context refresh token is required**
  — same as v2 DMs and v3 channel text posts), and uses the v3 body shape
  (`user_ids` comma-separated string instead of v2's `userids`, plus
  `sync_message: true`). With `sync_message: true` the v3 response carries
  `{ data: { message_id, chat_id } }` (unwrapped by the shared
  `parseCliqMessageRef`, which now also handles the v3 `data` wrapper) —
  giving live-edit streaming for DMs the message id without the nested
  `message_details` parse the v2 path needed; a `204 No response` (no ids) is
  tolerated and degrades to block-streaming. The v3 docs list the endpoint's
  OAuth scope as `ZohoCliq.Webhooks.CREATE,ZohoCliq.BotMessages.CREATE`; the
  plugin requests only `ZohoCliq.Webhooks.CREATE` (the one `client_credentials`
  can obtain and the existing v2 DM path already uses) — if a Zoho org requires
  the additional `BotMessages.CREATE` scope, keep `apiVersion` at `"v2"`. This
  is the second increment of the incremental v3 migration (one endpoint family
  at a time, keeping v2 as the default so the core never regresses): channel
  card / button posts, channel media posts, message edits / deletes / list,
  reactions, directory, file download, and channel-chat-id resolution stay on
  v2 until their own increments. Per-account overrides supported (one account
  can pilot v3 while others stay on v2). No new OAuth scope required (v3 reuses
  `ZohoCliq.Webhooks.CREATE`). See README §3c and §4.

- REST API v3 opt-in for channel text posts (issue #54): a new `apiVersion`
  config (`"v2"` (default) | `"v3"`, schema-validated in both the top-level and
  `channelConfigs.cliq` schemas with `uiHints`, surfaced in
  `openclaw channels inspect`) routes channel **text** posts through the v3
  endpoint `POST /api/v3/channelsbyname/{name}/messages` when set to `"v3"`. The
  v3 endpoint uses the `ZohoCliq.Webhooks.CREATE` scope — obtainable via
  `client_credentials` — so **no user-context refresh token is required for
  channel text posts** in v3 mode (the v2 channel endpoint requires
  `ZohoCliq.Channels.UPDATE`, which `client_credentials` cannot obtain). This is
  the first increment of the incremental v3 migration (one endpoint family at a
  time, keeping v2 as the default so the core never regresses): DM posts, card
  / button posts, media posts, message edits / deletes / list, reactions,
  directory, and file download stay on v2 until their own increments. v3
  channel posts return `204 No response` (no message id), so live-edit
  streaming for channel posts degrades to block-streaming (still correct, just
  less granular); v3 has no `buttons` field, so `sendCard` stays on v2
  regardless of `apiVersion`. Per-account overrides supported (one account can
  pilot v3 while others stay on v2). No new OAuth scope required (v3 reuses
  `ZohoCliq.Webhooks.CREATE`, which the existing DM path already requests). See
  README §3c and §4.

- Welcome message on subscribe (issue #52): the Cliq bot **Welcome Handler**
  fires when a user subscribes (or re-subscribes) to the bot, but the plugin
  ignored it. A new `welcome` config (`{ enabled, text, textRejoin }`, default
  `enabled: false`, schema-validated in both the top-level and
  `channelConfigs.cliq` schemas with `uiHints`) opts the channel into posting a
  configurable greeting DM to the subscriber when the Deluge Welcome Handler
  forwards the event to `/cliq/webhook` with `handler: "welcome"` (or
  `"subscribe"`) and Cliq's `newuser` boolean. `text` is used for first-time
  subscribers and `textRejoin` for returning ones; both default to a friendly
  greeting and support `{{firstName}}` / `{{lastName}}` / `{{name}}` / `{{id}}`
  / `{{email}}` placeholders resolved from the forwarded `user` object. The DM
  admission policy (`dmPolicy` / `allowFrom`) is honored — a denied sender is
  never greeted, and under the `pairing` policy an un-paired subscriber is
  skipped (the pairing flow owns their first contact). A redelivered subscribe
  event is deduped by subscriber id so the user is never greeted twice. A
  failed greeting send is swallowed + logged and never breaks or delays the
  webhook ack. No new OAuth scope required (greeting DMs use the same
  `ZohoCliq.Webhooks.CREATE` scope as any bot DM, obtained via the existing
  `client_credentials` grant). See README §5a for the Deluge Welcome Handler
  script.
- Stop / abort the running turn (issue #51): sending a stop intent (`stop`,
  `/stop`, `esc`, plus common localized equivalents such as `halt`, `arrête`,
  `停止`, `стop`, …) now interrupts the in-flight agent run for that chat
  instead of queueing another turn behind it. The plugin delegates to the
  OpenClaw runtime's shared fast-abort path (`tryFastAbortFromMessage`), which
  cancels the active session run (`cancelSession` + run-target abort), clears
  queued follow-ups, stops spawned sub-agents, and replies with the canonical
  acknowledgement (`⚙️ Agent was aborted.`) in the same chat. The trigger set
  is the shared one every OpenClaw channel uses — no per-channel trigger list
  to drift out of sync. In a DM any stop intent aborts; in a channel the user
  must `@mention` the bot (`@bot stop`) so the abort is admitted under the
  same mention gate as a normal reply. No new config, OAuth scope, or Deluge
  wiring required.
- Inbound quote / reply context (issue #49): when a user replies to or quotes a
  message in Cliq, the referenced message's id + text + sender are now carried
  into the agent context. The parser reads `message.reply_to` (the documented
  Cliq message id) and tolerates a sibling parent-message object forwarded by
  the Deluge handler under `parent` / `quoted` / `parent_message` /
  `quoted_message` / `reply_to_message`. When only the parent id is present
  and a user-context `refreshToken` is configured, the plugin best-effort
  fetches the parent text via `GET /api/v2/chats/{chatId}/messages` and
  prepends it to the agent envelope as a quoted block (`↩ Replying to <name>:`
  + indented text). A failed or empty fetch degrades to "no quote text" and
  never breaks the turn. A reply to the bot in a group is now also admitted as
  an implicit mention (`reply_to_bot` / `quoted_bot`), so the user no longer
  needs to re-@mention the bot when replying to one of its messages.
- Inbound media attachments (issue #48): images, files, and voice messages a user
  sends are downloaded via the Cliq Files API (`GET /api/v2/files/{id}`, new scope
  `ZohoCliq.Attachments.READ`) and handed to the agent as local media; voice is
  left for the runtime media-understanding pipeline to transcribe. A failed
  download degrades to "no media" for that attachment and never breaks the turn.
  DM-only setups without a `refreshToken` simply skip inbound media.
- Instant acknowledgement / "thinking" placeholder (issue #47): Zoho Cliq
  exposes no bot "typing" REST API, so the bot's progress is invisible until
  the final reply lands (the native "processing" hint is easy to miss). A new
  `thinking` config (`{ mode: "off" | "placeholder", text }`, default `"off"`,
  schema-validated in both the top-level and `channelConfigs.cliq` schemas with
  `uiHints`) opts the channel into posting a lightweight placeholder message
  (default `💭 …`) the moment an inbound message is accepted, then editing it
  in place into the final agent reply — exactly one message, no duplicate. The
  feature is a no-op when `streaming.preview` is on (the live-edit path already
  shows progress) or when no `refreshToken` is configured (editing a message
  needs the user-context token). A failed placeholder post or edit is
  swallowed + logged and never breaks or delays the agent turn; when the
  placeholder cannot be cleanly turned into the reply it is deleted so no
  stray `💭 …` lingers. DMs and channel posts both support it.

## [0.1.2] - 2026-07-06

### Added

- Multi-data-center auto-detection so non-EU Zoho installs work out of the box
  (issue #46):
  - The setup wizard prompts for your Zoho data center (region) first and
    writes `oauthBase` + `apiBase` together from a region→endpoints map (EU
    default; existing region reused on re-run). The printed API Console URL
    matches the chosen region (no more hard-coded `api-console.zoho.eu`).
  - After the first OAuth token exchange, the plugin reads the `api_domain`
    Zoho returns in the token response and self-corrects `apiBase` to the
    matching `cliq.zoho.<tld>` when it disagrees with the configured region
    (the raw `zohoapis` host is mapped back to the Cliq host, never used
    directly); `oauthBase` is left unchanged. Applies to both the
    `client_credentials` and `refresh_token` grants.
  - `openclaw doctor` warns when only one of `oauthBase` / `apiBase` is set, or
    when the two point at different regions.
  - Zoho auth failures (`invalid_client` / `oauthtoken_scope_invalid` / 4xx
    auth) now surface a `verify your Zoho data center` hint on the thrown
    error for both the OAuth token path and the outbound send path.
- Setup guide screenshots: navigating to **Bots & Tools** (profile → My Cliq),
  and the **Edit Handlers** page (where the Deluge script goes into Message
  Handler / Mention Handler).

### Fixed

- Corrected the bot-creation navigation: bots live under **profile picture → My
  Cliq → Bots & Tools**, not a left-sidebar "Bots" entry.

### Changed

- Documented multi-data-center support: the setup guide now uses `.com` (US)
  example URLs with a "pick your data center" callout and anchor, and a new
  **Data centers** section maps every Zoho region to its `oauthBase` / `apiBase`.
  Corrected the outdated "hard-coded EU / file an issue" note — the `oauthBase`
  and `apiBase` config fields (default EU) already select the region. Added
  wizard labels for both fields.

## [0.1.1] - 2026-07-06

### Added

- Product-first README landing: Zoho Cliq logo hero, a 4-step Quick start, and a
  scannable feature/capability table.
- `CI` workflow (`typecheck` · `test` · `build`) on every push and pull request.
- `Publish ClawHub` workflow — publishes to ClawHub on a stable `vX.Y.Z` tag
  push (dry-run on manual dispatch), with a strict `package.json`↔tag version
  check and a GitHub Release carrying the CHANGELOG section as notes.
- Contributor docs: `CONTRIBUTING.md`, `RELEASING.md`, `SECURITY.md`, GitHub
  issue forms, and a pull-request template.

### Changed

- Unified the plugin summary across `package.json`, `openclaw.plugin.json`, and
  `index.ts`.

## [0.1.0] - 2026-07-06

### Added

- Initial public release of the Zoho Cliq channel plugin for OpenClaw.
- Inbound DMs and channel @mentions via a Deluge webhook (`POST /cliq/webhook`);
  outbound as the bot (DMs via `userids`, channel posts via `channelsbyname`).
- OAuth 2.0 dual-grant: `client_credentials` for DMs, a user-context refresh
  token for channel posts and message edits (EU endpoints).
- Rich messaging: Markdown → Cliq formatting, live-edit streaming previews,
  interactive buttons & cards, slash-style commands, reply threading.
- Message actions: edit / delete / react.
- DM security policies (`allowlist` / `pairing` / `open` / `disabled`) with an
  approval flow, plus group admission and per-channel mention & tool policy.
- Reliability: durable-before-ack ingest, de-dup on redelivery, bot-loop /
  self-message protection, outbound retry with error classification, hardened
  webhook auth (constant-time secret compare, failed-auth rate limiting).
- Operations: `openclaw status` / `channels` health probe, `openclaw directory`
  lookup, plugin doctor, interactive setup wizard, SecretRef-backed credentials,
  security audit collector, session binding, multi-account, lifecycle hooks.

[Unreleased]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.6.1...v0.7.0
[0.6.0]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.10...v0.2.0
[0.1.10]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/sprintberlin/openclaw-cliq/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/sprintberlin/openclaw-cliq/releases/tag/v0.1.0
