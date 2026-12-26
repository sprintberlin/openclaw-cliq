---
title: v7 handler payloads omit triggering message id; chat.recent_messages is the previous message
category: Zoho Cliq inbound / reactions
files: [src/inbound-history-id.ts, src/inbound.ts, src/inbound-diagnostics.ts, src/inbound-payload-capture.ts]
apis: [GET /api/v2/chats/{chatId}/messages, message_details.time, chat.recent_messages, chat.history.id]
issues: [#398]
---

On handler schema `v7`, `message_details` contains `time` and `message` (`content`, `mentions`, `text`, `type`) with no `id` in `message_details.message`, top-level `message`, or `data.message`. `chat.recent_messages` carries a native `id`, but it is the **previous** message in the chat, not the triggering message — never use it as the inbound message id.

The triggering user message appears in `GET /api/v2/chats/{chatId}/messages` with a native id and a timestamp a few milliseconds after `message_details.time`. Fallback lookup must therefore stay gated on reaction eligibility (no extra call when payload id exists or reaction is skipped) and require exact `senderId`, exact trimmed `text`, timestamp within ±1500 ms of `message_details.time`, and exactly one matching candidate so duplicate DM entries (~1 s apart) fail closed as `ambiguous` (`none`).
