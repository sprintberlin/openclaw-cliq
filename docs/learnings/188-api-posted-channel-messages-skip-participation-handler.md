---
title: API-posted channel messages do not trigger participation_handler
category: Zoho Cliq inbound / verification
files: [skills/cliq/SKILL.md, README.md]
apis: [participation_handler, POST /api/v2/channels/{channel_id}/bots, postMessageInChannelByChannelUniqueName]
issues: [#421]
---

Zoho Cliq does not fire a bot's `participation_handler` for channel messages posted via the REST API — even when sent with a user-context OAuth token — matching Zoho community reports (verified live on EU). The message appears in the channel, no webhook is sent, and the gateway log stays empty even when bot membership, `channel_participation`, `participation_handler`, and `requireMention: false` are all configured correctly. REST responses such as `{"status":"Success"}` from `POST /api/v2/channels/{channel_id}/bots` prove only that the API mutation succeeded, not that inbound events will arrive. End-to-end verification of unmentioned channel inbound must use a real human message posted from a Cliq client (a bot-posted API message must not be relied on unless separately proven to trigger handlers, and `ownSenderIds`/`selfSenderIds` suppress bot senders anyway).
