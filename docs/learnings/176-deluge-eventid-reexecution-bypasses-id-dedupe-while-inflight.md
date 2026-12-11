---
title: Deluge per-execution eventId retries bypass id-keyed dedupe while turn 1 is in flight
files: [src/dedupe.ts, src/inbound.ts, src/bot-provisioning.ts]
apis: [beginCliqInFlightEventTurn, dispatchCliqInbound, eventId, claimCliqMessage]
issues: [#363]
---

Because Zoho Cliq's bot Message/Mention handlers expose no native message id, the generated Deluge script mints a fresh `eventId` (`evt:...`) per execution. When Zoho retries or re-executes the handler while turn 1 is still active (such as a ~19 s timeout under blocking `after_dispatch` or a transport/handler retry), the retry carries a distinct `evt:` id that bypasses both plugin id-dedupe (`claimCliqMessage` / durable queue) and OpenClaw Core's `MessageSid` dedupe, causing a second thinking placeholder and duplicate turn. Guarding active in-flight `evt:` turns by `(account, conversation, sender, content)` inside `dispatchCliqInbound` before the first `await` — and releasing the slot in `finally` — suppresses concurrent re-executions without breaking sequential identical turns (`/new` → `/new`) or different-text follow-ups.
