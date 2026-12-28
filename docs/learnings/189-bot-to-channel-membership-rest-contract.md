---
title: Bot-to-channel membership REST endpoint requires internal bot_id and channel_id
category: Zoho Cliq REST API / provisioning
files: [skills/cliq/SKILL.md, README.md]
apis: [POST /api/v2/channels/{channel_id}/bots, POST /api/v2/channels, /api/v2/channelsbyname/{name}/bots, ZohoCliq.Channels.UPDATE, ZohoCliq.Channels.CREATE]
issues: [#420]
---

Adding a bot to a Zoho Cliq channel programmatically uses `POST /api/v2/channels/{channel_id}/bots` with a user-context token holding `ZohoCliq.Channels.UPDATE` and JSON body `{"bot_id": "<bot internal b-... id>"}` (returns `{"status":"Success",...}`, live-verified on EU). The endpoint is strict about both path and body shape: passing the bot's unique name as `bot_id` returns `400 input_pattern_mismatch`, passing a `bot_ids` array returns `400 param_missing`, and calling `/api/v2/channelsbyname/{name}/bots` returns `404 request_url_invalid`. Create the channel first with `POST /api/v2/channels` (scope `ZohoCliq.Channels.CREATE`) to obtain `channel_id` and `unique_name`.
