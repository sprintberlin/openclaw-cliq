---
title: Unmentioned always-on progress drafts stay lazy through the Core compositor
files: [src/inbound.ts, src/live-edit.ts]
apis: [cliqUnmentionedProgressAdmitted, createChannelProgressDraftCompositor, deleteLiveEditProgressDraft, deliberateSilentTerminalReply]
issues: [#382]
---

Enabling OpenClaw's `createChannelProgressDraftCompositor` without an eager `initialDraft` posts nothing on unmentioned always-on group turns while the model returns an immediate `NO_REPLY` or finishes before Core's 1.5 s `DEFAULT_PROGRESS_DRAFT_INITIAL_DELAY_MS` start gate. The draft is created only when Core emits a progress update past that gate (e.g. a plan update or longer tool work) and is edited in place into the final reply via v3 `sync_message: true`. If a draft was already posted before a `NO_REPLY` (`deliberateSilentTerminalReply`), retiring it with `deleteLiveEditProgressDraft` tries delete first (honoring the per-chat refusal cache) and falls back to editing to a single space without emitting a failure notice, while keeping `clearLiveEditProgressDraft` edit-first for directed turns.
