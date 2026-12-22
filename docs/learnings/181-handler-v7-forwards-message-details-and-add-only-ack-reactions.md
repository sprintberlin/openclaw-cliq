---
title: Message/Mention handlers accept message_details without links on Mention; ack reactions are add-only
category: Zoho Cliq inbound / reactions
files: [src/bot-provisioning.ts, src/handler-schema.ts, src/inbound.ts, src/handler-consistency.ts]
apis: [message_details, ZohoCliq.messageactions.CREATE, /api/v2/chats/{chatId}/messages/{messageId}/reactions]
issues: [#390]
---

Zoho Cliq's documented Bot **Message Handler** exposes `message_details`, `mentions`, `links`, and `location` (plus `attachments`), whereas the **Mention Handler** omits `attachments` and `links` — referencing an absent parameter triggers permanent `execution_handler_update_failed` on save. For plain-text messages, whether Zoho includes a native message id inside `message_details.message.id`, `message.id`, or Participation `data.message.id` is unverified until observed on live payloads, so inbound identity and ack reactions must degrade silently to `eventId` / thinking placeholder when no native id is present.

On the reactions endpoint (`/api/v2/chats/{chatId}/messages/{messageId}/reactions`), `POST` (`addMessageReaction`) succeeds with a user-context refresh token carrying `ZohoCliq.messageactions.CREATE`, whereas `DELETE` (`removeMessageReaction`) can fail with HTTP 401 `oauthtoken_scope_invalid` on the same token. Turn-start ack reactions must therefore stay add-only (no removal or rotation) and fall back to the thinking placeholder on any error.
