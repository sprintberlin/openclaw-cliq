---
title: Bot avatar is PATCH /api/v3/bots/{b-id} with an `image` data URI; verify by `photo_id`
category: Zoho Cliq REST API / provisioning
files: [skills/cliq/references/bot-avatar.md, skills/cliq/SKILL.md]
apis: [PATCH /api/v3/bots/{bot_id}, GET /api/v3/bots, ZohoCliq.Bots.UPDATE, ZohoCliq.Bots.READ]
---

The bot profile image is set with `PATCH /api/v3/bots/<internal b-... id>` and body `{"image": "data:image/jpeg;base64,..."}` (the `data:` prefix is required, unlike the channel endpoint's raw `image_data`), using a user-context token with `ZohoCliq.Bots.UPDATE`; live-verified on EU. The response is `200` with the bot object, and success is proven only by `data.photo_id` changing. Zoho exposes no readable photo URL, and Cliq clients cache avatars, so a correct upload can look unchanged until the client is hard-reloaded.
