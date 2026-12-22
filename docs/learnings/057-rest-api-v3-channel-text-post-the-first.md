---
title: REST API v3 channel text post returns message_id only with sync_message
category: Zoho Cliq specifics
files: [src/client.ts, src/inbound.ts, src/doctor.ts]
apis: [/api/v3/channelsbyname/{CHANNEL_UNIQUE_NAME}/messages, /api/v2/chats/{chatId}/messages/{messageId}, ZohoCliq.Channels.UPDATE, ZohoCliq.Webhooks.CREATE, ZohoCliq.Messages.UPDATE]
issues: [#27, #379]
source: migrated from AGENTS.md; updated from live EU probe
---
- **REST API v3 channel text post returns `message_id` only with `sync_message: true`.** `POST /api/v3/channelsbyname/{CHANNEL_UNIQUE_NAME}/messages?bot_unique_name={bot}` accepts body `{ text, reply_to?, sync_message? }` (docs list `sync_message` on both v3 channel post endpoints) and declares scope `ZohoCliq.Webhooks.CREATE` (NOT `ZohoCliq.Channels.UPDATE` like v2). Without `sync_message`, Zoho answers HTTP 204 with no id (same as v2 channel posts). With `sync_message: true`, Zoho EU answers HTTP 200 `{"message_id":"<url-encoded id>"}`; decoding once via `parseCliqMessageRef` yields the id accepted by `PUT /api/v2/chats/{chatId}/messages/{messageId}` (`ZohoCliq.Messages.UPDATE` on a user-context refresh token, HTTP 204, edited twice, bot shown as sender in history), using the inbound `chat.id` or `resolveChannelChatId`. Note: the live EU probe used a user-context refresh token; `client_credentials` with `ZohoCliq.Webhooks.CREATE` for the v3 channel post is NOT yet proven live. `channelPost` defaults to `"v3"` in `CLIQ_API_FAMILY_DEFAULTS` (override via `apiVersion: { channelPost: "v2" }` or string `"v2"`). v3 has no `buttons` field and no single-message edit endpoint, so cards and edits stay on v2.
