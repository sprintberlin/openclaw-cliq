---
title: Unmentioned always-on progress drafts stay lazy through the Core compositor
files: [src/inbound.ts, src/progress-draft.ts, src/live-edit.ts]
apis: [cliqUnmentionedProgressAdmitted, createCliqProgressDraftController, deferUntilCommitment, deleteLiveEditProgressDraft, deliberateSilentTerminalReply]
issues: [#382]
---

On unmentioned always-on group turns without an eager `initialDraft`, Core's `createChannelProgressDraftCompositor` would still post after its 1.5 s start gate on a standalone `onToolStart`, `onItemEvent`, or `onReasoningStream` during screening. Passing `deferUntilCommitment: true` to `createCliqProgressDraftController` keeps screening completely silent (while keeping `suppressDefaultToolProgressMessages: true`) until the first answer-directed commitment event — plan update, approval request, command output, patch summary, non-`NO_REPLY` narration, or complete non-`NO_REPLY` preamble — which creates the v3 `sync_message: true` draft and admits subsequent tool/item/reasoning updates onto the same message id. If a draft was already posted after commitment before a `NO_REPLY` (`deliberateSilentTerminalReply`), retiring it with `deleteLiveEditProgressDraft` tries delete first (honoring the per-chat refusal cache) and falls back to editing to a single space without emitting a failure notice, while keeping `clearLiveEditProgressDraft` edit-first for directed turns.
