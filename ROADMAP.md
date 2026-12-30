# ROADMAP — the single living worklist

> **North star:** make `openclaw-cliq` behave like a first-class OpenClaw channel — as
> reliable and full-featured as the bundled Telegram and Discord channels.
>
> ## The one hard rule
>
> **This file contains ONLY open work, described in the future tense.** Finishing an item means
> removing the finished work from the file: if you finished it entirely, **delete the line**; if
> you finished only part of it, either delete the line and add a fresh item for what remains, or
> **rewrite the line to describe only the remaining work**. Either way is fine — the test is that
> every line still describes *future* work. Never leave a "X now works" / "done" / "implemented"
> status clause, never mark `[x]`, never strike through, never add a "Done" / "Changelog" /
> "History" / "State" section. The past lives in git (`git log`, closed issues, the verify-bot's
> comments), never here. So this file only ever shrinks toward done and grows with new
> discoveries — it always describes the future, never the past.
>
> **Scope note.** Literal parity is not the goal (Telegram is ~205 source files, Discord ~344;
> this plugin is a handful). We are after *functional* parity — correctness, reliability, and the
> features users actually notice.
>
> **How a run picks its next step.** The top open item of the highest open phase is "what's next".
> A run reads this file (what's left) + the code (what exists) + `git log` (what just changed) +
> the triggering issue (what to do now). No separate progress file — that context is reassembled
> fresh each run.
>
> **Phase dependencies.** The v3 foundation is in place, so Phase 4
> (programmatic v3 CRUD) can proceed directly; Phase 5 is independent and can
> be pulled forward on demand.
>
> **Reference implementations.** The coding-agent runner only checks out **this** repo — it cannot
> read sibling clones on a maintainer's disk. Every reference here is therefore a **fetchable URL**
> (the runner has `bash`/`curl` + web fetch). Study the behavior spec, not someone else's code.
> - **Zoho Cliq platform + REST API** — the authoritative behavior/format spec. Platform hub:
>   <https://www.zoho.com/cliq/help/platform/>. REST API v3: <https://www.zoho.com/cliq/help/restapi/v3/>.
>   Per-item doc links are attached to the items that need them.
> - **OpenClaw first-party channels** — same SDK + conventions, and the actual parity target.
>   Browse `extensions/telegram/` (closest analog; `src/channel.ts` is the adapter wiring),
>   `extensions/discord/` (threads, reactions, actions), and `docs/channels/` in
>   <https://github.com/openclaw/openclaw>.
> - **Prior art** — other Cliq-like channel plugins. **Different projects, their own licenses:
>   study the *approach* only, do NOT copy code — our implementation stays original and MIT.**
>   wecom <https://github.com/sunnoy/openclaw-plugin-wecom>,
>   octo <https://github.com/Mininglamp-OSS/openclaw-channel-octo>,
>   dingtalk <https://github.com/soimy/openclaw-channel-dingtalk>.

---

## Phase 3 — OpenClaw Core progress drafts

- **Complete the remaining controlled progress-mode live acceptance runs (issue #210).** Run one
  harmless read-only turn on Franzi (`sprintcx/tier-2`, external host `openclaw008`) with
  `streaming.mode: "progress"`, and after the next Mara gateway restart re-verify one Mara
  (`sprintcx/tier-1`) turn with the `showWorkStatus` update loaded so Core operation-status lines
  are observed live without `streaming.progress.toolProgress: true`. Capture redacted evidence
  that progress edits precede any final answer text, that one message id carries
  placeholder → progress → final with no stale draft, and whether the Cliq client redraws each
  edit (separate from HTTP 204 acceptance). Mara must stay on Tier-1 afterwards. Needs the live
  hosts, so it stays a human step.
- **Progress-draft rotation on mid-turn steer live acceptance (#432).** On a real DM with
  `streaming.mode: "progress"`, start a long turn with tool work, wait until the progress draft
  exists, send a second DM mid-turn so Core admits it as `steer`, and confirm the next progress
  update appears as a new message below that DM and the old draft is retired (deleted or edited
  away) with no further edit on the previous message id. Record only redacted evidence (log lines,
  no message text, no ids). Needs a live host, so it stays a human step.
## Phase 4 — Programmatic Cliq via v3 CRUD

v3 adds CRUD endpoints v2 never had (bots, slash commands, message actions, widgets, schedulers).

- **Adopt v3 `PATCH` partial-update semantics for the CRUD update calls** (bots, slash commands,
  message actions, schedulers — v3 update endpoints use `PATCH`, not `PUT`); build it with the
  first v3 CRUD update below. Message-edit-in-place is NOT part of this — v3 has no single-message
  edit endpoint, so the v2 `PUT /api/v2/chats/{chatId}/messages/{messageId}` path stays. Ref: v3
  HTTP Methods <https://www.zoho.com/cliq/help/restapi/v3/httpmethods/>.
- **`cliq_management` agent tool.** Expose Cliq operations to the agent as one profile-gated tool:
  post to a channel, list channels / members (paginated GET), resolve users, etc. Ref: REST API v3
  <https://www.zoho.com/cliq/help/restapi/v3/>. (Prior art: octo's single management tool.)
- **Schedulers / proactive messages.** Use the v3 scheduler CRUD to let the agent schedule or
  cancel proactive messages. Ref: REST API v3 (schedulers).
- **Setup-wizard auto-provisioning for slash-commands and message-actions.** Register them via v3
  CRUD from `openclaw setup` instead of the manual console steps in today's guide, reusing the
  existing bot/handler provisioning service. Ref: REST API v3.

## Phase 5 — Scaling & operations

- **Host-authorized cross-provider Cliq reads.** Investigate a legitimate OpenClaw Core authorization mechanism for cross-provider history access without bypassing the Core guard or spoofing provider/account identity.

Mostly v3-independent; **dynamic agents** in particular is high-value and can be pulled forward.

- **Live duplicate DM user-message root-cause check (#393).** On an isolated test bot, capture redacted evidence comparing both DM history entries (`sender`, `type`, `id`, `time`) with Zoho's Bot execution log rows and test whether a bare `{}` Message handler return differs from `{"eventId": ...}` so client-side double-send can be separated from Zoho-side ingestion/retry duplication. Also verify whether `POST /api/v3/bots/{botId}/messages` accepts `reply_to` with a live native `message_id` (learning 181) before opting into reply-threaded drafts.
- **Deferred DM follow-up live acceptance (#337).** On an isolated test bot, send follow-ups during a long active run and capture redacted evidence of Core's admission mode, placeholder cleanup, and eventual visible outcome; do not treat admission alone as proof of delivery.
- **Reply-context recovery access boundary (#339).** Re-check on an isolated test bot whether `ZohoCliq.Chats.READ` consent (new `authorization_code`) explains the 400 `operation_failed` refusals on active DM lanes other than the token owner's, and verify with the intended users whether a verified handler-side reply identifier and per-user parent read exist. Requires live Zoho credentials; never assume causality in logs or docs.
- **Live `consumer is closed` / restart acceptance (#351).** On an isolated test bot, reproduce a long turn with a failing placeholder cleanup plus a queued follow-up, then restart the account while a frame edit is in flight. Capture redacted evidence of whether the `Plugin cliq consumer is closed` loop recurs, what first closes the consumer, whether the restarted account stays unready until its predecessor monitor has stopped, and whether `channel stop exceeded 5000ms` / `resources remain after grace` still appear. The cause of the original loop is not established; do not treat unit coverage as proof.
- **Textless reply and mention live acceptance (#334).** Verify a native quote with only a bot mention and a bare mention against an isolated Cliq test bot; record payload structure and visible fallback without user content or secrets. Investigate reliable native-message identity for recovering a textless quote rather than guessing from history.
- **Isolated live test-bot handler-fallback matrix (issue #262).** CI cannot execute Zoho Deluge, so run one isolated test bot (never production) through: healthy `2xx` (no fallback text), controlled `400`, controlled `503`, and a controlled timeout/transport exception (exactly one generic fallback text each), then a healthy message after every failure receiving a normal reply. Record only redacted evidence: handler type, response class, event reference, fallback visible/not visible, next turn observed/not observed — no message body, handler script, endpoint, token, or secret.
- **ClawHub provenance proof (#263 provenance hardening).** After the trusted-publisher config is attached, confirm a real `workflow_dispatch` publish of `.github/workflows/publish-clawhub.yml` flips the ClawHub package's `verification.hasProvenance` to true. Tag-push publishes keep the `CLAWHUB_TOKEN` fallback either way, and a dry-run dispatch cannot produce the proof, so it stays a human step on the next release.
- **Live trusted-organization acceptance run.** Confirm on the Pay-Jet organization that one DM
  user and one group channel still round-trip under the acknowledged trusted-organization
  configuration, and that `openclaw security audit` reports the deployment as informational
  rather than critical. Negative tenant cases must stay on fixtures or an isolated setup.
- **Live capability-report acceptance run.** Run the staged capability report against the Franzi
  account without changing config, and confirm that runtime messaging and bot/handler maintenance
  are reported separately with every token value redacted. Needs real credentials, so it stays a
  human step.
- **Live SecretRef acceptance run.** Validate Franzi's existing secret references against the
  installed OpenClaw version without printing values: confirm `openclaw config validate` passes,
  `openclaw secrets audit` reports no plaintext and no unresolved reference, and a real OAuth
  probe still succeeds after the plugin update. Needs real credentials, so it stays a human step.
- **Live guided-setup acceptance run.** Rerun `openclaw setup` against Franzi in preservation
  mode first, then complete a fresh isolated install through the guided flow to a verified
  outbound delivery, without replacing existing handlers, printing secrets, or changing SSH/gateway
  binding. Needs real credentials, so it stays a human step.
- **Live provisioning acceptance run.** Confirm on a real organization that the setup dry-run
  matches the Franzi Message/Mention handlers without mutating them, and exercise create plus the
  minimal-create-then-`PATCH` fallback against an isolated test bot rather than a production one.
- **Inbound multi-account webhook multiplexing.** Route `POST /cliq/webhook` into `channels.cliq.accounts.<id>` instead of resolving only the root account (`resolveCliqConfig(cfg, null)`). Named accounts are currently outbound/diagnostics-only; until this lands, multiple conversational bots still need one gateway deployment each (`docs/setup/running-multiple-agents.md`).
- **Dynamic agents + workspace templates.** Give each DM sender and each channel its own
  dynamically provisioned **agent and workspace**, seeded on first contact from a configurable
  template (`AGENTS.md` and friends). This is stricter than the basic conversation isolation
  operators already get from global `session.dmScope: per-channel-peer` (or
  `per-account-channel-peer`): that setting separates session history and delivery routes while
  still using one configured agent and workspace for all identities. Per-channel *tool policy*
  exists (`src/group-policy.ts`), but per-identity agent/workspace provisioning does not. Use
  deterministic routing keys (e.g. `cliq-dm-<senderId>`, `cliq-group-<channelUniqueName>`) and let
  an explicit OpenClaw `bindings` entry win over dynamic routing. Ref: OpenClaw agent-routing /
  bindings + Telegram/Discord in the monorepo. (Prior art: wecom.)
- **Command allowlist + admin bypass.** Restrict which slash commands non-admin users may run
  (e.g. allow `/help`, `/status`; deny `/model` switching), with an admin list that bypasses the
  gate. cliq enables native commands (`src/commands.ts`) but has no per-user command gate.
  `commands.unmentioned` (#316) only decides whether an unmentioned always-on command runs at
  all; it does not restrict *which* commands a sender may run. (Prior art: wecom.)
- **Stable staging identity for replayed attachments.** Make a re-dispatch of a durable-ingress attachment turn produce the same Core pending-input request hash as the attempt that was accepted, so the replay is recognised as the same input instead of being dead-lettered as `input-idempotency-conflict` (#350): stage the attachment under a content-derived media id (hash of the bytes + file name) rather than the random id `saveMediaBuffer` mints per call, and confirm against Core's `stageSessionPendingInput` that the media path is the only hash-relevant field that changes (a differing `run_id` would also need a stable value). Also clean up staged media files after a turn, which today are left behind on every attempt.
- **Bound outbound Cliq HTTP calls with a per-attempt deadline.** No outbound `fetch`
  (OAuth token fetch, bot-message send, edit, delete, media, card, reaction, history read) passes an
  `AbortSignal`, so a stalled socket hangs until the OS TCP timeout instead of failing into the
  existing bounded retry budget. Add a per-attempt timeout and an overall delivery deadline, reusing
  the pattern from `src/webhook-preflight.ts`, and decide whether a self-imposed timeout is
  retryable. The abort must also be able to cancel an edit that is already in flight: account shutdown
  currently only stops the next thinking frame from being scheduled, while `stop()` still waits for the
  outstanding HTTP call and that call cannot be aborted (#351). Also invalidate a cached access token on a 401 so an early-revoked token cannot make
  every later call fail until its cached expiry.
- **Make multi-chunk and mixed media/card fallbacks all-or-nothing.** `sendNew` and the overflow,
  media-caption-overflow and card-overflow paths send their chunks in an unguarded loop, so a
  transport error on chunk *k* leaves chunks `0..k-1` delivered and the remainder lost, with the
  draft already sealed. Track which chunks landed, report the partial state through the existing
  `fallback` log lines, and either resume the remainder or surface it as a lost reply instead of
  leaving it undecided.
- **Opt the remaining `withSendRetry` call sites into transport-failure retry.** Media send, the
  three card paths, both deletes and both reaction calls still rethrow a transport error with no
  retry and no `transport` attempt line, so those operations remain single-shot by construction.
- **Runtime quota / rate-limit awareness.** Track Zoho Cliq API usage locally and warn (logs /
  `openclaw status`) before hitting Zoho's rate limits; pairs naturally with the v3 consistent
  errors from Phase 2. Ref: v3 rate limits
  <https://www.zoho.com/cliq/help/restapi/v3/introduction/>. (Prior art: wecom.)
- **`/btw` bypass Q&A.** A side-answer path that bypasses the main session lock so a quick question
  gets an isolated fast reply without disturbing the running conversation. (Prior art: dingtalk.)
- **`write-secret` pattern.** Let a user store a secret (e.g. an API key) into a file by alias
  without ever exposing the plaintext to the model. Build on the existing SecretRef plumbing
  (`src/secret-*.ts`). (Prior art: octo.)
- **`<think>` / reasoning normalization.** Normalize reasoning-tag variants
  (`<thinking>` / `<thought>` → `<think>`) so hidden chain-of-thought never
  reaches a Cliq preview. Builds on `src/live-edit.ts`. (Prior art: wecom.)
---

## Blocked on upstream (not actionable until resolved)

Open work we *want*, gated on an external dependency. Do not pick these in an iterate run —
they cannot be built with the current public SDK. Move an item back into a phase once its
blocker is resolved.

- **Inbound reaction notifications** (+ outbound ack reactions). Surface Cliq message-reaction
  events to the agent, and set ack reactions. Blocked: the public plugin SDK exposes no
  inbound non-message event hook for plugin channels — `createChatChannelPlugin` only wires
  message-turn ingress, and there is no `heartbeat.setReaction` / ack-reaction runtime hook.
  Only bundled channels (Telegram/Discord) can do this. Tracked upstream:
  **openclaw/openclaw#100447**. Revisit when that lands. (Outbound *agent-invoked* reactions
  via the `react` message-action already work — this item is only the inbound/ack side.)
- **Trustworthy `plugins inspect --runtime` route counts.** `httpRoutes` is reported from a
  non-activating, discovery-mode plugin load, so anything registered in `registerFull` reads
  as absent — `httpRoutes: 0` on a gateway that is serving `/cliq/webhook`. Blocked: only the
  host can fix the count (report the active gateway registry, run a safe full registration for
  diagnostics, or surface the effective registration mode). Tracked upstream:
  **openclaw/openclaw#130773**. Once it lands, assert the real count in the gateway smoke and
  drop the workaround note from `openclaw cliq webhook-route` / README §2 /
  `docs/setup/public-webhook.md`.
- **Live `onPartialReply` growth on additional models.** Confirm models other than
  `sprintcx/tier-2` + `thinking=medium` before documenting them as growing.
  `sprintcx/tier-1` + `thinking=medium` can still sit on the placeholder until one
  final edit (`openclawDelivery.textPhaseRequiresTerminal` /
  **openclaw/openclaw#132615**). No config switch invents intermediate text the
  provider holds until terminal.
- **Live Franzi `/new` identity acceptance after the issue #204 handler repair.** Confirm on
  Franzi that the live Message Handler now forwards `eventId`, that `/new` → `test` → `/new`
  reaches Core as two `evt:` turns, and that a replay of the same webhook event still
  produces only one agent turn. Needs the live host, so it stays a human step.

---

## Explicitly out of scope (for now)

Telegram/Discord features with no Cliq analog or no near-term demand: long-polling transport
(Cliq is webhook-only), forum topics, voice channels, broadcast groups, exec-approval rendering,
and Device-Flow QR auth (Zoho uses the self-client OAuth flow this plugin already implements).
Revisit only if a concrete use case appears.
