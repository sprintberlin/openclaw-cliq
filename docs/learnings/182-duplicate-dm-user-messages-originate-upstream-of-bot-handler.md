---
title: Duplicate DM user messages with distinct ids originate upstream of the bot handler
category: Zoho Cliq inbound / dedupe
files: [src/bot-provisioning.ts, src/dedupe.ts, src/inbound.ts, src/client.ts, index.ts]
apis: [GET /api/v2/chats/{chatId}/messages, POST /cliq/webhook, response.put("eventId")]
issues: [#393]
---

When DM history (`GET /api/v2/chats/{chatId}/messages`) contains the same user message twice with **different message ids**, ~0.6–1.2 s apart, straddling the bot draft (`T`, bot draft at `T+0.4 s`, duplicate at `T+1.0 s`), and the gateway logs `inbound skipped: inflight (... detail=equivalent_event_inflight)` ~1 s later, three plugin-side causes are ruled out by code and prior live evidence:

1. **Webhook HTTP response (`index.ts`):** `POST /cliq/webhook` returns `200 {"status":"received"}` or `"ok"`. The generated Deluge handler reads only `delivery.get("responseCode")` via `detailed: true` and never forwards the HTTP body to Cliq.
2. **Generated handler return map (`src/bot-provisioning.ts`):** On 2xx the script returns only `{"eventId": eventId}` (never the user's `message` text; bot handlers execute in the bot context and cannot post as the user). Prior isolated live checks (learning 161) confirmed 200/204 with `eventId` emits no visible reply. On non-2xx or caught exceptions it replaces the map with a generic bot fallback text referencing `eventId`.
3. **Outbound sends and history parsing (`src/client.ts`):** Outbound sends target bot endpoints only (never `POST /api/v2/chats/{chatId}/messages`), `equivalent_event_inflight` returns before sending any reaction/placeholder/reply, and `parseCliqChatMessages` maps each returned object once without duplicating (nor could a read-path bug cause a second webhook execution ~1 s later or place the duplicate below the bot draft in the client UI).

The remaining upstream distinction — user-client double-send vs Zoho-side ingestion duplication (and whether returning the undocumented `eventId` key from the handler affects Zoho's own retry behavior) — requires live evidence on an isolated test bot: compare both history entries (`sender`, `type`, `id`, `time`) against Zoho's Bot execution log rows and optionally compare against a bare `{}` return. Do not remove `response.put("eventId", eventId)` (#231) or enable unverified v3 DM `reply_to` threading / delete-and-repost draft reordering speculatively: plain-text native message ids are unverified (learning 181), and bot delete can be refused (`message_delete_failed`, #352).
