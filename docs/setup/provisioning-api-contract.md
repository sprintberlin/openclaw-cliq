# Verified Zoho Cliq provisioning API contract

This document records the Zoho Cliq REST API behavior verified live against the EU data center. Bot create currently requires a non-empty `description` in addition to `name` and `scope: "organization"` (EU, 2026-08-29). It is the contract for bot and handler provisioning work; it is not a substitute for the normal manual setup instructions in the [README](../../README.md).

> **This contract applies to the direct REST API only.** The Zoho MCP server's handler sub-resource tools (`ZohoCliq_create_bot_handler`, `ZohoCliq_get_bot_handler`, `ZohoCliq_update_bot_handler`) route incorrectly and answer `400 request_url_invalid` for every bot-id format — internal `b-…`, bare numeric, and unique name alike. Bot-level tools on the same server work, which makes the handler failure look like an API defect rather than a routing one. Use the endpoints below or `openclaw setup`.

## Bot endpoints

### Create a bot

```text
POST /api/v3/bots
```

The request must include:

```json
{
  "name": "Laura",
  "scope": "organization",
  "description": "OpenClaw channel bot"
}
```

- `scope` is required. `organization` is accepted; `org` returns `input_pattern_mismatch`.
- `description` is required and must be non-empty; omitting it returns `param_missing`.
- Do not send `unique_name` or `type`; both are rejected as `extra_key_found` (Zoho derives `unique_name` from `name`, e.g. `Laura` produced `unique_name: laura`).
- Bot creation requires `ZohoCliq.Bots.CREATE`.
- A live EU create with `scope: "organization"` was accepted, but its read-back scope was `personal`. No REST update has been verified to correct that result. Change the visibility in **Bots & Tools** and read the bot back before treating it as organization-visible.
- `POST /api/v2/bots` is not a valid create route and returns `request_method_invalid`.

### Enable channel participation on a bot

```text
PATCH /api/v3/bots/<bot-id>
```

```json
{
  "channel_participation": [
    "listen_message",
    "send_message",
    "auto_follow_thread"
  ]
}
```

- Requires the internal `b-...` bot ID and `ZohoCliq.Bots.UPDATE`.
- Without these three values, adding the bot to a channel fails with `bot_permission_denied`.
- `openclaw cliq provision --create-bot` (and `--handlers` when creating an absent bot) applies this `PATCH` automatically after `POST /api/v3/bots`.

### Read a bot

```text
GET /api/v3/bots/<bot-id>
```

The read endpoint requires the internal bot ID, such as `b-2500338000009392001`. Supplying the bot unique name instead returns `404 request_url_invalid`.

This distinction matters because the plugin's `botId` configuration field stores the bot **unique name** used by message-send paths, while bot CRUD endpoints require the internal `b-...` **bot ID**. A provisioning implementation must resolve and retain both values rather than treating them as interchangeable.

## Handler endpoints

### Create a handler

```text
POST /api/v3/bots/<bot-id>/handlers
```

The body is:

```json
{
  "type": "message_handler",
  "script": "<deluge>"
}
```

- The script property is `script`; `code` returns `extra_key_found`.
- Handler type is supplied as `type` in the create body.
- Handler types observed on an existing bot include `message_handler`, `mention_handler`, `welcome_handler`, `context_handler`, `participation_handler`, `incoming_webhook_handler`, and `call_handler`.
- Creating a handler of an existing type returns `execution_handler_already_exists`.
- In live testing, creating `message_handler` with its complete script succeeded, while creating `mention_handler` with the same script returned `operation_failed`. The supported fallback is to create a minimal valid handler and then update it.

### Update a handler

```text
PATCH /api/v3/bots/<bot-id>/handlers/<handler_type>
```

The body must contain only the script:

```json
{
  "script": "<deluge>"
}
```

Do not include `type`, `handler_type`, or `enabled`; those keys return `extra_key_found`. `PUT` and `POST` on this item path return `request_method_invalid`. `POST` to the collection is for creation and returns `execution_handler_already_exists` when the handler type already exists.

## Handler-specific script constraints

Message and Mention handlers do not expose identical Deluge parameters. In particular, the Message Handler can receive an `attachments` argument, but the Mention Handler does not provide it. A Mention Handler script that references `attachments` can cause `PATCH` to return `execution_handler_update_failed`; this error may indicate an invalid script reference rather than a transient API failure. Do not retry that error indefinitely without surfacing the script-validity possibility and inspecting the handler-specific parameters.

The Message Handler script should forward `message`, `user`, and `chat` with `handler: "message"`. For attachments it should send the original Deluge FILE objects to `/cliq/webhook` through `invokeUrl files:` together with one scalar `stringPart` per required metadata field (`handler`, `handlerSchema`, `message`, `eventId`, `userId`, `userName`, `chatId`, `chatType`). Do not use a nested `payload.toString()` metadata part: its unquoted map-literal grammar makes user punctuation ambiguous. The Mention Handler script should forward `message`, `user`, and `chat` with `handler: "mention"`, but must omit every attachment/multipart reference. Text-only Message and Mention deliveries POST raw JSON using `body: payload` and `Content-Type: application/json`; `parameters:` form-encodes the payload and is invalid for this webhook. Since schema v6, generated Message and Mention handlers assign the invokeUrl result with `detailed: true` inside `try`/`catch`, check `responseCode`, and return a text-only fallback Map (eventId reference embedded in the text) on a non-2xx status or caught exception; a 2xx keeps the log-only eventId Map and stays silent. Zoho did not render `text` when `eventId` was another key in the same Map. There is no retry (#260).

## Provisioning implications

A provisioning service should:

1. Resolve the configured bot unique name to the internal `b-...` bot ID before calling bot or handler CRUD endpoints.
2. Use `ZohoCliq.Bots.CREATE` for bot creation, in addition to `ZohoCliq.Bots.READ` and `ZohoCliq.Bots.UPDATE` for inspection and handler mutation.
3. Treat the minimal-create-then-`PATCH` flow as the fallback for the known generic Mention Handler create failure.
4. Treat `execution_handler_update_failed` as potentially script-validity-related, especially when a Mention Handler script references `attachments`.
5. Keep Message and Mention scripts distinct and verify each handler after mutation.

The contract above was verified in the EU data center. Endpoint host selection must follow the account's Zoho data center configuration.
