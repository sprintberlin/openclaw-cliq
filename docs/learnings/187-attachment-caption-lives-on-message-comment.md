---
title: Bot attachment payloads carry captions on message.comment, not only content.comment
category: Zoho Cliq inbound / media
files: [src/inbound.ts, src/inbound-media.ts, src/client.ts]
apis: [participation_handler, message_details, GET /api/v2/chats/{chatId}/messages]
issues: [#412]
---

Zoho Cliq's REST Message Object (`type: "file"`) puts an attachment's caption under `content.comment`, whereas Bot Participation Handler (`data.message`) and `message_details` attachment payloads (`type: "attachment"` or `type: "file"`) document `comment` and `file` directly on the message object. Reading only `content.comment` drops the caption so the inbound turn collapses to `<media:image>`. Parse `comment` from both `content.comment` (including stringified `content`) and top-level `message.comment` / `data.message` / `message_details.message`, and fall back to `GET /api/v2/chats/{chatId}/messages` when `replyContextRecovery` is enabled and only a synthesized media placeholder survived.
