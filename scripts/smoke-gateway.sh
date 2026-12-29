#!/usr/bin/env bash
#
# Gateway smoke for the openclaw-cliq channel plugin. Two stages:
#
#   Stage 3 (load + capability registration):
#     1. Builds the plugin (dist/).
#     2. Links it into a THROWAWAY, fully isolated openclaw profile.
#     3. Loads the plugin runtime via `plugins inspect --runtime` and asserts
#        the plugin status is "loaded" and it registers a `channel` capability.
#     4. Runs `plugins doctor` and fails if it flags the cliq plugin.
#
#   Stage 4 (real inbound webhook dispatch through the agent pipeline):
#     5. Writes a channels.cliq config (fake credentials + webhook secret +
#        open DM policy) so the gateway loads the plugin in FULL registration
#        mode and registers the `/cliq/webhook` HTTP route.
#     6. Starts a foreground gateway on a free loopback port (with a synthetic
#        gateway.auth token so authenticated runtime inspection works too).
#     7. POSTs canonical Deluge payloads and asserts:
#          - valid DM           -> 200 {"status":"received"}
#          - valid group+mention-> 200 {"status":"received"}
#          - wrong secret       -> 401
#          - malformed body     -> 400
#     8. Asserts the gateway log shows the inbound was dispatched by Core
#        (`lane=session:agent:main:cliq:` or `message dispatch completed: channel=cliq`)
#        -- i.e. the real pipeline dispatched the turn, not just the HTTP route
#        accepting the bytes. Stage 4 starts its gateway at `--log-level debug`
#        because Core emits `message dispatch completed: channel=...` at debug
#        for non-error outcomes (which 2026.12.11 produces when no model is
#        configured); outbound Cliq OAuth still fails as expected.
#
#   Stage 4b (full agent round-trip with a stub model + mocked outbound):
#     9.  Starts a local mock HTTP server standing in for accounts.zoho.eu
#         (OAuth), cliq.zoho.eu (bot-message send), and an OpenAI-compatible
#         stub chat model. The mock records bot-message sends to a log file.
#     10. Reconfigures channels.cliq with apiBase/oauthBase pointing at the
#         mock, and registers a stub model provider + agents.defaults.model
#         so the agent turn produces a deterministic echo reply. Restarts the
#         gateway with the new config.
#     11. POSTs a Deluge DM payload, waits for the agent reply to be
#         delivered, and asserts the mock's bot-send log recorded a send
#         whose text contains the stub model's reply marker -- i.e. the reply
#         actually landed end-to-end (inbound -> agent -> outbound -> Cliq
#         send), not just that the inbound was dispatched. The same stage
#         covers the ingress contract end-to-end (issue #102): the GET method
#         response, fail-closed behavior when no secret is configured, missing
#         and wrong request secrets, invalid payloads, dedupe of a duplicate
#         delivery, and normalized DM/group turns -- each asserted as "no
#         model turn was created" against the mock's model-request log, so a
#         rejection can never silently dispatch.
#     12. Tears down the mock + gateway.
#
# Headless: no daemon, no Zoho, no real secrets, no real model. Run via:
#   npm run smoke:gateway
#
# Verified against openclaw@2026.6.11.
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# --- Resolve the openclaw CLI (installed as a devDependency via npm ci) --------
# Optional explicit CLI for testing the same built artifact against a host
# runtime without replacing the pinned build-floor devDependency.
if [ -n "${OPENCLAW_SMOKE_CLI:-}" ]; then
  OC=("$OPENCLAW_SMOKE_CLI")
elif [ -x "$ROOT/node_modules/.bin/openclaw" ]; then
  OC=("$ROOT/node_modules/.bin/openclaw")
elif [ -f "$ROOT/node_modules/openclaw/openclaw.mjs" ]; then
  OC=(node "$ROOT/node_modules/openclaw/openclaw.mjs")
elif command -v openclaw >/dev/null 2>&1; then
  OC=(openclaw)
else
  echo "smoke-gateway: openclaw CLI not found. Add 'openclaw' to devDependencies (npm ci) or put it on PATH." >&2
  exit 1
fi

# --- Hermetic state ------------------------------------------------------------
# A throwaway HOME + state dir so we never touch (or trigger a legacy-state
# migration out of) a real ~/.openclaw profile. openclaw migrates legacy state
# into a new profile on first run, so isolation must be total.
SMOKE_HOME="$(mktemp -d)"
export HOME="$SMOKE_HOME"
export OPENCLAW_STATE_DIR="$SMOKE_HOME/state"
export OPENCLAW_CONFIG_PATH="$SMOKE_HOME/state/openclaw.json"
unset OPENROUTER_API_KEY PERPLEXITY_API_KEY
export OPENCLAW_SKIP_CRON=1
PROFILE="ci-smoke"
SMOKE_GATEWAY_TOKEN="smoke-gateway-token-0123456789abcdef"
export SMOKE_GATEWAY_TOKEN
DISPATCH_EVIDENCE='lane=session:agent:main:cliq:|message dispatch completed: channel=cliq'
LOOP_ERRORS='consumer is closed|mailbox execution failed'
PRESENTATION_ERRORS='queued presentation cleanup failed|progress presentation failed after execution|followup queue: completion delivery failed|followup queue: terminal handling failed|delivery correlation cleanup failed|\[cliq\] delivery failed: kind=(queued-followup-reply|thinking-placeholder-cleanup|thinking-placeholder-cleanup-resolve)'
GATEWAY_PID=""
MOCK_PID=""
DM351_A_PID=""
DM351_B_PID=""
pid_alive() {
  local stat
  kill -0 "$1" 2>/dev/null || return 1
  stat="$(ps -o stat= -p "$1" 2>/dev/null)" || return 1
  stat="${stat#"${stat%%[![:space:]]*}"}"
  [ -n "$stat" ] && [ "${stat#Z}" = "$stat" ]
}
descendant_pids() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null || true); do
    echo "$child"
    descendant_pids "$child"
  done
}
any_alive() {
  local p
  for p in "$@"; do
    if pid_alive "$p"; then return 0; fi
  done
  return 1
}
wait_dead() {
  local deadline=$((SECONDS + $1))
  shift
  while any_alive "$@"; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      return 1
    fi
    sleep 0.1
  done
  return 0
}
stop_pid() {
  local pid="$1" grace="${2:-30}" forced=0 tree p
  [ -n "$pid" ] || return 0
  tree="$pid $(descendant_pids "$pid" | tr '\n' ' ')"
  kill -TERM "$pid" 2>/dev/null || true
  if ! wait_dead "$grace" $tree; then
    forced=1
    for p in $tree $(descendant_pids "$pid"); do kill -KILL "$p" 2>/dev/null || true; done
    if ! wait_dead 5 $tree; then
      echo "FAIL: process tree of $pid survived SIGKILL" >&2
      return 1
    fi
  fi
  wait "$pid" 2>/dev/null || true
  if [ "$forced" -ne 0 ]; then
    echo "FAIL: process $pid ignored SIGTERM for ${grace}s and needed SIGKILL" >&2
    return 1
  fi
}
crash_pid() {
  local pid="$1" tree rc=0 p
  [ -n "$pid" ] || return 1
  pid_alive "$pid" || return 1
  tree="$pid $(descendant_pids "$pid" | tr '\n' ' ')"
  for p in $tree; do kill -KILL "$p" 2>/dev/null || true; done
  wait_dead 10 $tree || return 1
  wait "$pid" 2>/dev/null || rc=$?
  [ "$rc" -eq 137 ]
}
capture_cli_json() {
  local label="$1" out_file="$2" err_file="$3"
  shift 3
  local rc=0
  "$@" > "$out_file" 2> "$err_file" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "FAIL: $label exited non-zero (exit $rc)" >&2
    if [ -s "$out_file" ]; then
      echo "--- $label stdout ---" >&2
      cat "$out_file" >&2
    fi
    if [ -s "$err_file" ]; then
      echo "--- $label stderr ---" >&2
      cat "$err_file" >&2
    fi
    return "$rc"
  fi
  if [ -s "$err_file" ]; then
    echo "NOTE: $label emitted stderr (kept separate from JSON stdout):" >&2
    cat "$err_file" >&2
  fi
  if ! node -e '
    const fs = require("fs");
    const raw = fs.readFileSync(process.argv[1], "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.error(`FAIL: ${process.argv[2]} stdout is not a JSON object`);
      process.exit(1);
    }
  ' "$out_file" "$label"; then
    if [ -s "$err_file" ]; then
      echo "--- $label stderr ---" >&2
      cat "$err_file" >&2
    fi
    return 1
  fi
  return 0
}
cleanup() {
  stop_pid "$DM351_A_PID" 5 || true
  stop_pid "$DM351_B_PID" 5 || true
  stop_pid "$GATEWAY_PID" 10 || true
  stop_pid "$MOCK_PID" 5 || true
  rm -rf "$SMOKE_HOME"
}
trap cleanup EXIT

run_oc() { "${OC[@]}" --profile "$PROFILE" --log-level warn "$@" < /dev/null; }

echo "==> [1/12] Building plugin (dist/)"
if [ "${OPENCLAW_SMOKE_SKIP_BUILD:-0}" = "1" ]; then
  if [ ! -f "$ROOT/dist/index.js" ]; then
    echo "smoke-gateway: OPENCLAW_SMOKE_SKIP_BUILD=1 but dist/index.js is missing." >&2
    exit 1
  fi
  echo "    Reusing existing artifact"
else
  npm run build --silent
fi

echo "==> [2/12] Installing plugin into isolated profile '$PROFILE'"
# 2026.9.8+ captures plugin source packages during startup. A linked checkout
# passes CLI inspect but can fail gateway startup after the first request;
# install a private copy on these versions. Earlier runtimes use the faster
# link path. The matrix verifies the original dist digest before each smoke;
# neither path rebuilds it.
INSTALL_ARGS=(plugins install .)
SMOKE_VERSION="$("${OC[@]}" --version)"
SMOKE_COPY_INSTALL="$(node -e 'const m = process.argv[1].match(/OpenClaw (\d+)\.(\d+)\.(\d+)/); if (!m) process.exit(1); console.log(Number(m[1]) > 2026 || (Number(m[1]) === 2026 && (Number(m[2]) > 9 || (Number(m[2]) === 9 && Number(m[3]) >= 8))) ? "1" : "0")' "$SMOKE_VERSION")"
if [ "$SMOKE_COPY_INSTALL" = "1" ]; then
  echo "    Using copied install for $SMOKE_VERSION"
  SMOKE_STAGE="$SMOKE_HOME/plugin-stage"
  mkdir -p "$SMOKE_STAGE"
  tar -C "$ROOT" --exclude='./node_modules' --exclude='./.git' -cf - . | tar -C "$SMOKE_STAGE" -xf -
  INSTALL_ARGS=(plugins install "$SMOKE_STAGE")
else
  INSTALL_ARGS+=(--link)
fi
# Plugin-install flags differ across supported OpenClaw versions.
if run_oc plugins install --help 2>&1 | grep -q -- "--accept-capabilities"; then
  INSTALL_ARGS+=(--accept-capabilities)
fi

INSTALL_OUT="$(run_oc "${INSTALL_ARGS[@]}" 2>&1)" && install_rc=0 || install_rc=$?
echo "$INSTALL_OUT"
if [ "$install_rc" -ne 0 ] && echo "$INSTALL_OUT" | grep -qi -- "--force"; then
  echo "    Retrying install with --force (newer CLI requires explicit trust)"
  FORCE_OUT="$(run_oc "${INSTALL_ARGS[@]}" --force 2>&1)" && force_rc=0 || force_rc=$?
  echo "$FORCE_OUT"
  if [ "$force_rc" -ne 0 ]; then
    # OpenClaw 2026.9.8+ reports a package-ownership conflict for a plugin
    # whose manifest id differs from the npm name, but still saves the
    # install. Tolerate exactly that message; step 3 and the gateway run
    # verify actual loading, so a genuine failure still fails the smoke.
    if echo "$FORCE_OUT" | grep -q 'installation is saved' && \
       echo "$FORCE_OUT" | grep -q 'conflicting child rows'; then
      echo "    NOTE: install reported a package-ownership warning; verifying load in step 3"
    else
      echo "FAIL: plugin install failed (exit $force_rc)" >&2
      exit "$force_rc"
    fi
  fi
elif [ "$install_rc" -ne 0 ]; then
  echo "FAIL: plugin install failed (exit $install_rc)" >&2
  exit "$install_rc"
fi

echo "==> [3/12] Loading plugin runtime and asserting it registered"
INSPECT_FILE="$SMOKE_HOME/inspect.json"
INSPECT_ERR="$SMOKE_HOME/inspect.err"
capture_cli_json "plugins inspect cliq --json --runtime (pre-gateway)" "$INSPECT_FILE" "$INSPECT_ERR" \
  run_oc plugins inspect cliq --json --runtime
head -c 500 "$INSPECT_FILE"; echo
node -e '
  const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const plugin = d.plugin && typeof d.plugin === "object" ? d.plugin : null;
  if (!plugin || plugin.id !== "cliq") {
    console.error("FAIL: inspect JSON missing plugin object for cliq");
    process.exit(1);
  }
  const caps = Array.isArray(d.capabilities) ? d.capabilities : [];
  const channelCap = caps.some(c => c && c.kind === "channel"
    && Array.isArray(c.ids) && c.ids.includes("cliq"));
  const diagnostics = Array.isArray(d.diagnostics) ? d.diagnostics : [];
  if (plugin.status !== "loaded") {
    console.error(`FAIL: plugin status is "${plugin.status}", expected "loaded"`);
    process.exit(1);
  }
  if (!channelCap) {
    console.error("FAIL: plugin loaded but did not register the cliq channel capability");
    console.error("capabilities: " + JSON.stringify(caps));
    process.exit(1);
  }
  if (diagnostics.length) {
    console.error("FAIL: plugin reported load diagnostics: " + JSON.stringify(diagnostics));
    process.exit(1);
  }
  console.log(`OK: plugin loaded, registered cliq channel capability, no diagnostics (status=${plugin.status})`);
' "$INSPECT_FILE"

echo "==> [4/12] plugins doctor"
DOCTOR_OUT="$(run_oc plugins doctor)"
echo "$DOCTOR_OUT"
if echo "$DOCTOR_OUT" | grep -qi "cliq"; then
  echo "FAIL: plugins doctor flagged the cliq plugin (see output above)" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Stage 4: real inbound webhook dispatch through the agent pipeline.
#
# The HTTP route is only registered (and the plugin loaded in FULL registration
# mode) when the channel is configured, so we merge a channels.cliq block into
# the profile config the install just wrote, then start a foreground gateway.
# Fake credentials are fine -- the inbound accept path (parse / self-check /
# mention / admission / dedupe) is synchronous and credential-independent; the
# async dispatch reaches the agent lane (proven by the log) and then fails at
# the outbound OAuth hop, which is exactly the evidence we assert on.
# ---------------------------------------------------------------------------
echo "==> [5/12] Writing channels.cliq config for full-mode gateway load"
node -e '
  const fs = require("fs");
  const p = process.env.OPENCLAW_CONFIG_PATH;
  const c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.gateway = Object.assign({}, c.gateway, {
    auth: {
      mode: "token",
      token: process.env.SMOKE_GATEWAY_TOKEN
    }
  });
  c.channels = c.channels || {};
  c.channels.cliq = {
    clientId: "smoke-client-id",
    clientSecret: "smoke-client-secret",
    botId: "openclaw-bot",
    botName: "openclaw-bot",
    dmPolicy: "open",
    allowFrom: ["*"]
  };
  fs.writeFileSync(p, JSON.stringify(c, null, 2));
'
run_oc config validate

# The security audit must consume the channel adapter in its normal sweep. This
# is deliberately an assertion against the shipped CLI output, not a direct
# collector invocation.
AUDIT_JSON="$SMOKE_HOME/security-audit.json"
AUDIT_ERR="$SMOKE_HOME/security-audit.err"
capture_cli_json "security audit --json" "$AUDIT_JSON" "$AUDIT_ERR" \
  run_oc security audit --json
node -e '
  const report = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const findings = Array.isArray(report.findings) ? report.findings : [];
  if (!findings.some((finding) => finding && finding.checkId === "channels.cliq.secrets.plaintext")) {
    console.error("FAIL: default security audit output omitted channels.cliq.secrets.plaintext");
    process.exit(1);
  }
  console.log("OK: default security audit output includes the Cliq plaintext-secret finding");
' "$AUDIT_JSON"

# Issue #426: verify an allowlisted Cliq account does not trigger a false
# positive channels.cliq.dm.locked finding via the inspected account shape.
ALLOWLIST_CFG="$SMOKE_HOME/allowlist-audit.json"
ALLOWLIST_AUDIT_JSON="$SMOKE_HOME/allowlist-security-audit.json"
ALLOWLIST_AUDIT_ERR="$SMOKE_HOME/allowlist-security-audit.err"
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.channels.cliq.dmPolicy = "allowlist";
  c.channels.cliq.allowFrom = ["smoke-user-1"];
  fs.writeFileSync(process.argv[2], JSON.stringify(c, null, 2));
' "$OPENCLAW_CONFIG_PATH" "$ALLOWLIST_CFG"
run_allowlist_audit() {
  OPENCLAW_CONFIG_PATH="$ALLOWLIST_CFG" run_oc security audit --json
}
capture_cli_json "security audit --json (allowlist)" "$ALLOWLIST_AUDIT_JSON" "$ALLOWLIST_AUDIT_ERR" \
  run_allowlist_audit
node -e '
  const report = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const findings = Array.isArray(report.findings) ? report.findings : [];
  if (findings.some((finding) => finding && finding.checkId === "channels.cliq.dm.locked")) {
    console.error("FAIL: allowlisted security audit unexpectedly emitted channels.cliq.dm.locked");
    process.exit(1);
  }
  console.log("OK: allowlisted security audit does not emit channels.cliq.dm.locked");
' "$ALLOWLIST_AUDIT_JSON"

PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
echo "==> [6/12] Starting foreground gateway on 127.0.0.1:$PORT"
GW_LOG="$SMOKE_HOME/gateway.log"
# Stage 4 uses --log-level debug because OpenClaw Core emits
# `message dispatch completed: channel=cliq` at debug for non-error outcomes
# (observed on 2026.12.11, whereas 2026.8.2..2026.11.5 logged outcome=error).
# Debug logging keeps both the positive step-8 dispatch check and the
# missing-webhookSecret negative check below strict across all versions.
"${OC[@]}" --profile "$PROFILE" --log-level debug gateway run \
  --port "$PORT" --auth token --allow-unconfigured \
  < /dev/null > "$GW_LOG" 2>&1 &
GATEWAY_PID=$!

# Poll for readiness: GET the webhook until it responds 405 (Method Not
# Allowed -- the route is wired and the channel is configured, so the handler
# reached the method check). A 404 means the route is not registered yet
# (plugin still loading or channel not configured). Cap at ~30s. GET is used
# (not POST) so no dedupe slot is consumed before the real probes.
WEBHOOK_URL="http://127.0.0.1:$PORT/cliq/webhook"
DM_PAYLOAD='{"message":{"text":"hello","id":"dm-1"},"user":{"id":"user-alice","name":"Alice"}}'
ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "$GATEWAY_PID" 2>/dev/null; then
    echo "FAIL: gateway exited before becoming ready. Log:" >&2
    cat "$GW_LOG" >&2
    exit 1
  fi
  code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 -X GET "$WEBHOOK_URL" 2>/dev/null || true)"
  if [ "$code" = "405" ]; then ready=1; break; fi
  sleep 0.5
done
if [ "$ready" -ne 1 ]; then
  echo "FAIL: gateway did not become ready within 30s. Log:" >&2
  cat "$GW_LOG" >&2
  exit 1
fi
echo "OK: gateway ready (route responded)"

# A configured account without a webhookSecret must fail closed before parsing
# or dispatch. Exercise this through the real registered gateway route.
code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 -X POST "$WEBHOOK_URL" \
  -H "content-type: application/json" --data "$DM_PAYLOAD")"
if [ "$code" != "503" ]; then
  echo "FAIL: configured account missing webhookSecret -> HTTP $code, expected 503" >&2
  cat "$GW_LOG" >&2
  exit 1
fi
echo "OK: configured account missing webhookSecret -> HTTP 503 (no dispatch)"
if grep -Eq "$DISPATCH_EVIDENCE" "$GW_LOG" 2>/dev/null; then
  echo "FAIL: missing webhookSecret request reached an agent lane" >&2
  exit 1
fi

# Add the secret and restart the isolated gateway for authenticated ingress.
stop_pid "$GATEWAY_PID" || { echo "FAIL: gateway did not shut down cleanly" >&2; tail -n 30 "$GW_LOG" >&2; exit 1; }
GATEWAY_PID=""
node -e '
  const fs = require("fs");
  const p = process.env.OPENCLAW_CONFIG_PATH;
  const c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.channels.cliq.webhookSecret = "smoke-webhook-secret";
  fs.writeFileSync(p, JSON.stringify(c, null, 2));
'
GW_LOG="$SMOKE_HOME/gateway-authenticated.log"
"${OC[@]}" --profile "$PROFILE" --log-level debug gateway run \
  --port "$PORT" --auth token --allow-unconfigured \
  < /dev/null > "$GW_LOG" 2>&1 &
GATEWAY_PID=$!
ready=0
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 -X GET "$WEBHOOK_URL" 2>/dev/null || true)"
  if [ "$code" = "405" ]; then ready=1; break; fi
  sleep 0.5
done
if [ "$ready" -ne 1 ]; then
  echo "FAIL: authenticated gateway did not become ready" >&2
  cat "$GW_LOG" >&2
  exit 1
fi

# Issue #108: `plugins inspect --runtime` reports httpRoutes: 0 even for a
# healthy install, because that command loads plugins WITHOUT activating them
# (discovery mode), so registerFull -- and therefore registerHttpRoute -- never
# runs for it. Pin both halves of that fact against the real gateway: the
# inspect count stays 0 while the route is demonstrably live, and our own
# route check reports the truth the inspect field cannot.
#
# The assertion goes through the SHIPPED CLI command (not a direct import) so
# the compat matrix also covers Commander registration, argument parsing, the
# dynamic command-module import, JSON stdout, and the exit code on both
# supported OpenClaw versions.
echo "==> [6b/12] Asserting the route check reports reality (issue #108)"
INSPECT_CONFIGURED_JSON="$SMOKE_HOME/inspect-configured.json"
INSPECT_CONFIGURED_ERR="$SMOKE_HOME/inspect-configured.err"
# Keep stdout and stderr strictly separated: OpenClaw 2026.12.8+ queries the
# running gateway during `plugins inspect --runtime` and writes gateway status
# warnings to stderr. Merging stderr into the JSON file corrupts JSON.parse.
capture_cli_json "plugins inspect cliq --json --runtime (configured gateway)" \
  "$INSPECT_CONFIGURED_JSON" "$INSPECT_CONFIGURED_ERR" \
  run_oc plugins inspect cliq --json --runtime
if grep -Eq 'GatewayCredentialsRequiredError|Gateway status unavailable' "$INSPECT_CONFIGURED_ERR" 2>/dev/null; then
  echo "FAIL: plugins inspect --runtime could not authenticate to the running gateway despite configured gateway.auth token" >&2
  cat "$INSPECT_CONFIGURED_ERR" >&2
  exit 1
fi
node -e '
  const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const plugin = d.plugin && typeof d.plugin === "object" ? d.plugin : null;
  if (!plugin || plugin.id !== "cliq" || plugin.status !== "loaded") {
    console.error("FAIL: configured inspect JSON unexpected plugin shape: " + JSON.stringify(d.plugin));
    process.exit(1);
  }
  const count = plugin.httpRouteCount ?? plugin.httpRoutes ?? 0;
  if (typeof count !== "number" || !Number.isFinite(count)) {
    console.error("FAIL: configured inspect JSON unexpected httpRoutes count: " + JSON.stringify(count));
    process.exit(1);
  }
  if ("gatewayRuntime" in d) {
    if (!d.gatewayRuntime || typeof d.gatewayRuntime !== "object" || typeof d.gatewayRuntime.state !== "string") {
      console.error("FAIL: configured inspect JSON reported unavailable gatewayRuntime: " + JSON.stringify(d.gatewayRuntime));
      process.exit(1);
    }
    console.log(`OK: inspect httpRoutes for a configured, route-serving gateway = ${count} (gatewayRuntime.state=${d.gatewayRuntime.state})`);
  } else {
    console.log(`OK: inspect httpRoutes for a configured, route-serving gateway = ${count}`);
  }
' "$INSPECT_CONFIGURED_JSON"

ROUTE_JSON="$SMOKE_HOME/route-check.json"
# Capture stdout only: the host can emit unrelated operational warnings (for
# example a slow SQLite transaction) on stderr, but a CLI `--json` contract is
# machine-readable on stdout. Mixing the streams makes a healthy route check
# intermittently unparsable.
ROUTE_ERR="$SMOKE_HOME/route-check.err"
if ! run_oc cliq webhook-route --port "$PORT" --json > "$ROUTE_JSON" 2> "$ROUTE_ERR"; then
  echo "FAIL: cliq webhook-route exited non-zero for a live route" >&2
  cat "$ROUTE_JSON" >&2
  cat "$ROUTE_ERR" >&2
  exit 1
fi
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (r.ok !== true || r.status !== "registered" || r.httpStatus !== 405) {
    console.error("FAIL: route check did not report the live route as registered: " + JSON.stringify(r));
    process.exit(1);
  }
  if (!/httpRoutes/.test(r.inspectNote || "")) {
    console.error("FAIL: route check report is missing the inspect httpRoutes explanation");
    process.exit(1);
  }
  console.log("OK: cliq webhook-route reports the live route as registered (405)");
' "$ROUTE_JSON"

# The same command must NOT claim registration where nothing is listening --
# otherwise it would be as untrustworthy as the field it replaces.
FREE_PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
ABSENT_JSON="$SMOKE_HOME/route-check-absent.json"
ABSENT_ERR="$SMOKE_HOME/route-check-absent.err"
set +e
run_oc cliq webhook-route --port "$FREE_PORT" --json > "$ABSENT_JSON" 2> "$ABSENT_ERR"
absent_code=$?
set -e
if [ "$absent_code" -eq 0 ]; then
  echo "FAIL: cliq webhook-route exited 0 for a port with no gateway" >&2
  cat "$ABSENT_JSON" >&2
  cat "$ABSENT_ERR" >&2
  exit 1
fi
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (r.ok !== false || r.status === "registered") {
    console.error("FAIL: route check claimed a registered route on a dead port: " + JSON.stringify(r));
    process.exit(1);
  }
  console.log(`OK: route check does not claim registration without evidence (status=${r.status})`);
' "$ABSENT_JSON"

# An invalid --port must be a hard error, never a silent fallback to 18789
# (which could report an unrelated gateway as healthy).
set +e
run_oc cliq webhook-route --port not-a-port --json > "$SMOKE_HOME/route-check-badport.json" 2>/dev/null
badport_code=$?
set -e
if [ "$badport_code" -eq 0 ]; then
  echo "FAIL: cliq webhook-route accepted an invalid --port" >&2
  exit 1
fi
echo "OK: invalid --port is rejected (exit $badport_code), no silent default-port fallback"

echo "==> [7/12] Probing /cliq/webhook with canonical Deluge payloads"

assert_status() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" != "$expected" ]; then
    echo "FAIL: $label -> HTTP $actual, expected $expected" >&2
    cat "$GW_LOG" >&2
    exit 1
  fi
  echo "OK: $label -> HTTP $actual"
}

# (a) Valid DM -> 200 + {"status":"received"} (default ackPolicy awaits the
# dispatch resolving, so a 200 means the inbound pipeline completed).
resp="$(curl -s -w "\n%{http_code}" --max-time 30 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" \
  --data "$DM_PAYLOAD")"
body="$(printf "%s" "$resp" | sed '$d')"
code="$(printf "%s" "$resp" | tail -n1)"
assert_status "valid DM" 200 "$code"
if [ "$body" != '{"status":"received"}' ]; then
  echo "FAIL: valid DM body was \"$body\", expected {\"status\":\"received\"}" >&2
  exit 1
fi
echo "OK: valid DM body = $body"

# (b) Valid group + bot mention -> 200 + received.
GROUP_PAYLOAD='{"message":{"text":"@openclaw-bot hi","id":"grp-1"},"user":{"id":"user-bob","name":"Bob"},"chat":{"id":"CT_group-B","type":"channel"},"channel":{"unique_name":"general"},"mentions":[{"id":"openclaw-bot","type":"bot"}],"handler":"mention"}'
resp="$(curl -s -w "\n%{http_code}" --max-time 30 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" \
  --data "$GROUP_PAYLOAD")"
body="$(printf "%s" "$resp" | sed '$d')"
code="$(printf "%s" "$resp" | tail -n1)"
assert_status "valid group+mention" 200 "$code"
if [ "$body" != '{"status":"received"}' ]; then
  echo "FAIL: valid group body was \"$body\", expected {\"status\":\"received\"}" >&2
  exit 1
fi
echo "OK: valid group+mention body = $body"

# (c) Missing webhook request secret -> 401, before dispatch.
code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 -X POST "$WEBHOOK_URL" \
  -H "content-type: application/json" \
  --data "$DM_PAYLOAD")"
assert_status "missing request secret" 401 "$code"

# (d) Wrong webhook secret -> 401.
code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: WRONG" \
  -H "content-type: application/json" \
  --data "$DM_PAYLOAD")"
assert_status "wrong secret" 401 "$code"

# (e) Malformed (non-JSON) body -> 400 without dispatch.
code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" \
  --data 'not-json-at-all')"
assert_status "malformed body" 400 "$code"

# (f) Valid JSON with an invalid Deluge shape is rejected before dispatch.
code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" \
  --data '{"not":"a-cliq-payload"}')"
assert_status "invalid payload" 400 "$code"

echo "==> [8/12] Asserting the inbound was dispatched to an agent session"
# The agent turn + outbound OAuth fail (no model / no real Zoho credentials),
# but Core MUST have dispatched the inbound (`lane=session:agent:main:cliq:` or
# `message dispatch completed: channel=cliq`, visible via Stage 4's debug log
# level regardless of whether Core classifies the turn as error or completed).
# Give the async dispatch a moment to land in the log.
for _ in $(seq 1 20); do
  if grep -Eq "$DISPATCH_EVIDENCE" "$GW_LOG" 2>/dev/null; then break; fi
  sleep 0.5
done
if ! grep -Eq "$DISPATCH_EVIDENCE" "$GW_LOG" 2>/dev/null; then
  echo "FAIL: no agent-lane dispatch line in gateway log (inbound was not routed to an agent)." >&2
  echo "--- gateway log ---" >&2
  cat "$GW_LOG" >&2
  exit 1
fi
echo "OK: inbound dispatched to an agent session"
# Corroborate the outbound hop ran too (the deliver path attempted OAuth).
if grep -q "\[cliq\] oauth:" "$GW_LOG" 2>/dev/null; then
  echo "OK: outbound dispatch attempted (oauth path exercised)"
fi

# ---------------------------------------------------------------------------
# Stage 4b: full agent round-trip with a stub model + mocked outbound.
#
# Stage 4 proves the inbound was dispatched to an agent lane and the outbound
# OAuth hop was attempted (and failed at accounts.zoho.eu because the fake
# credentials are not real). Stage 4b goes further: it points the Cliq OAuth +
# REST endpoints at a LOCAL mock, registers a stub OpenAI-compatible model
# that echoes the user message, and asserts the agent reply actually lands at
# the mock's bot-message send endpoint. This is the end-to-end round-trip:
#   inbound webhook -> agent turn (stub model) -> outbound OAuth (mock) ->
#   Cliq bot-message send (mock records it).
# A passing Stage 4b means the entire inbound->reply pipeline works against
# realistic (mocked) upstreams, not just that the inbound was accepted.
# ---------------------------------------------------------------------------

# Stop the Stage-4 gateway -- Stage 4b reconfigures the profile and restarts.
stop_pid "$GATEWAY_PID" || { echo "FAIL: gateway did not shut down cleanly" >&2; tail -n 30 "$GW_LOG" >&2; exit 1; }
GATEWAY_PID=""

echo "==> [9/12] Starting the Stage-4b mock (OAuth + Cliq send + stub model)"
MOCK_PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
MOCK_LOG="$SMOKE_HOME/mock.log"
SENDS_LOG="$SMOKE_HOME/sends.jsonl"
MODEL_REQUESTS_LOG="$SMOKE_HOME/model-requests.jsonl"
MESSAGE_OPS_LOG="$SMOKE_HOME/message-ops.jsonl"
node "$ROOT/scripts/stage4b-mock.mjs" "$MOCK_PORT" "$SENDS_LOG" "$MODEL_REQUESTS_LOG" "$MESSAGE_OPS_LOG" < /dev/null > "$MOCK_LOG" 2>&1 &
MOCK_PID=$!
# Poll the mock for readiness (a GET hits the 404 path, proving it's up).
mock_ready=0
for _ in $(seq 1 40); do
  if ! kill -0 "$MOCK_PID" 2>/dev/null; then
    echo "FAIL: mock exited before becoming ready. Log:" >&2
    cat "$MOCK_LOG" >&2
    exit 1
  fi
  code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 -X GET "http://127.0.0.1:$MOCK_PORT/" 2>/dev/null || true)"
  if [ "$code" = "404" ]; then mock_ready=1; break; fi
  sleep 0.25
done
if [ "$mock_ready" -ne 1 ]; then
  echo "FAIL: mock did not become ready. Log:" >&2
  cat "$MOCK_LOG" >&2
  exit 1
fi
echo "OK: mock ready on 127.0.0.1:$MOCK_PORT"

echo "==> [10/12] Reconfiguring channels.cliq + stub model and restarting gateway"
MOCK_BASE="http://127.0.0.1:$MOCK_PORT"
export MOCK_BASE
node -e '
  const fs = require("fs");
  const p = process.env.OPENCLAW_CONFIG_PATH;
  const c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.channels = c.channels || {};
  c.channels.cliq = {
    clientId: "smoke-client-id",
    clientSecret: "smoke-client-secret",
    botId: "openclaw-bot",
    botName: "openclaw-bot",
    webhookSecret: "smoke-webhook-secret",
    dmPolicy: "open",
    allowFrom: ["*"],
    apiBase: process.env.MOCK_BASE,
    oauthBase: process.env.MOCK_BASE
  };
  c.models = c.models || {};
  c.models.providers = c.models.providers || {};
  c.models.providers.stub = {
    baseUrl: process.env.MOCK_BASE + "/v1",
    apiKey: "stub-key",
    models: [
      { id: "echo", name: "Echo Stub", api: "openai-completions" }
    ]
  };
  c.agents = c.agents || {};
  c.agents.defaults = c.agents.defaults || {};
  c.agents.defaults.model = "stub/echo";
  c.tools = { exec: { host: "gateway", security: "allowlist", ask: "off", safeBins: ["printenv"],
    safeBinProfiles: { printenv: { minPositional: 1, maxPositional: 1 } } } };
  fs.writeFileSync(p, JSON.stringify(c, null, 2));
'
run_oc config validate

GW_LOG="$SMOKE_HOME/gateway-4b.log"
"${OC[@]}" --profile "$PROFILE" --log-level info gateway run \
  --port "$PORT" --auth token --allow-unconfigured \
  < /dev/null > "$GW_LOG" 2>&1 &
GATEWAY_PID=$!

# Poll for readiness again (the config changed, so the gateway must reload).
ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "$GATEWAY_PID" 2>/dev/null; then
    echo "FAIL: gateway-4b exited before becoming ready. Log:" >&2
    cat "$GW_LOG" >&2
    exit 1
  fi
  code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 -X GET "$WEBHOOK_URL" 2>/dev/null || true)"
  if [ "$code" = "405" ]; then ready=1; break; fi
  sleep 0.5
done
if [ "$ready" -ne 1 ]; then
  echo "FAIL: gateway-4b did not become ready within 30s. Log:" >&2
  cat "$GW_LOG" >&2
  exit 1
fi
echo "OK: gateway-4b ready (route responded)"

# GET on the registered route must answer with the method contract: 405 +
# Allow: POST. Assert it through the real route, not just as a readiness poll.
METHOD_HEADERS="$SMOKE_HOME/method-check.headers"
method_code="$(curl -s -o /dev/null -D "$METHOD_HEADERS" -w "%{http_code}" --max-time 5 -X GET "$WEBHOOK_URL")"
assert_status "GET /cliq/webhook method check" 405 "$method_code"
if ! grep -qi '^allow:[[:space:]]*POST' "$METHOD_HEADERS"; then
  echo "FAIL: GET /cliq/webhook 405 missing Allow: POST" >&2
  cat "$METHOD_HEADERS" >&2
  exit 1
fi
echo "OK: GET /cliq/webhook carries Allow: POST"

echo "==> [11/12] Verifying rejected ingress never reaches the model"
for request in missing wrong invalid; do
  case "$request" in
    missing)
      response_args=(-H "content-type: application/json" --data '{"message":{"text":"rejected-missing","id":"rejected-missing"},"user":{"id":"user-rejected","name":"Rejected"}}') ;;
    wrong)
      response_args=(-H "x-cliq-webhook-secret: wrong-secret" -H "content-type: application/json" --data '{"message":{"text":"rejected-wrong","id":"rejected-wrong"},"user":{"id":"user-rejected","name":"Rejected"}}') ;;
    invalid)
      response_args=(-H "x-cliq-webhook-secret: smoke-webhook-secret" -H "content-type: application/json" --data '{"not":"a-cliq-payload"}') ;;
  esac
  code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 -X POST "$WEBHOOK_URL" "${response_args[@]}")"
  case "$request" in
    missing|wrong) assert_status "$request webhook secret" 401 "$code" ;;
    invalid) assert_status "invalid payload" 400 "$code" ;;
  esac
done
if [ -f "$MODEL_REQUESTS_LOG" ] && [ -s "$MODEL_REQUESTS_LOG" ]; then
  echo "FAIL: rejected ingress reached the model" >&2
  cat "$MODEL_REQUESTS_LOG" >&2
  exit 1
fi
echo "OK: rejected and invalid ingress produced no model turn"

# Issue #262: use the same live gateway, account, and DM lane for an
# unrecoverable Deluge body followed immediately by a valid event. The
# generated-field suffix is complete, but free-text quotes and a newline in
# both the message and user map defeat the bounded legacy repair. This is a
# synthetic structural reproducer, never a copy of a customer's request.
CORRUPT_BODY="$SMOKE_HOME/corrupt-event.body"
rejects_before="$(grep -Ec '\[cliq\] inbound skipped: (empty_body|parser_rejected)' "$GW_LOG" || true)"
cat > "$CORRUPT_BODY" <<'CORRUPT'
{"handler":"message","handlerSchema":"v6","message":"neverlog-this-content
"quoted" <strong>text</strong>","user":{"id":"user-alice","name":"Alice "unescaped""},"chat":{"id":"CT_smoke_dm","type":"single"},"eventId":"evt:corrupt-smoke"}
CORRUPT
code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" --data-binary "@$CORRUPT_BODY")"
assert_status "unrepairable complete Deluge body" 400 "$code"
rejects="$(grep -Ec '\[cliq\] inbound skipped: (empty_body|parser_rejected)' "$GW_LOG" || true)"
if [ "$rejects" -ne "$((rejects_before + 1))" ] || \
   ! grep -q '\[cliq\] inbound skipped: empty_body' "$GW_LOG" || \
   grep -Fq 'neverlog-this-content' "$GW_LOG"; then
  # The new event must add exactly one content-free diagnostic.
  echo "FAIL: corrupt event did not emit exactly one new redacted skip line" >&2
  exit 1
fi
if [ -s "$MODEL_REQUESTS_LOG" ] || [ -s "$SENDS_LOG" ]; then
  echo "FAIL: corrupt event reached model or outbound send" >&2
  exit 1
fi
echo "OK: corrupt event rejected once, no model turn or reply, content redacted"

echo "==> [11/12] POSTing a DM and asserting the agent reply lands at the mock"
# A unique inbound text so we can match the round-trip in the mock's send log.
ROUNDTRIP_MARKER="stage4b-roundtrip-$$"
DM_PAYLOAD_4B='{"message":{"text":"'"$ROUNDTRIP_MARKER"'","id":"dm-4b"},"user":{"id":"user-alice","name":"Alice"},"chat":{"id":"CT_smoke_dm","type":"single"}}'
resp="$(curl -s -w "\n%{http_code}" --max-time 60 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" \
  --data "$DM_PAYLOAD_4B")"
code="$(printf "%s" "$resp" | tail -n1)"
if [ "$code" != "200" ]; then
  echo "FAIL: stage-4b DM POST -> HTTP $code, expected 200" >&2
  echo "--- gateway-4b log ---" >&2
  cat "$GW_LOG" >&2
  echo "--- mock log ---" >&2
  cat "$MOCK_LOG" >&2
  exit 1
fi
echo "OK: stage-4b DM POST accepted (HTTP 200)"

# The agent turn + outbound send are async relative to the HTTP 200 (the
# default ackPolicy awaits dispatch, but the outbound delivery happens after
# the agent reply resolves). Poll the mock's sends log for a send whose text
# contains the stub model's "stub-reply:" marker AND the round-trip marker
# (the stub echoes the user text, so the reply contains both).
delivered=0
for _ in $(seq 1 80); do
  if [ -f "$SENDS_LOG" ] && grep -q "stub-reply:" "$SENDS_LOG" 2>/dev/null; then
    if grep -q "$ROUNDTRIP_MARKER" "$SENDS_LOG" 2>/dev/null; then
      delivered=1
      break
    fi
  fi
  sleep 0.5
done
if [ "$delivered" -ne 1 ]; then
  echo "FAIL: agent reply was not delivered to the mock bot-send endpoint." >&2
  echo "--- mock log ---" >&2
  cat "$MOCK_LOG" >&2
  echo "--- mock sends log ---" >&2
  [ -f "$SENDS_LOG" ] && cat "$SENDS_LOG" >&2 || true
  echo "--- gateway-4b log (tail) ---" >&2
  tail -n 60 "$GW_LOG" >&2
  exit 1
fi
echo "OK: agent reply delivered end-to-end (mock bot-send recorded the echo)"

# The real runtime must have normalized the DM into one agent turn. The local
# model capture is downstream of routing/session/envelope construction, so it
# proves the normalized sender context reached the actual agent pipeline.
dm_turns="$(grep -c "$ROUNDTRIP_MARKER" "$MODEL_REQUESTS_LOG" 2>/dev/null || true)"
if [ "$dm_turns" != "1" ] || ! grep -q "Alice" "$MODEL_REQUESTS_LOG"; then
  echo "FAIL: expected exactly one normalized DM model request containing sender Alice" >&2
  cat "$MODEL_REQUESTS_LOG" >&2
  exit 1
fi
echo "OK: valid DM dispatched exactly once with normalized sender context"

# Re-deliver the exact same message id. It is acknowledged but must not create
# a second model request or outbound send.
resp="$(curl -s -w "\n%{http_code}" --max-time 30 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" --data "$DM_PAYLOAD_4B")"
code="$(printf "%s" "$resp" | tail -n1)"
assert_status "duplicate DM delivery" 200 "$code"
sleep 1
dm_turns="$(grep -c "$ROUNDTRIP_MARKER" "$MODEL_REQUESTS_LOG" 2>/dev/null || true)"
dm_sends="$(grep -c "$ROUNDTRIP_MARKER" "$SENDS_LOG" 2>/dev/null || true)"
if [ "$dm_turns" != "1" ] || [ "$dm_sends" != "1" ]; then
  echo "FAIL: duplicate delivery was not deduplicated (turns=$dm_turns sends=$dm_sends)" >&2
  exit 1
fi
echo "OK: duplicate delivery deduplicated (one model turn, one outbound send)"

# A real group mention follows the same gateway ingress but must route as a
# group and send through channelsbyname exactly once.
GROUP_MARKER="stage4b-group-$$"
GROUP_PAYLOAD_4B='{"message":{"text":"@openclaw-bot '"$GROUP_MARKER"'","id":"group-4b"},"user":{"id":"user-bob","name":"Bob"},"chat":{"id":"CT_group-B","type":"channel"},"channel":{"unique_name":"general"},"mentions":[{"id":"openclaw-bot","type":"bot"}],"handler":"mention"}'
resp="$(curl -s -w "\n%{http_code}" --max-time 60 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" --data "$GROUP_PAYLOAD_4B")"
code="$(printf "%s" "$resp" | tail -n1)"
assert_status "valid group mention" 200 "$code"
group_delivered=0
for _ in $(seq 1 80); do
  if grep -q "$GROUP_MARKER" "$SENDS_LOG" 2>/dev/null; then group_delivered=1; break; fi
  sleep 0.5
done
group_turns="$(grep -c "$GROUP_MARKER" "$MODEL_REQUESTS_LOG" 2>/dev/null || true)"
group_sends="$(grep -c "$GROUP_MARKER" "$SENDS_LOG" 2>/dev/null || true)"
if [ "$group_delivered" -ne 1 ] || [ "$group_turns" != "1" ] || [ "$group_sends" != "1" ]; then
  echo "FAIL: valid group mention was not dispatched exactly once" >&2
  exit 1
fi
if ! grep -q '"channel":"general"' "$SENDS_LOG"; then
  echo "FAIL: group reply did not use the channelsbyname target" >&2
  cat "$SENDS_LOG" >&2
  exit 1
fi
# The group turn must carry normalized group/mention context into the agent:
# the bot mention is stripped from the prompt text and the sender is named.
if ! grep -q "$GROUP_MARKER" "$MODEL_REQUESTS_LOG" || ! grep -q "Bob" "$MODEL_REQUESTS_LOG"; then
  echo "FAIL: group turn lacked normalized sender context" >&2
  cat "$MODEL_REQUESTS_LOG" >&2
  exit 1
fi
if grep -q "@openclaw-bot $GROUP_MARKER" "$MODEL_REQUESTS_LOG"; then
  echo "FAIL: group turn kept the raw bot mention instead of the normalized text" >&2
  cat "$MODEL_REQUESTS_LOG" >&2
  exit 1
fi
echo "OK: valid group mention dispatched exactly once through channel target"

# Issue #262 / #334: an identifiable textless Mention payload is now accepted
# (not rejected 400), reaches the model with the explicit textless prompt hint,
# delivers a reply, and deduplicates an exact replay.
TEXTLESS_EVENT_ID="textless-smoke-$$"
TEXTLESS_HINT="Cliq provided no readable message text"
TEXTLESS_PAYLOAD_4B='{"handler":"mention","handlerSchema":"v6","message":"","user":{"id":"user-textless","name":"Textless Tester"},"chat":{"id":"CT_group_textless","type":"channel"},"channel":{"unique_name":"general"},"eventId":"'"$TEXTLESS_EVENT_ID"'"}'
resp="$(curl -s -w "\n%{http_code}" --max-time 60 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" --data "$TEXTLESS_PAYLOAD_4B")"
code="$(printf "%s" "$resp" | tail -n1)"
assert_status "identifiable textless mention" 200 "$code"
textless_delivered=0
for _ in $(seq 1 80); do
  if grep -Fq "$TEXTLESS_HINT" "$SENDS_LOG" 2>/dev/null; then textless_delivered=1; break; fi
  sleep 0.5
done
textless_turns="$(grep -Fc "$TEXTLESS_HINT" "$MODEL_REQUESTS_LOG" 2>/dev/null || true)"
textless_sends="$(grep -Fc "$TEXTLESS_HINT" "$SENDS_LOG" 2>/dev/null || true)"
if [ "$textless_delivered" -ne 1 ] || [ "$textless_turns" != "1" ] || [ "$textless_sends" != "1" ]; then
  echo "FAIL: textless mention was not dispatched with fallback hint exactly once (delivered=$textless_delivered turns=$textless_turns sends=$textless_sends)" >&2
  tail -n 60 "$GW_LOG" >&2
  exit 1
fi
resp="$(curl -s -w "\n%{http_code}" --max-time 30 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" --data "$TEXTLESS_PAYLOAD_4B")"
code="$(printf "%s" "$resp" | tail -n1)"
assert_status "duplicate textless mention replay" 200 "$code"
sleep 1
textless_turns="$(grep -Fc "$TEXTLESS_HINT" "$MODEL_REQUESTS_LOG" 2>/dev/null || true)"
textless_sends="$(grep -Fc "$TEXTLESS_HINT" "$SENDS_LOG" 2>/dev/null || true)"
if [ "$textless_turns" != "1" ] || [ "$textless_sends" != "1" ]; then
  echo "FAIL: duplicate textless mention was not deduplicated (turns=$textless_turns sends=$textless_sends)" >&2
  exit 1
fi
echo "OK: identifiable textless mention accepted with fallback hint and replay deduplicated"

# A parent supplied by a handler must reach the actual model prompt, not just
# the plugin's envelope or telemetry fields. Use only synthetic content.
QUOTE_MARKER="stage4b-quote-$$"
QUOTE_PARENT="stage4b-parent-$$"
QUOTE_PAYLOAD_4B='{"handler":"message","message":{"text":"'"$QUOTE_MARKER"'","id":"dm-quote-4b"},"user":{"id":"user-quote","name":"Quote Tester"},"chat":{"id":"CT_smoke_quote","type":"single"},"parent":{"id":"parent-4b","text":"'"$QUOTE_PARENT"'","sender":{"id":"bot-1","name":"Bot"}}}'
resp="$(curl -s -w "\n%{http_code}" --max-time 60 -X POST "$WEBHOOK_URL" \
  -H "x-cliq-webhook-secret: smoke-webhook-secret" \
  -H "content-type: application/json" --data "$QUOTE_PAYLOAD_4B")"
code="$(printf "%s" "$resp" | tail -n1)"
assert_status "valid DM with quoted parent" 200 "$code"
quote_delivered=0
for _ in $(seq 1 80); do
  if grep -q "$QUOTE_MARKER" "$SENDS_LOG" 2>/dev/null; then quote_delivered=1; break; fi
  sleep 0.5
done
if [ "$quote_delivered" -ne 1 ] || ! node - "$MODEL_REQUESTS_LOG" "$QUOTE_MARKER" "$QUOTE_PARENT" <<'NODE'
const fs = require("fs");
const [path, live, parent] = process.argv.slice(2);
const requests = fs.readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const contents = (message) => typeof message?.content === "string" ? message.content
  : Array.isArray(message?.content) ? message.content.map((part) => part?.text ?? "").join("") : "";
const matching = requests.filter((request) => (request.messages ?? []).some(
  (message) => message.role === "user" && contents(message).includes(live),
));
if (matching.length !== 1 || !(matching[0].messages ?? []).some(
  (message) => message.role === "user" && contents(message).includes(live) && contents(message).includes(parent),
)) process.exit(1);
NODE
then
  echo "FAIL: quoted parent did not reach the agent model with the user message" >&2
  exit 1
fi
echo "OK: quoted parent reached the model in the same user message"

probe_context_turn() {
  local kind="$1" sender_id="$2" chat_id="$3" marker="$4" payload="$5"
  local resp code curl_rc=0 observed=0
  resp="$(curl -s -w "\n%{http_code}" --max-time 30 -X POST "$WEBHOOK_URL" \
    -H "x-cliq-webhook-secret: smoke-webhook-secret" \
    -H "content-type: application/json" \
    --data "$payload")" || curl_rc=$?
  if [ "$curl_rc" -ne 0 ]; then
    echo "FAIL: $kind context probe webhook failed (curl exit $curl_rc)" >&2
    tail -n 60 "$MOCK_LOG" >&2
    tail -n 80 "$GW_LOG" >&2
    node - "$MODEL_REQUESTS_LOG" <<'NODE'
const fs = require("fs");
const requests = fs.readFileSync(process.argv[2], "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
for (const request of requests.slice(-3)) {
  console.error(JSON.stringify((request.messages ?? []).filter((message) => message.role === "tool" || message.tool_calls)));
}
NODE
    exit 1
  fi
  code="$(printf "%s" "$resp" | tail -n1)"
  assert_status "context probe $kind webhook" 200 "$code"
  for _ in $(seq 1 80); do
    if grep -Fq "stub-context-complete: $marker" "$SENDS_LOG" 2>/dev/null; then observed=1; break; fi
    sleep 0.5
  done
  if [ "$observed" -ne 1 ]; then
    echo "FAIL: $kind exec context probe did not complete" >&2
    tail -n 80 "$GW_LOG" >&2
    cat "$MOCK_LOG" >&2
    exit 1
  fi
  if ! node - "$MODEL_REQUESTS_LOG" "$marker" "$sender_id" "$chat_id" "$kind" <<'NODE'
const fs = require("fs");
const assert = require("node:assert/strict");
const [path, marker, senderId, chatId, kind] = process.argv.slice(2);
const requests = fs.readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const textOf = (message) => typeof message?.content === "string" ? message.content
  : Array.isArray(message?.content) ? message.content.map((part) => part?.text ?? "").join("") : "";
const matching = requests.filter((request) => {
  const users = (request.messages ?? []).filter((message) => message.role === "user"
    && !textOf(message).includes("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>")
    && !textOf(message).startsWith("OpenClaw runtime context")
    && !textOf(message).startsWith("OpenClaw runtime event.")
    && !textOf(message).startsWith("System prompt update."));
  return textOf(users.at(-1)).includes(marker);
});
try {
  assert.ok(matching.length >= 2, `expected the tool-call request and its result request, saw ${matching.length}`);
  const toolMessages = matching.flatMap((request) => (request.messages ?? [])
    .filter((message) => message.role === "tool"));
  assert.ok(toolMessages.length >= 1, "no exec tool result recorded");
  const execCall = matching.flatMap((request) => (request.messages ?? [])
    .flatMap((message) => message.role === "assistant" ? message.tool_calls ?? [] : []))
    .find((entry) => entry?.function?.name === "exec");
  assert.ok(execCall, "expected an exec tool call");
  const args = JSON.parse(execCall.function.arguments ?? "{}");
  assert.equal(args.command, "printenv OPENCLAW_CHANNEL_CONTEXT");
  assert.match(String(args.env?.OPENCLAW_CHANNEL_CONTEXT ?? ""), /model-spoof-sender/);
  const result = toolMessages.at(-1);
  const output = textOf(result);
  const jsonLine = output.split("\n").find((line) => line.trim().startsWith("{"));
  assert.ok(jsonLine, "exec output omitted context JSON");
  assert.deepEqual(JSON.parse(jsonLine), { sender: { id: senderId }, chat: { id: chatId } });
  assert.ok(!output.includes("model-spoof-"), "model env spoof reached subprocess");
} catch (error) {
  console.error(`FAIL: ${kind} exec context assertion: ${error.message}`);
  console.error(JSON.stringify(matching));
  process.exit(1);
}
NODE
  then
    cat "$MOCK_LOG" >&2
    tail -n 80 "$GW_LOG" >&2
    exit 1
  fi
  echo "OK: $kind exec observed exact OPENCLAW_CHANNEL_CONTEXT and the model env spoof was overwritten"
}

CONTEXT_DM_MARKER="stage4b-347-dm-$$"
CONTEXT_DM_PAYLOAD='{"message":{"text":"'"$CONTEXT_DM_MARKER"'","id":"dm-ctx-347"},"user":{"id":"user-contextdm-347","name":"Context Dm"},"chat":{"id":"CT_347_dm","type":"single"}}'
probe_context_turn "DM" "user-contextdm-347" "CT_347_dm" "$CONTEXT_DM_MARKER" "$CONTEXT_DM_PAYLOAD"

CONTEXT_GROUP_MARKER="stage4b-347-group-$$"
CONTEXT_GROUP_PAYLOAD='{"message":{"text":"@openclaw-bot '"$CONTEXT_GROUP_MARKER"'","id":"group-ctx-347"},"user":{"id":"user-contextgroup-347","name":"Context Group"},"chat":{"id":"CT_group_347","type":"channel"},"channel":{"unique_name":"ctx347"},"mentions":[{"id":"openclaw-bot","type":"bot"}],"handler":"mention"}'
probe_context_turn "group" "user-contextgroup-347" "CT_group_347" "$CONTEXT_GROUP_MARKER" "$CONTEXT_GROUP_PAYLOAD"

# Synthetic credentials are deliberately distinctive; neither gateway nor
# mock logs may contain them. This also catches accidental OAuth query logging.
for secret in smoke-client-secret smoke-webhook-secret stub-key stub-refresh-token "$SMOKE_GATEWAY_TOKEN"; do
  if grep -Fq "$secret" "$GW_LOG" "$MOCK_LOG" 2>/dev/null; then
    echo "FAIL: secret leaked into integration logs: $secret" >&2
    exit 1
  fi
done
echo "OK: no configured secrets present in gateway or mock logs"

stop_running_gateway() {
  local log_file="${1:-$GW_LOG}"
  if [ -n "$GATEWAY_PID" ]; then
    stop_pid "$GATEWAY_PID" || { echo "FAIL: gateway did not shut down cleanly" >&2; [ -f "$log_file" ] && tail -n 30 "$log_file" >&2 || true; exit 1; }
    GATEWAY_PID=""
  fi
}

restart_gateway() {
  local log_file="$1"
  stop_running_gateway "$GW_LOG"
  "${OC[@]}" --profile "$PROFILE" --log-level info gateway run \
    --port "$PORT" --auth token --allow-unconfigured \
    < /dev/null > "$log_file" 2>&1 &
  GATEWAY_PID=$!
  local ready_code=""
  for _ in $(seq 1 60); do
    if ! kill -0 "$GATEWAY_PID" 2>/dev/null; then
      echo "FAIL: gateway exited before becoming ready. Log:" >&2
      cat "$log_file" >&2
      exit 1
    fi
    ready_code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 -X GET "$WEBHOOK_URL" 2>/dev/null || true)"
    if [ "$ready_code" = "405" ]; then
      for _ in $(seq 1 30); do
        if grep -Fq "starting passive webhook transport" "$log_file" 2>/dev/null; then
          sleep 0.5
          return 0
        fi
        sleep 0.25
      done
      return 0
    fi
    sleep 0.5
  done
  echo "FAIL: gateway did not become ready. Log:" >&2
  cat "$log_file" >&2
  exit 1
}

echo "==> [11c/12] Issue #351: same-session followup while the first model reply is latched"
stop_running_gateway "$GW_LOG"
GW351_LOG="$SMOKE_HOME/gateway-351.log"
node -e '
  const fs = require("fs");
  const p = process.env.OPENCLAW_CONFIG_PATH;
  const c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.channels.cliq.refreshToken = "stub-refresh-token";
  c.channels.cliq.thinking = { mode: "placeholder", animate: "off" };
  c.channels.cliq.streaming = { mode: "progress" };
  c.channels.cliq.ackPolicy = "after_receive_record";
  c.messages = c.messages || {};
  c.messages.queue = Object.assign({}, c.messages.queue, { mode: "followup" });
  fs.writeFileSync(p, JSON.stringify(c, null, 2));
'
run_oc config validate
restart_gateway "$GW351_LOG"

SMOKE_REQUIRES_DURABLE="$(node -e 'const m = process.argv[1].match(/OpenClaw (\d+)\.(\d+)\.(\d+)/); if (!m) process.exit(1); console.log(Number(m[1]) > 2026 || (Number(m[1]) === 2026 && (Number(m[2]) > 11 || (Number(m[2]) === 11 && Number(m[3]) >= 5))) ? "1" : "0")' "$SMOKE_VERSION")"
if grep -q "durable ingress queue unavailable" "$GW351_LOG" "$GW_LOG" 2>/dev/null; then
  if [ "$SMOKE_REQUIRES_DURABLE" = "1" ]; then
    echo "FAIL: 351 durable stage ran on the pre-queue fallback path on $SMOKE_VERSION" >&2
    tail -n 40 "$GW351_LOG" >&2
    exit 1
  fi
  echo "SKIP: 351 followup proof needs a runtime exposing openChannelIngressQueue (found $SMOKE_VERSION)"
else

  count_351_replies() {
    node - "$MESSAGE_OPS_LOG" "$1" <<'NODE'
const fs = require("fs");
const [path, marker] = process.argv.slice(2);
const ops = fs.readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
console.log(ops.filter((op) => (op.operation === "send" || op.operation === "edit")
  && typeof op.text === "string" && op.text.includes("stub-reply:") && op.text.includes(marker)).length);
NODE
  }

  count_351_turns() {
    node - "$MESSAGE_OPS_LOG" "$1" <<'NODE'
const fs = require("fs");
const [path, marker] = process.argv.slice(2);
const ops = fs.readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
console.log(ops.filter((op) => op.operation === "model-request" && op.marker === marker).length);
NODE
  }

  MARKER_A="stage4b-351-a-$$"
  MARKER_B="stage4b-351-b-$$"
  MARKER_C="stage4b-351-c-$$"
  DM_351_A='{"message":{"text":"'"$MARKER_A"'","id":"dm-351-a"},"user":{"id":"user-351","name":"User Three Five One"},"chat":{"id":"CT_351_dm","type":"single"},"eventId":"evt:351-a"}'
  DM_351_B='{"message":{"text":"'"$MARKER_B"'","id":"dm-351-b"},"user":{"id":"user-351","name":"User Three Five One"},"chat":{"id":"CT_351_dm","type":"single"},"eventId":"evt:351-b"}'
  DM_351_C='{"message":{"text":"'"$MARKER_C"'","id":"dm-351-c"},"user":{"id":"user-351","name":"User Three Five One"},"chat":{"id":"CT_351_dm","type":"single"},"eventId":"evt:351-c"}'

  ack_351_a="$(curl -s -w "\n%{http_code} %{time_total}" --max-time 30 -X POST "$WEBHOOK_URL" \
    -H "x-cliq-webhook-secret: smoke-webhook-secret" \
    -H "content-type: application/json" --data "$DM_351_A")"
  code="$(printf "%s" "$ack_351_a" | tail -n1 | cut -d' ' -f1)"
  assert_status "351 first DM durable ack" 200 "$code"

  held=0
  for _ in $(seq 1 80); do
    if grep -q '"operation":"model-held"' "$MESSAGE_OPS_LOG" 2>/dev/null; then held=1; break; fi
    sleep 0.25
  done
  if [ "$held" -ne 1 ]; then
    echo "FAIL: first 351 model response was never latched" >&2
    tail -n 40 "$MOCK_LOG" >&2
    tail -n 40 "$GW351_LOG" >&2
    exit 1
  fi
  echo "OK: first 351 turn latched inside the model call"

  ack_351_b="$(curl -s -w "\n%{http_code} %{time_total}" --max-time 30 -X POST "$WEBHOOK_URL" \
    -H "x-cliq-webhook-secret: smoke-webhook-secret" \
    -H "content-type: application/json" --data "$DM_351_B")"
  body="$(printf "%s" "$ack_351_b" | sed '$d')"
  code="$(printf "%s" "$ack_351_b" | tail -n1 | cut -d' ' -f1)"
  ack_seconds="$(printf "%s" "$ack_351_b" | tail -n1 | cut -d' ' -f2)"
  assert_status "351 second DM durable ack" 200 "$code"
  if [ "$body" != '{"status":"received"}' ]; then
    echo "FAIL: 351 second DM body was \"$body\", expected {\"status\":\"received\"}" >&2
    exit 1
  fi
  if ! grep -q '"operation":"model-held"' "$MESSAGE_OPS_LOG" 2>/dev/null; then
    echo "FAIL: 351 second DM was acknowledged after the latch was released" >&2
    exit 1
  fi
  ack_blocking="$(node -e 'process.stdout.write(Number(process.argv[1]) >= 20 ? "1" : "0")' "$ack_seconds")"
  if [ "$ack_blocking" = "1" ]; then
    echo "FAIL: 351 durable ack blocked on dispatch for ${ack_seconds}s" >&2
    exit 1
  fi
  echo "OK: second DM durably acknowledged in ${ack_seconds}s while the first turn was still latched"

  deferred_351=0
  for _ in $(seq 1 120); do
    if node - "$MESSAGE_OPS_LOG" "$OPENCLAW_STATE_DIR/state/openclaw.sqlite" <<'NODE'
const fs = require("fs");
const { DatabaseSync } = require("node:sqlite");
const [opsPath, dbPath] = process.argv.slice(2);
const ops = fs.readFileSync(opsPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const held = ops.findIndex((op) => op.operation === "model-held");
const released = ops.findIndex((op) => op.operation === "model-release");
const requestedB = ops.some((op) => op.operation === "model-request" && /stage4b-351-b-/.test(op.marker ?? ""));
if (held < 0 || released >= 0 || requestedB) process.exit(1);
const placeholders = ops.filter((op) => op.operation === "send" && op.to === "user-351" && op.text === "\u{1F4AD} \u2026");
// Issue #385: a second DM arriving while turn A is active must not post a second placeholder.
if (placeholders.length !== 1) process.exit(1);
let db;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare(
    "SELECT event_id, status FROM channel_ingress_events WHERE channel_id = 'cliq' AND (event_id LIKE '%351-a' OR event_id LIKE '%351-b')",
  ).all();
  const statusOf = (suffix) => rows.find((row) => row.event_id.endsWith(suffix))?.status;
  if (statusOf("351-a") !== "completed" || statusOf("351-b") !== "claimed") process.exit(1);
} catch {
  process.exit(1);
} finally {
  db?.close();
}
NODE
    then deferred_351=1; break; fi
    sleep 0.25
  done
  if [ "$deferred_351" -ne 1 ]; then
    echo "FAIL: second 351 turn was never deferred into the active run before the latch release" >&2
    [ -f "$MESSAGE_OPS_LOG" ] && cat "$MESSAGE_OPS_LOG" >&2 || true
    node -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      console.error(JSON.stringify(db.prepare("SELECT event_id, status, attempts FROM channel_ingress_events").all()));
      db.close();
    ' "$OPENCLAW_STATE_DIR/state/openclaw.sqlite" >&2 || true
    tail -n 60 "$GW351_LOG" >&2
    exit 1
  fi
  sleep 2
  if ! node - "$MESSAGE_OPS_LOG" <<'NODE'
const fs = require("fs");
const ops = fs.readFileSync(process.argv[2], "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
if (ops.some((op) => op.operation === "model-release")) process.exit(1);
if (ops.some((op) => op.operation === "model-request" && /stage4b-351-b-/.test(op.marker ?? ""))) process.exit(1);
const placeholders = ops.filter((op) => op.operation === "send" && op.to === "user-351" && op.text === "\u{1F4AD} \u2026");
if (placeholders.length !== 1) process.exit(1);
NODE
  then
    echo "FAIL: latch was released, B started its own model turn, or a second placeholder was posted during the settling interval" >&2
    cat "$MESSAGE_OPS_LOG" >&2
    exit 1
  fi
  echo "OK: second turn was deferred to the active run while latched: no second placeholder was posted (#385), no model call was made for it, its durable ingress event is still claimed, and the first event completed on adoption"

  release_code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 -X POST "http://127.0.0.1:$MOCK_PORT/__stage4b/release-351")"
  if [ "$release_code" != "204" ]; then
    echo "FAIL: 351 model latch release -> HTTP $release_code" >&2
    exit 1
  fi

  delivered_351=0
  for _ in $(seq 1 120); do
    if [ "$(count_351_replies "$MARKER_A")" -ge 1 ] && [ "$(count_351_replies "$MARKER_B")" -ge 1 ]; then delivered_351=1; break; fi
    sleep 0.5
  done
  if [ "$delivered_351" -ne 1 ]; then
    echo "FAIL: latched followup pair did not deliver both replies to mocked Cliq" >&2
    [ -f "$MESSAGE_OPS_LOG" ] && cat "$MESSAGE_OPS_LOG" >&2 || true
    tail -n 80 "$GW351_LOG" >&2
    exit 1
  fi
  sleep 2
  sends_a="$(count_351_replies "$MARKER_A")"
  sends_b="$(count_351_replies "$MARKER_B")"
  turns_a="$(count_351_turns "$MARKER_A")"
  turns_b="$(count_351_turns "$MARKER_B")"
  if [ "$sends_a" != "1" ] || [ "$sends_b" != "1" ] || [ "$turns_a" != "1" ] || [ "$turns_b" != "1" ]; then
    echo "FAIL: latched followup pair was not answered exactly once (replies a=$sends_a b=$sends_b, turns a=$turns_a b=$turns_b)" >&2
    cat "$MESSAGE_OPS_LOG" >&2
    exit 1
  fi
  echo "OK: both latched same-session replies delivered exactly once"

  delete_351="$(node - "$MESSAGE_OPS_LOG" <<'NODE'
const fs = require("fs");
const ops = fs.readFileSync(process.argv[2], "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const placeholders = new Set(ops.filter((op) => op.operation === "send" && op.to === "user-351"
  && op.text === "\u{1F4AD} \u2026").map((op) => op.messageId));
console.log(ops.filter((op) => op.operation === "delete" && op.chatId === "CT_351_dm"
  && op.status === 400 && placeholders.has(op.messageId)).length);
NODE
  )"
  if [ "$delete_351" != "0" ]; then
    echo "FAIL: deferred DM triggered an unexpected placeholder delete ($delete_351)" >&2
    cat "$MESSAGE_OPS_LOG" >&2
    exit 1
  fi
  closed_351="$(grep -Ec "$LOOP_ERRORS" "$GW351_LOG" || true)"
  sleep 3
  closed_again="$(grep -Ec "$LOOP_ERRORS" "$GW351_LOG" || true)"
  if [ "$closed_351" -ne 0 ] || [ "$closed_again" -ne 0 ]; then
    echo "FAIL: consumer-is-closed/mailbox loop after placeholder delete failure (before=$closed_351 after=$closed_again)" >&2
    grep -E "$LOOP_ERRORS" "$GW351_LOG" | head -n 20 >&2
    exit 1
  fi
  presentation_errors="$(grep -Ec "$PRESENTATION_ERRORS" "$GW351_LOG" || true)"
  if [ "$presentation_errors" -ne 0 ]; then
    echo "FAIL: queued presentation or placeholder cleanup errors after the latched pair ($presentation_errors)" >&2
    grep -E "$PRESENTATION_ERRORS" "$GW351_LOG" | head -n 20 >&2
    exit 1
  fi
  echo "OK: no consumer-is-closed/mailbox loop and no presentation cleanup errors (no redundant placeholder delete attempted)"

  ack_351_c="$(curl -s -w "\n%{http_code}" --max-time 30 -X POST "$WEBHOOK_URL" \
    -H "x-cliq-webhook-secret: smoke-webhook-secret" \
    -H "content-type: application/json" --data "$DM_351_C")"
  code="$(printf "%s" "$ack_351_c" | tail -n1)"
  assert_status "351 third DM durable ack" 200 "$code"
  third_351=0
  for _ in $(seq 1 120); do
    if [ "$(count_351_replies "$MARKER_C")" -ge 1 ]; then third_351=1; break; fi
    sleep 0.5
  done
  sleep 2
  sends_c="$(count_351_replies "$MARKER_C")"
  turns_c="$(count_351_turns "$MARKER_C")"
  if [ "$third_351" -ne 1 ] || [ "$sends_c" != "1" ] || [ "$turns_c" != "1" ]; then
    echo "FAIL: post-latch message was not answered exactly once (delivered=$third_351 sends=$sends_c turns=$turns_c)" >&2
    tail -n 60 "$GW351_LOG" >&2
    exit 1
  fi
  closed_after_c="$(grep -Ec "$LOOP_ERRORS" "$GW351_LOG" || true)"
  if [ "$closed_after_c" -ne 0 ]; then
    echo "FAIL: consumer-is-closed/mailbox loop reappeared for the post-latch message" >&2
    grep -E "$LOOP_ERRORS" "$GW351_LOG" | head -n 20 >&2
    exit 1
  fi
  presentation_errors_c="$(grep -Ec "$PRESENTATION_ERRORS" "$GW351_LOG" || true)"
  if [ "$presentation_errors_c" -ne 0 ]; then
    echo "FAIL: queued presentation or placeholder cleanup errors after the post-latch message ($presentation_errors_c)" >&2
    grep -E "$PRESENTATION_ERRORS" "$GW351_LOG" | head -n 20 >&2
    exit 1
  fi

  settled_351=0
  for _ in $(seq 1 60); do
    if node - "$OPENCLAW_STATE_DIR/state/openclaw.sqlite" <<'NODE'
const { DatabaseSync } = require("node:sqlite");
let db;
try {
  db = new DatabaseSync(process.argv[2], { readOnly: true });
  const rows = db.prepare(
    "SELECT event_id, status, failed_reason FROM channel_ingress_events WHERE channel_id = 'cliq' AND (event_id LIKE '%351-a' OR event_id LIKE '%351-b' OR event_id LIKE '%351-c')",
  ).all();
  const settled = ["351-a", "351-b", "351-c"].every((suffix) => {
    const row = rows.find((candidate) => candidate.event_id.endsWith(suffix));
    return row?.status === "completed" && row.failed_reason == null;
  });
  if (!settled) process.exit(1);
  const unsettled = db.prepare(
    "SELECT COUNT(*) AS n FROM channel_ingress_events WHERE channel_id = 'cliq' AND status IN ('pending', 'claimed')",
  ).get();
  if (Number(unsettled?.n ?? 0) !== 0) process.exit(1);
} catch {
  process.exit(1);
} finally {
  db?.close();
}
NODE
    then settled_351=1; break; fi
    sleep 0.5
  done
  if [ "$settled_351" -ne 1 ]; then
    echo "FAIL: durable queue did not settle every 351 event as completed with nothing left pending or claimed" >&2
    node -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      console.error(JSON.stringify(db.prepare("SELECT event_id, status, attempts, failed_reason FROM channel_ingress_events").all()));
      db.close();
    ' "$OPENCLAW_STATE_DIR/state/openclaw.sqlite" >&2 || true
    tail -n 60 "$GW351_LOG" >&2
    exit 1
  fi
  echo "OK: a later message on the same session was answered exactly once with no mailbox loop; every 351 event is completed in the durable queue with nothing pending or claimed"
fi

stop_running_gateway "$GW351_LOG"
node -e '
  const fs = require("fs");
  const p = process.env.OPENCLAW_CONFIG_PATH;
  const c = JSON.parse(fs.readFileSync(p, "utf8"));
  delete c.channels.cliq.refreshToken;
  delete c.channels.cliq.thinking;
  delete c.channels.cliq.streaming;
  delete c.channels.cliq.ackPolicy;
  delete c.messages;
  fs.writeFileSync(p, JSON.stringify(c, null, 2));
'
run_oc config validate
restart_gateway "$GW_LOG"

# Issue #262: an abrupt crash AFTER the durable ack and BEFORE turn
# adoption, restart it against the same state, and prove exactly one
# recovered turn and reply. Then replay the HTTP event and prove no second
# turn. Only runtimes that actually expose the durable queue can prove it;
# a trusted-gated runtime keeps the pre-queue fallback and is reported as
# skipped rather than as a pass.
if grep -q "durable ingress queue unavailable" "$GW_LOG"; then
  if [ "$SMOKE_REQUIRES_DURABLE" = "1" ]; then
    echo "FAIL: queue crash/restart proof ran on the pre-queue fallback path on $SMOKE_VERSION" >&2
    tail -n 40 "$GW_LOG" >&2
    exit 1
  fi
  echo "SKIP: queue crash/restart proof needs a runtime exposing openChannelIngressQueue"
else
  echo "==> [11b/12] Proving queue recovery across an abrupt crash before adoption"
  HOLD_FILE="$SMOKE_HOME/hold-dispatch"
  rm -f "$HOLD_FILE" "$HOLD_FILE.holding"
  stop_pid "$GATEWAY_PID" || { echo "FAIL: gateway did not shut down cleanly before the crash stage" >&2; tail -n 30 "$GW_LOG" >&2; exit 1; }
  GATEWAY_PID=""
  GW_LOG="$SMOKE_HOME/gateway-recovery.log"
  OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE="$HOLD_FILE" \
    "${OC[@]}" --profile "$PROFILE" --log-level info gateway run \
    --port "$PORT" --auth token --allow-unconfigured \
    < /dev/null > "$GW_LOG" 2>&1 &
  GATEWAY_PID=$!
  ready=0
  for _ in $(seq 1 60); do
    code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 -X GET "$WEBHOOK_URL" 2>/dev/null || true)"
    if [ "$code" = "405" ]; then ready=1; break; fi
    sleep 0.5
  done
  if [ "$ready" -ne 1 ]; then
    echo "FAIL: recovery gateway did not become ready" >&2
    cat "$GW_LOG" >&2
    exit 1
  fi

  RECOVERY_MARKER="stage4b-recovery-$$"
  RECOVERY_PAYLOAD='{"message":{"text":"'"$RECOVERY_MARKER"'","id":"dm-recovery"},"user":{"id":"user-alice","name":"Alice"},"chat":{"id":"CT_smoke_dm","type":"single"},"eventId":"evt:recovery-smoke"}'
  resp="$(curl -s -w "\n%{http_code}" --max-time 30 -X POST "$WEBHOOK_URL" \
    -H "x-cliq-webhook-secret: smoke-webhook-secret" \
    -H "content-type: application/json" --data "$RECOVERY_PAYLOAD")"
  code="$(printf "%s" "$resp" | tail -n1)"
  assert_status "recovery event acked before adoption" 200 "$code"

  # The ack must precede adoption: the latch file is written when the claim
  # is taken, and it must exist before the process is killed.
  held=0
  for _ in $(seq 1 40); do
    if [ -s "$HOLD_FILE.holding" ]; then held=1; break; fi
    sleep 0.25
  done
  if [ "$held" -ne 1 ]; then
    echo "FAIL: durable claim was not latched before adoption" >&2
    cat "$GW_LOG" >&2
    exit 1
  fi
  turns_before="$(grep -c "$RECOVERY_MARKER" "$MODEL_REQUESTS_LOG" 2>/dev/null || true)"
  if [ "$turns_before" != "0" ]; then
    echo "FAIL: turn ran before the crash latch released" >&2
    exit 1
  fi

  crash_pid "$GATEWAY_PID" || {
    echo "FAIL: gateway did not die abruptly under SIGKILL; the crash proof is invalid" >&2
    exit 1
  }
  GATEWAY_PID=""
  : > "$HOLD_FILE"
  GW_LOG="$SMOKE_HOME/gateway-recovered.log"
  "${OC[@]}" --profile "$PROFILE" --log-level info gateway run \
    --port "$PORT" --auth token --allow-unconfigured \
    < /dev/null > "$GW_LOG" 2>&1 &
  GATEWAY_PID=$!

  recovered=0
  for _ in $(seq 1 240); do
    if grep -q "$RECOVERY_MARKER" "$SENDS_LOG" 2>/dev/null; then recovered=1; break; fi
    if ! kill -0 "$GATEWAY_PID" 2>/dev/null; then
      echo "FAIL: recovered gateway exited before replaying the claimed event" >&2
      tail -n 80 "$GW_LOG" >&2
      exit 1
    fi
    sleep 0.5
  done
  recovery_turns="$(grep -c "$RECOVERY_MARKER" "$MODEL_REQUESTS_LOG" 2>/dev/null || true)"
  recovery_sends="$(grep -c "$RECOVERY_MARKER" "$SENDS_LOG" 2>/dev/null || true)"
  if [ "$recovered" -ne 1 ] || [ "$recovery_turns" != "1" ] || [ "$recovery_sends" != "1" ]; then
    echo "FAIL: restart did not recover exactly one turn (turns=$recovery_turns sends=$recovery_sends)" >&2
    tail -n 80 "$GW_LOG" >&2
    exit 1
  fi
  echo "OK: restart after an abrupt crash between ack and adoption recovered exactly one turn and reply"

  # Inspect Core's durable state (never the payload) to prove adoption wrote
  # a completed tombstone before replay. The database path is inside this
  # throwaway profile; the query selects only status/identity metadata.
  node - "$OPENCLAW_STATE_DIR/state/openclaw.sqlite" <<'NODE'
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  const row = db.prepare("SELECT status, failed_reason FROM channel_ingress_events WHERE queue_name = ? AND event_id = ?")
    .get(JSON.stringify(["cliq", "default"]), "dm-recovery");
  if (row?.status !== "completed" || row.failed_reason != null) {
    console.error(`FAIL: recovered queue record is not a completed tombstone (status=${row?.status ?? "missing"}, reason=${row?.failed_reason ?? "none"})`);
    process.exit(1);
  } else {
    console.log("OK: Core ingress queue record is completed/tombstoned");
  }
} finally {
  db.close();
}
NODE

  resp="$(curl -s -w "\n%{http_code}" --max-time 30 -X POST "$WEBHOOK_URL" \
    -H "x-cliq-webhook-secret: smoke-webhook-secret" \
    -H "content-type: application/json" --data "$RECOVERY_PAYLOAD")"
  code="$(printf "%s" "$resp" | tail -n1)"
  assert_status "replay after completion" 200 "$code"
  sleep 2
  recovery_turns="$(grep -c "$RECOVERY_MARKER" "$MODEL_REQUESTS_LOG" 2>/dev/null || true)"
  recovery_sends="$(grep -c "$RECOVERY_MARKER" "$SENDS_LOG" 2>/dev/null || true)"
  if [ "$recovery_turns" != "1" ] || [ "$recovery_sends" != "1" ]; then
    echo "FAIL: HTTP replay after completion produced another turn (turns=$recovery_turns sends=$recovery_sends)" >&2
    exit 1
  fi
  echo "OK: HTTP replay after completion produced no second turn or reply"
fi

echo "==> [12/12] Tearing down mock + gateway"
stop_pid "$GATEWAY_PID" || { echo "FAIL: gateway did not shut down cleanly" >&2; tail -n 30 "$GW_LOG" >&2; exit 1; }
GATEWAY_PID=""
stop_pid "$MOCK_PID" || { echo "FAIL: mock did not shut down cleanly" >&2; tail -n 30 "$MOCK_LOG" >&2; exit 1; }

echo ""
echo "SMOKE PASSED: plugin loads, registers the cliq channel, a real gateway"
echo "              authenticates and validates real HTTP ingress, deduplicates"
echo "              redelivery, normalizes DM/group turns, and leaks no secrets."
