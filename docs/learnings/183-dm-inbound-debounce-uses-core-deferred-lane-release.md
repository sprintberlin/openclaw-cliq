---
title: Durable-ingress DM debouncing needs deferredLaneOccupancy "release" and fan-out adoption
category: OpenClaw SDK / inbound debounce
files: [src/inbound-debounce.ts, src/ingress-runtime.ts, index.ts]
apis: [createInboundDebouncer, resolveInboundDebounceMs, createChannelIngressMonitor, deferredLaneOccupancy, deferredClaims]
issues: [#388]
---

When a plugin channel uses OpenClaw Core's `createChannelIngressMonitor` together with `createInboundDebouncer`, holding event #1 inside `deliver()` before returning blocks the lane and prevents event #2 of a multi-file DM burst from being claimed into the same debounce window. Passing `drain: { deferredLaneOccupancy: "release" }` and `deferredClaims: "settle-on-abort"`, calling `lifecycle.onDeferred()` before enqueueing, and returning `{ kind: "deferred" }` lets Core release the lane immediately so consecutive events fold into one buffer while keeping every buffered claim unadopted in SQLite until the merged turn runs. On flush, a fan-out lifecycle completes all buffered claims on `onAdopted` (and fails all on `onFailed` before marking IDs dispatched), while `onCancelled` on account abort releases buffered claims without burning a retry attempt.
