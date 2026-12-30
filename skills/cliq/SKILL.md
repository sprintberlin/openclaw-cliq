---
name: cliq
description: Operate, provision, diagnose, and report defects for the OpenClaw Zoho Cliq channel plugin (@sprintcx/openclaw-cliq), including creating agent channels (create, add bot, no-mention config, avatar).
metadata: {
  "openclaw": {
    "requires": {
      "config": ["channels.cliq"]
    }
  }
}
---

# Zoho Cliq Channel Operations

Use this skill when installing, provisioning, operating, troubleshooting, or reporting defects for the native Zoho Cliq channel plugin (`@sprintcx/openclaw-cliq`).

This skill is bundled directly with the plugin package and is published to `~/.openclaw/plugin-skills/cliq/` upon plugin installation. It applies equally to installations from ClawHub (`clawhub:@sprintcx/openclaw-cliq`) and local repository checkouts (`sprintberlin/openclaw-cliq`).

Source repository: [sprintberlin/openclaw-cliq](https://github.com/sprintberlin/openclaw-cliq)

## Key Invariants

1. **Inbound requires an open HTTP ingress route**: Zoho Cliq delivers messages through Deluge webhook POST requests to `/cliq/webhook`. Unlike Telegram (polling) or Discord (outbound gateway WebSocket), the host running OpenClaw must expose a reachable HTTPS endpoint (Cloudflare Tunnel, reverse proxy, or ngrok).
2. **Never expose credentials in reports or issues**: Never log, print, commit, or include `clientSecret`, `refreshToken`, `webhookSecret`, OAuth authorization codes, or user message content in GitHub issues, transcripts, or bug reports.
3. **Every bug and every improvement idea gets a GitHub issue** on `sprintberlin/openclaw-cliq`, filed in the same task. No issue, no done. See "Issue Rule" below.

## First-Time Setup & Provisioning

### 1. Requirements

- Zoho account with admin or developer permissions in Zoho Cliq.
- Zoho API Console Self Client (matching the account's data center domain, e.g. `api-console.zoho.eu` for EU, `.com` for US).
- A public HTTPS endpoint reaching the local gateway's `/cliq/webhook` path.
- Client ID, Client Secret, Bot Unique Name (`botId`), and a generated Webhook Secret (`openssl rand -hex 32`).

### 2. OAuth Scopes (Combined Profile)

When generating the grant token (code) for the user-context refresh token, include all 14 scopes:

```text
ZohoCliq.Webhooks.CREATE,ZohoCliq.Channels.UPDATE,ZohoCliq.Messages.UPDATE,ZohoCliq.messageactions.CREATE,ZohoCliq.Attachments.READ,ZohoCliq.Messages.READ,ZohoCliq.Messages.DELETE,ZohoCliq.Channels.CREATE,ZohoCliq.Users.READ,ZohoCliq.Channels.READ,ZohoCliq.Chats.UPDATE,ZohoCliq.Bots.READ,ZohoCliq.Bots.CREATE,ZohoCliq.Bots.UPDATE
```

Exchange the authorization code for a persistent refresh token:

```bash
CLIQ_CLIENT_ID="1000.xxxx..." CLIQ_CLIENT_SECRET="xxxx..." OPENCLAW_CLIQ_AUTH_CODE="1000.xxxx..." openclaw cliq oauth-exchange
# Verify existing token:
openclaw cliq oauth-exchange --check
```

### 3. Automated Configuration & Handler Provisioning

Use non-interactive CLI commands to avoid shell-history credential exposure:

```bash
CLIQ_CLIENT_ID="1000.xxx" \
CLIQ_CLIENT_SECRET="xxx" \
CLIQ_WEBHOOK_SECRET="xxx" \
CLIQ_REFRESH_TOKEN="1000.xxx" \
openclaw cliq provision \
  --bot-id "<bot-unique-name>" \
  --bot-name "<Bot Display Name>" \
  --public-webhook-url "https://<your-host>/cliq/webhook" \
  --handlers \
  --yes
```

If manual Deluge script configuration in the Zoho Developer Console is required, generate the exact matching Deluge code:

```bash
openclaw cliq print-handlers --webhook-url "https://<your-host>/cliq/webhook"
```

### 4. Verification & Diagnostics

Always verify the ingress pipeline before announcing channel readiness:

```bash
# 1. Probe the public webhook route and verify secret matching
openclaw cliq webhook-preflight https://<your-host>/cliq/webhook

# 2. Run read-only staged doctor diagnostics (no messages sent)
openclaw cliq doctor

# 3. Output stable machine-readable diagnostics
openclaw cliq doctor --json
```

These commands verify configuration, OAuth, and the webhook route — they do not prove Zoho delivers channel inbound events. For always-on (`participation_handler`) channels, verify with a real human post from a Cliq client (see [Single-bot topic channel](#single-bot-topic-channel)).

## Recommended Production Settings

For streaming progress across all model tiers, configure `openclaw.json`:

```jsonc
{
  "channels": {
    "cliq": {
      "streaming": {
        "mode": "progress",
        "minEditIntervalMs": 1000,
        "progress": { "toolProgress": true }
      },
      "thinking": {
        "mode": "placeholder",
        "animate": "off"
      }
    }
  },
  "session": {
    "dmScope": "per-channel-peer"
  }
}
```

*Note:* `session.dmScope: "per-channel-peer"` is required whenever more than one person can DM the bot, ensuring isolated conversation state per user.

Recommended: `progress.toolProgress: true` shows tool activity in the draft (Core default: `false`).

## Automatic ack reactions (eyes and hourglass)

The plugin reacts to inbound messages on its own: eyes (`ackReaction`, default `👀`) when a fresh turn starts, hourglass (`ackReactionActiveTurn`, default `⏳`) when the message arrives while another turn is already running on the same conversation. No manual `message(action=react)` is needed.

If DMs get no reaction, the cause is almost always scope, not the plugin. OpenClaw's global `messages.ackReactionScope` defaults to `group-mentions`, which skips DMs. Fix:

```bash
openclaw config get messages.ackReactionScope
openclaw config set channels.cliq.ackReactionScope '"direct"'   # Cliq-only override
openclaw config validate
```

No gateway restart needed. Also required: a user-context `refreshToken` with `ZohoCliq.messageactions.CREATE`, and `ackReaction` not set to `""` (empty disables both). Verify with two real messages: the second, sent while the first still runs, must get the hourglass. `openclaw cliq doctor` does not check this. Reactions are add-only.

## Create an agent channel (best practice)

Use when an agent is tasked with creating a Cliq channel for itself. Do all steps in one task; each links to its detail section. Needs a user-context `refreshToken` (see [OAuth Scopes](#2-oauth-scopes-combined-profile)). The token owner becomes channel creator and admin.

| # | Step | Call |
|---|------|------|
| 1 | Create private channel | `POST {apiBase}/api/v2/channels` `{"name", "level": "private", "invite_only": true, "user_ids": ["<requesting-human-zuid>"]}` (`ZohoCliq.Channels.CREATE`). Store `channel_id` and `unique_name` from the response. |
| 2 | Add this bot | `POST {apiBase}/api/v2/channels/<channel_id>/bots` `{"bot_id": "<internal b-... id>"}` (`ZohoCliq.Channels.UPDATE`). Details and known 400/404s: [Single-bot topic channel](#single-bot-topic-channel) step 3. |
| 3 | Reply without @mention | `openclaw config set channels.cliq.groups.<unique_name> '{"requireMention":false}' --strict-json --merge`, then `openclaw config validate`. Also set `ownSenderIds` (union, never replace): [step 6](#single-bot-topic-channel). |
| 4 | Set avatar | `PUT {apiBase}/api/v3/channels/<channel_id>` `{"image_data": "<base64>"}`: [Set a Channel Avatar](#set-a-channel-avatar). Generate the image first (square, simple mark, readable at 64 px). |
| 5 | Post a test message | `message(action=send, target="channel:<unique_name>")`. Proves outbound only. |
| 6 | Ask the human to post one unmentioned message | Success is one reply from this bot. API posts do not prove inbound: [Verify](#single-bot-topic-channel). |

Rules:

- Keep `level: private` and `invite_only: true` unless told otherwise.
- `requireMention: false` is per channel and not a sender restriction; every member can trigger the bot. Add only members who may.
- Never set `groupPolicy` to make a test pass; read it first (step 4 of the topic-channel section).
- Do not set the avatar before the channel exists; `channel_id` (`P...`) is not `unique_name`.
- Avatar on create: v3 `POST /api/v3/channels` documents `image_data`, not live-verified. Use the PUT above.
- Report back: unique name, `channel_id`, which steps passed, and that inbound is unverified until a human posted.

## Single-bot topic channel

Use this for a channel dedicated to one bot, where ordinary messages should reach that bot without an explicit @mention. Adding the bot in Cliq is not sufficient: unmentioned channel traffic is dropped until every gate below is open. Keys are matched case-insensitively. `groups."*"` applies only to channels without an explicit entry; do not rely on it when this channel has its own entry.

1. Confirm the bot record has all three `channel_participation` values: `listen_message`, `send_message`, and `auto_follow_thread`. Without them, adding the bot to a channel fails with `bot_permission_denied`.
2. Confirm the bot has `message_handler`, `mention_handler`, and `participation_handler`. Unmentioned channel messages arrive only through `participation_handler`; `message_handler` is DM-only and `mention_handler` fires only for a real mention. `openclaw cliq doctor` reports whether the handlers match this deployment's webhook URL and secret.
3. In the channel, choose **⋯ → Bots** and add the bot. A typed `@Name` is not a mention; only the typeahead mention is.

   Scriptable alternative (no UI, live-verified EU): create the channel with `POST /api/v2/channels` (`{"name", "level": "private", "invite_only": true, "user_ids": [...]}`, scope `ZohoCliq.Channels.CREATE`), read `channel_id` and `unique_name` from the response, then add the bot with a user-context token holding `ZohoCliq.Channels.UPDATE`:

```bash
curl -sS -X POST "https://<api-host>/api/v2/channels/<channel_id>/bots" \
  -H "Authorization: Zoho-oauthtoken $CLIQ_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"bot_id":"<bot-internal-b-id>"}'
```

   Expected response: `{"status":"Success",...}`. Use the bot's internal `b-...` ID (not `botId` / unique name) and the channel's `channel_id` (not `unique_name`). Known rejections (EU):
   - `bot_id` set to the unique name → `400 input_pattern_mismatch`
   - `bot_ids` array instead of singular `bot_id` → `400 param_missing`
   - `/api/v2/channelsbyname/{name}/bots` → `404 request_url_invalid`

   A `{"status":"Success"}` response proves only that the REST call succeeded — it does not prove inbound events will arrive.
4. Read the current policy first and keep it:

```bash
openclaw config get channels.cliq.groupPolicy
openclaw config get channels.cliq.groups --json
```

   - `open` or unset: no `groupPolicy` change is needed.
   - `allowlist`: the channel is admitted only through its own `groups` entry (next command).
   - `disabled`: the operator must decide whether to admit channels at all. Do not switch it on to make a test pass.

5. Add the channel entry without replacing existing channel entries or the other keys of this one:

```bash
openclaw config set channels.cliq.groups.<channel-unique-name> '{"requireMention":false}' --strict-json --merge
openclaw config validate
```

   Use the Cliq **channel unique name**, not the display name or channel ID.
6. Add loop protection. `config set` replaces a list, so read the current value and write the union:

```bash
openclaw config get channels.cliq.ownSenderIds --json
openclaw config get channels.cliq.selfSenderIds --json
openclaw config set channels.cliq.ownSenderIds '["<this-bot-internal-b-id>"]' --strict-json
openclaw config set channels.cliq.selfSenderIds '["<other-bot-internal-b-id>", "..."]' --strict-json
```

   `ownSenderIds` holds this bot's internal `b-...` ID. `selfSenderIds` holds the internal IDs of the other workspace bots whose posts must not trigger this bot. Never put other bots in `ownSenderIds`.
7. Channel config hot-reloads by default. `saved but deferred` means saved: wait for the retry after active work ends. If still pending, run `openclaw plugins reload cliq --wait` after the active turn. Restart only if explicitly required.

Verify with one unmentioned message **posted from a real Cliq client as a human**. Success is one reply from the intended bot.

> **Do not verify with a REST API or MCP message post.** Zoho does not trigger `participation_handler` for API-posted channel messages (including posts sent with a user-context token; matches Zoho community reports). The message appears in the channel, no webhook fires, and the gateway log stays empty even when every gate is configured correctly. Likewise, REST setup responses such as `{"status":"Success"}` from `/api/v2/channels/{channel_id}/bots` prove only that the API call succeeded, not that inbound events arrive. Do not substitute a bot-posted API message unless it is separately proven to trigger handlers (it does not today, and `ownSenderIds`/`selfSenderIds` suppress bot senders anyway).

If nothing arrives from a real Cliq client post, inspect the gateway log:

- No inbound log line at all: bot membership, `channel_participation`, or `participation_handler` is missing.
- `inbound skipped: not_mentioned`: the webhook arrived, but this channel does not resolve `requireMention: false`.
- A mention-only test uses the typeahead mention. It proves the mention route, not the unmentioned route.

Keep `allowFrom` explicit when native commands should work without a mention. With explicit non-wildcard IDs, `commands.unmentioned` defaults to `allowlist`; `off` still requires a mention or reply for commands such as `/new`.

## Set a Channel Avatar

No plugin tool or `message` action sets it. Call the Cliq REST API directly.

- Endpoint: `PUT {apiBase}/api/v3/channels/{CHANNEL_ID}` (`channel_id`, not the unique name)
- Scope: `ZohoCliq.Channels.UPDATE` (in the combined profile; refresh-token grant only)
- Body: `{"image_data": "<raw base64>"}`, no `data:` prefix, max ~4 MB, square PNG/JPEG
- Other optional fields: `name`, `description`, `visibility`, `level`
- Limit: 20 requests/min/user, 5 min lock
- Success: HTTP `204`, empty body
- Caller must be channel admin or moderator (`edit_channel_info`)

```bash
# 1. Resolve channel_id (also verifies access)
curl -s -H "Authorization: Zoho-oauthtoken $ACCESS_TOKEN" \
  "$API_BASE/api/v2/channelsbyname/<unique_name>"   # -> data.channel_id (P…)

# 2. Set avatar
python3 -c 'import base64,json,sys;print(json.dumps({"image_data":base64.b64encode(open(sys.argv[1],"rb").read()).decode()}))' logo.png > /tmp/body.json
curl -s -o /dev/null -w '%{http_code}\n' -X PUT \
  -H "Authorization: Zoho-oauthtoken $ACCESS_TOKEN" -H 'Content-Type: application/json' \
  --data @/tmp/body.json "$API_BASE/api/v3/channels/<channel_id>"; rm -f /tmp/body.json

# 3. Verify: GET in step 1 now returns data.image_url
```

Access token: `POST {oauthBase}/oauth/v2/token` with `grant_type=refresh_token`, `client_id`, `client_secret`, `refresh_token` from the account config. Never print or log these values or the token.

Do not parse `~/.openclaw/.env` with `source`/`.`; values may contain shell metacharacters. Read it as plain `KEY=VALUE` lines.

The v2 channel API has no avatar update; use v3.

## Issue Rule

Everything that does not work or could be better gets a GitHub issue on `sprintberlin/openclaw-cliq` — bugs and improvement ideas alike, from agents, operators, and humans. File it in the same task, before reporting done. Unsure whether it is a defect? File anyway; duplicates are closed without fuss.

```bash
gh issue create --repo sprintberlin/openclaw-cliq --label bug \
  --title "<one line>" --body "<what happened / what you expected / environment>"
```

Use label `enhancement` for improvement ideas.

Not an issue on our side (fix locally instead): expired OAuth tokens, network/gateway down, Zoho rate limiting (429), missing Deluge handlers in Zoho.

Never put in an issue: `clientSecret`, `refreshToken`, `webhookSecret`, OAuth codes, message text, file content, user/chat IDs, email addresses. When in doubt, redact more.
