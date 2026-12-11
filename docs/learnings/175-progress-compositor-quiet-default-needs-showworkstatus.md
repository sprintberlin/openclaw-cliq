---
title: OpenClaw 2026.10.x defaults progress mode to quiet unless showWorkStatus is passed
files: [src/progress-draft.ts]
apis: [createChannelProgressDraftCompositor, resolveChannelStreamingPreviewToolProgress, showWorkStatus, toolIcons, isCompleteAgentPreamble]
issues: [#210]
---

OpenClaw 2026.10.x changed `createChannelProgressDraftCompositor` so `previewToolProgressEnabled` defaults to `false` when `mode === "progress"` (it defaulted to `true` in 2026.8.x). Without `showWorkStatus: true`, Core suppresses tool/item lines under default `streaming: { mode: "progress" }` and leaves only the bare `"Working"` headline until narration or preamble text arrives. Passing `showWorkStatus: true` and `toolIcons: true` is ignored on 2026.8.x and activates Core's public operation-status lines (`Exec: running`, `Last activity: Exec`) on 2026.10.x without adding any version-gated SDK import.
