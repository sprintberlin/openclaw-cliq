---
title: "`plugins inspect --json --runtime` authenticates to a running gateway via config `gateway.auth`"
files: scripts/smoke-gateway.sh, scripts/stage4b-mock.mjs
apis: plugins inspect --json --runtime, plugins.list, GatewayCredentialsRequiredError, gateway.auth
---

Starting in OpenClaw 2026.12.8+, `openclaw plugins inspect <id> --json --runtime`
checks for an active gateway lockfile and calls `plugins.list` over WebSocket
using credentials resolved from `gateway.auth` in `openclaw.json`. If
`gateway.auth` is unset (even when the foreground gateway was launched with
`--auth none`), `callGateway` throws `GatewayCredentialsRequiredError` before
opening the socket; `plugins inspect` writes `Warning: Gateway status
unavailable: …` to stderr while still emitting valid JSON (`gatewayRuntime:
null`) to stdout. Always keep stdout and stderr separated when capturing `--json`
CLI commands, and configure `gateway.auth` consistently with `gateway run` so
authenticated runtime inspection succeeds with `gatewayRuntime.state`.
