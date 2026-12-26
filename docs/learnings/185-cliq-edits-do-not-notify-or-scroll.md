---
title: finalDelivery "new" sends the final answer first and then retires the draft
category: Zoho Cliq specifics
files: [src/live-edit.ts, src/client.ts, src/inbound.ts]
apis: [/api/v2/chats/{chatId}/messages/{messageId}, ZohoCliq.Messages.UPDATE, ZohoCliq.Messages.DELETE]
issues: [#400]
---

Zoho Cliq accepts `PUT /api/v2/chats/{chatId}/messages/{messageId}` with HTTP 204. Whether the client notifies the user or scrolls on an edit is not proven here (related to learning 139). When the operator chooses `channels.cliq.streaming.finalDelivery: "new"`, send the final message FIRST and only then retire the draft via delete-with-edit fallback so a failed send never loses the answer; keep failure notices marked with `failureNotice: true` so they continue editing the placeholder in place.
