---
title: Deferred follow-ups use `routeReply` without `ownsCompletion` and append `System prompt update.` user blocks on 2026.12.x
files: scripts/stage4b-mock.mjs, src/inbound.ts
apis: routeReply, onQueuedFollowupReplyBatch, ownsCompletion, SYSTEM_PROMPT_UPDATE_HEADER
---

On OpenClaw `2026.12.x`, when `onQueuedFollowupReplyBatch.ownsCompletion` is
unset, `sendFollowupPayloads` still delivers deferred follow-up replies for
origin-routable channels (`cliq`) through `routeReply` (`outbound.sendText`)
and only calls `onQueuedFollowupReplyBatch` at settlement with `payloads: []`.
On subsequent turns in the same session (including deferred follow-ups), Core's
prompt-state layer appends an internal `role: "user"` delta block starting with
`System prompt update. The sections below replace their earlier versions;`
after the `OpenClaw runtime context:` block. Test stubs that echo the latest
non-internal `role: "user"` message must skip `"System prompt update."` (along
with `"OpenClaw runtime context"` and `"OpenClaw runtime event."`), or the stub
echoes the prompt delta instead of the follow-up turn's marker while outbound
delivery itself still runs.
