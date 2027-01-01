# Setup and Provisioning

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

Use non-interactive CLI commands to avoid shell-history credential exposure. On a fresh host, `--create-bot` creates an absent bot (`POST /api/v3/bots` with `name`, `description`, and `scope: "organization"` — do not send `type`) and sets `channel_participation` (`listen_message`, `send_message`, `auto_follow_thread`) via `PATCH /api/v3/bots/<b-id>`. `--handlers` also creates an absent bot before provisioning the Message, Mention, and Participation handlers.

```bash
CLIQ_CLIENT_ID="1000.xxx" \
CLIQ_CLIENT_SECRET="xxx" \
CLIQ_WEBHOOK_SECRET="xxx" \
CLIQ_REFRESH_TOKEN="1000.xxx" \
openclaw cliq provision \
  --bot-id "<bot-unique-name>" \
  --bot-name "<Bot Display Name>" \
  --public-webhook-url "https://<your-host>/cliq/webhook" \
  --create-bot \
  --handlers \
  --yes
```

`--create-bot` also works without `--handlers` (and without `--public-webhook-url`) to create the bot and write the initial config. Without `--yes`, the command stays read-only and exits non-zero.

**Manual first-time config write:** `openclaw config set channels.cliq.<key>` one key at a time fails on a fresh host because `clientId`, `clientSecret`, and `botId` are required together by schema validation. Write the full block in one shot instead, keeping `clientId` and `botId` as **plain strings** (only `clientSecret`, `webhookSecret`, and `refreshToken` accept SecretRefs; passing a SecretRef object for `clientId` fails with `must be string`):

```bash
openclaw config set channels.cliq '{
  "clientId": "1000.xxx",
  "clientSecret": { "source": "env", "provider": "default", "id": "CLIQ_CLIENT_SECRET" },
  "botId": "<bot-unique-name>",
  "botName": "<Bot Display Name>",
  "webhookSecret": { "source": "env", "provider": "default", "id": "CLIQ_WEBHOOK_SECRET" },
  "refreshToken": { "source": "env", "provider": "default", "id": "CLIQ_REFRESH_TOKEN" }
}' --strict-json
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

These commands verify configuration, OAuth, and the webhook route — they do not prove Zoho delivers channel inbound events. For always-on (`participation_handler`) channels, verify with a real human post from a Cliq client (see [Single-bot topic channel](topic-channel.md)).
