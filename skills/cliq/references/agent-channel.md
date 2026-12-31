# Create an Agent Channel

Use when an agent is tasked with creating a Cliq channel for itself. Do all steps in one task; each links to its detail section. Needs a user-context `refreshToken` (see [OAuth Scopes](setup-and-provisioning.md#2-oauth-scopes-combined-profile)). The token owner becomes channel creator and admin.

| # | Step | Call |
|---|------|------|
| 1 | Create private channel | `POST {apiBase}/api/v2/channels` `{"name", "level": "private", "invite_only": true, "user_ids": ["<requesting-human-zuid>"]}` (`ZohoCliq.Channels.CREATE`). Store `channel_id` and `unique_name` from the response. |
| 2 | Add this bot | `POST {apiBase}/api/v2/channels/<channel_id>/bots` `{"bot_id": "<internal b-... id>"}` (`ZohoCliq.Channels.UPDATE`). Details and known 400/404s: [Single-bot topic channel](topic-channel.md) step 3. |
| 3 | Reply without @mention | `openclaw config set channels.cliq.groups.<unique_name> '{"requireMention":false}' --strict-json --merge`, then `openclaw config validate`. Also set `ownSenderIds` (union, never replace): [step 6](topic-channel.md). |
| 4 | Set avatar | `PUT {apiBase}/api/v3/channels/<channel_id>` `{"image_data": "<base64>"}`: [Set a Channel Avatar](channel-avatar.md). Generate the image first (square, simple mark, readable at 64 px). |
| 5 | Post a test message | `message(action=send, target="channel:<unique_name>")`. Proves outbound only. |
| 6 | Ask the human to post one unmentioned message | Success is one reply from this bot. API posts do not prove inbound: [Verify](topic-channel.md). |

Rules:

- Keep `level: private` and `invite_only: true` unless told otherwise.
- `requireMention: false` is per channel and not a sender restriction; every member can trigger the bot. Add only members who may.
- Never set `groupPolicy` to make a test pass; read it first (step 4 of the topic-channel section).
- Do not set the avatar before the channel exists; `channel_id` (`P...`) is not `unique_name`.
- Avatar on create: v3 `POST /api/v3/channels` documents `image_data`, not live-verified. Use the PUT above.
- This avatar is for the channel. The bot's own profile image is a different call: [Set or Update a Bot Avatar](bot-avatar.md).
- Report back: unique name, `channel_id`, which steps passed, and that inbound is unverified until a human posted.
