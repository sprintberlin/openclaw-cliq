---
title: Stage-4 `message dispatch completed` is debug-gated for non-error outcomes
files: scripts/smoke-gateway.sh
apis: logMessageDispatchCompleted,dispatch-from-config
---
- OpenClaw Core's `logMessageDispatchCompleted` logs `message dispatch completed: channel=<id> ... outcome=<outcome>` at `error` only when `outcome === "error"`, and at `debug` for all other outcomes (including `completed`).
- In Stage 4 (no model configured), OpenClaw `2026.8.2`..`2026.11.5` finalized the unconfigured-model turn with `outcome="error"` (and `2026.8.2` also emitted `lane task error: lane=session:agent:main:cliq:...`), whereas `2026.12.11` settles the same turn with `outcome="completed"` and no `lane task error` — hiding `message dispatch completed: channel=cliq` at `--log-level info`.
- Starting the Stage-4 gateway at `--log-level debug` keeps Core's `message dispatch completed: channel=cliq` check (and the negative missing-`webhookSecret` check) strict and level-independent across all supported runtimes without relying on outbound `[cliq] delivery failed` side-effects.
