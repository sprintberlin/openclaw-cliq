import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(new URL(".", import.meta.url).pathname, "..");
const smoke = readFileSync(join(ROOT, "scripts/smoke-gateway.sh"), "utf8");

function section(start: string, end: string): string {
  const from = smoke.indexOf(start);
  const to = smoke.indexOf(end, from + 1);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  return smoke.slice(from, to);
}

function helperSource(): string {
  const from = smoke.indexOf("pid_alive() {");
  const to = smoke.indexOf("\ncleanup() {");
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  return smoke.slice(from, to);
}

function runHelpers(script: string, timeout = 40_000) {
  return spawnSync("bash", ["-c", `${helperSource()}\n${script}`], {
    encoding: "utf8",
    timeout,
  });
}

describe("gateway smoke isolates provider auto-enable env (issue #182)", () => {
  it("unsets OpenRouter / Perplexity keys inherited from the developer shell", () => {
    expect(smoke).toMatch(/unset OPENROUTER_API_KEY PERPLEXITY_API_KEY/);
  });
});

describe("gateway smoke crash-before-adoption stage (issue #262)", () => {
  const stage = section("# Issue #262: an abrupt crash", "echo \"==> [12/12]");

  it("models the crash with an abrupt SIGKILL, never a graceful SIGTERM", () => {
    expect(stage).toMatch(/crash_pid "\$GATEWAY_PID"/);
    expect(stage).not.toMatch(/kill "\$GATEWAY_PID"/);
    expect(stage).not.toMatch(/kill -(TERM|INT|HUP)\b/);
    expect(stage).not.toMatch(/wait "\$GATEWAY_PID"/);
  });

  it("proves the latch before the crash and releases it only after", () => {
    const latch = stage.indexOf('HOLD_FILE.holding');
    const crash = stage.indexOf('crash_pid "$GATEWAY_PID"');
    const release = stage.indexOf(': > "$HOLD_FILE"');
    expect(latch).toBeGreaterThanOrEqual(0);
    expect(crash).toBeGreaterThan(latch);
    expect(release).toBeGreaterThan(crash);
    expect(stage).toMatch(/turns_before" != "0"/);
  });

  it("still requires exactly one recovered turn and reply, a completed tombstone, and no replay turn", () => {
    expect(stage).toMatch(/recovery_turns" != "1"/);
    expect(stage).toMatch(/recovery_sends" != "1"/);
    expect(stage).toMatch(/row\?\.status !== "completed" \|\| row\.failed_reason != null/);
    expect(stage).toMatch(/HTTP replay after completion produced another turn/);
  });

  it("bounds the recovery wait and fails fast if the recovered gateway dies", () => {
    expect(stage).toMatch(/seq 1 240/);
    expect(stage).toMatch(/recovered gateway exited before replaying/);
  });

  it("fails instead of skipping when the pinned runtime must expose the durable queue", () => {
    expect(stage).toMatch(/SMOKE_REQUIRES_DURABLE" = "1"/);
    expect(stage).toMatch(/pre-queue fallback path/);
  });
});

describe("gateway smoke #351 progress-mode stage", () => {
  const stage = section("echo \"==> [11c/12]", "# Issue #262: an abrupt crash");

  it("keeps progress mode with the followup queue and durable ack", () => {
    expect(stage).toMatch(/streaming = \{ mode: "progress" \}/);
    expect(stage).toMatch(/ackPolicy = "after_receive_record"/);
    expect(stage).toMatch(/mode: "followup"/);
  });

  it("requires exactly one reply and one model turn for A, B and the later C", () => {
    expect(stage).toMatch(/sends_a" != "1" \] \|\| \[ "\$sends_b" != "1"/);
    expect(stage).toMatch(/turns_a" != "1" \] \|\| \[ "\$turns_b" != "1"/);
    expect(stage).toMatch(/sends_c" != "1" \] \|\| \[ "\$turns_c" != "1"/);
  });

  it("asserts no second placeholder and no redundant placeholder delete on the deferred 351 DM (#385)", () => {
    expect(stage).toMatch(/placeholders\.length !== 1/);
    expect(stage).toMatch(/op\.operation === "delete" && op\.chatId === "CT_351_dm"/);
    expect(stage).toMatch(/placeholders\.has\(op\.messageId\)/);
    expect(stage).toMatch(/delete_351" != "0"/);
  });

  it("asserts both the closed-consumer loop and presentation cleanup errors, after the pair and after C", () => {
    expect(stage).toMatch(/\$LOOP_ERRORS/);
    expect(stage).toMatch(/\$PRESENTATION_ERRORS/);
    expect(stage.match(/grep -Ec "\$PRESENTATION_ERRORS"/g)?.length).toBe(2);
    expect(stage.match(/grep -Ec "\$LOOP_ERRORS"/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it("checks durable state for A, B and C and that nothing is left pending or claimed", () => {
    expect(stage).toMatch(/351-a.*351-b.*351-c/s);
    expect(stage).toMatch(/status IN \('pending', 'claimed'\)/);
    expect(stage).toMatch(/row\?\.status === "completed" && row\.failed_reason == null/);
  });

  it("matches the Core and plugin error strings that indicate a broken queued presentation", () => {
    const pattern = /^PRESENTATION_ERRORS='(.*)'$/m.exec(smoke)?.[1];
    expect(pattern).toBeDefined();
    const re = new RegExp(pattern!);
    expect(re.test("followup queue: queued presentation cleanup failed: boom")).toBe(true);
    expect(re.test("[cliq] delivery failed: kind=queued-followup-reply (x)")).toBe(true);
    expect(re.test("[cliq] delivery failed: kind=thinking-placeholder-cleanup (x)")).toBe(true);
    expect(re.test("[cliq] delete non-2xx: status=400 chatId=CT_351_dm kind=delete_unsupported")).toBe(false);
    expect(re.test("[cliq] delivery failed: kind=final (x)")).toBe(false);
  });
});

describe("gateway smoke process helpers are bounded", () => {
  it("stop_pid force-kills a SIGTERM-ignoring process within its grace and reports failure", () => {
    const started = Date.now();
    const run = runHelpers(`
      bash -c 'trap "" TERM; while :; do sleep 0.2; done' & pid=$!
      sleep 0.3
      stop_pid "$pid" 1 2>/dev/null; rc=$?
      if pid_alive "$pid"; then echo alive; else echo dead; fi
      echo "rc=$rc"
    `);
    expect(run.stdout).toContain("dead");
    expect(run.stdout).toContain("rc=1");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("stop_pid succeeds for a process that honors SIGTERM", () => {
    const run = runHelpers(`
      sleep 30 & pid=$!
      stop_pid "$pid" 5; echo "rc=$?"
    `);
    expect(run.stdout).toContain("rc=0");
  });

  it("crash_pid kills the whole process tree with SIGKILL", () => {
    const run = runHelpers(`
      bash -c 'sleep 60 & wait' 2>/dev/null & pid=$!
      sleep 0.4
      kids="$(descendant_pids "$pid" | tr '\\n' ' ')"
      crash_pid "$pid" 2>/dev/null; echo "rc=$?"
      alive=no
      for k in $kids; do if pid_alive "$k"; then alive=yes; fi; done
      echo "children_alive=$alive"
    `);
    expect(run.stdout).toContain("rc=0");
    expect(run.stdout).toContain("children_alive=no");
  });

  it("pid_alive treats an exiting/reaped process with empty ps stat as dead (no false SIGKILL)", () => {
    const run = runHelpers(`
      ps() { return 0; }
      kill() { return 0; }
      if pid_alive 999999; then echo alive; else echo dead; fi
    `);
    expect(run.stdout.trim()).toBe("dead");
  });

  it("crash_pid refuses a process that already exited, so a dead gateway is not counted as a crash", () => {
    const run = runHelpers(`
      sleep 0.1 & pid=$!
      sleep 0.5
      crash_pid "$pid"; echo "rc=$?"
    `);
    expect(run.stdout).toContain("rc=1");
  });
});

describe("gateway smoke JSON CLI capture and runtime-inspect auth (issue #368)", () => {
  it("keeps stdout and stderr separated for every plugins inspect --json invocation", () => {
    expect(smoke).not.toMatch(/plugins inspect[^\n]*--json[^\n]*2>&1/);
    const step3 = section('echo "==> [3/12]', 'echo "==> [4/12]');
    const step6b = section('echo "==> [6b/12]', 'ROUTE_JSON=');
    expect(step3).toMatch(/capture_cli_json .*run_oc plugins inspect cliq --json --runtime/s);
    expect(step6b).toMatch(/capture_cli_json .*run_oc plugins inspect cliq --json --runtime/s);
    expect(step6b).toMatch(/GatewayCredentialsRequiredError\|Gateway status unavailable/);
    expect(step6b).toMatch(/gatewayRuntime/);
  });

  it("configures a synthetic gateway.auth token consistently across config, gateway run, and secret-leak checks", () => {
    expect(smoke).toMatch(/SMOKE_GATEWAY_TOKEN=/);
    expect(smoke).toMatch(/mode:\s*"token"/);
    expect(smoke).not.toMatch(/gateway run[^\n]*--auth none/);
    expect(smoke).toMatch(/for secret in[^\n]*"\$SMOKE_GATEWAY_TOKEN"/);
  });

  it("keeps stderr warnings out of JSON stdout and still parses valid JSON cleanly", () => {
    const run = runHelpers(`
      set -euo pipefail
      tmp="$(mktemp -d)"
      trap 'rm -rf "$tmp"' EXIT
      fake_inspect() {
        printf 'Warning: Gateway status unavailable: GatewayCredentialsRequiredError: gateway plugins.list requires credentials before opening a websocket\\n' >&2
        printf '{"plugin":{"id":"cliq","status":"loaded","httpRoutes":0},"gatewayRuntime":null}\\n'
      }
      capture_cli_json "fake inspect" "$tmp/out.json" "$tmp/err.txt" fake_inspect
      node -e '
        const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        if (d.plugin.id !== "cliq" || d.plugin.status !== "loaded") process.exit(1);
        console.log("PARSED_OK:" + d.plugin.id + ":" + d.plugin.status);
      ' "$tmp/out.json"
      grep -Fq "GatewayCredentialsRequiredError" "$tmp/err.txt" && echo "STDERR_CAPTURED"
      ! grep -Fq "GatewayCredentialsRequiredError" "$tmp/out.json" && echo "STDOUT_CLEAN"
    `);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("PARSED_OK:cliq:loaded");
    expect(run.stdout).toContain("STDERR_CAPTURED");
    expect(run.stdout).toContain("STDOUT_CLEAN");
    expect(run.stderr).toContain("emitted stderr (kept separate from JSON stdout)");
    expect(run.stderr).toContain("GatewayCredentialsRequiredError");
  });

  it("fails on non-zero exit status even when stdout contains valid JSON", () => {
    const run = runHelpers(`
      tmp="$(mktemp -d)"
      trap 'rm -rf "$tmp"' EXIT
      failing_inspect() {
        printf 'auth failed\\n' >&2
        printf '{"plugin":{"id":"cliq","status":"loaded"}}\\n'
        return 7
      }
      capture_cli_json "failing inspect" "$tmp/out.json" "$tmp/err.txt" failing_inspect
      echo "rc=$?"
    `);
    expect(run.stdout).toContain("rc=7");
    expect(run.stderr).toContain("FAIL: failing inspect exited non-zero (exit 7)");
    expect(run.stderr).toContain("auth failed");
  });

  it("fails when stdout is not a valid JSON object", () => {
    const run = runHelpers(`
      tmp="$(mktemp -d)"
      trap 'rm -rf "$tmp"' EXIT
      corrupt_inspect() {
        printf 'Warning: leaked onto stdout\\n{"plugin":{"id":"cliq"}}\\n'
      }
      capture_cli_json "corrupt inspect" "$tmp/out.json" "$tmp/err.txt" corrupt_inspect
      echo "rc=$?"
    `);
    expect(run.stdout).toContain("rc=1");
    expect(run.stderr).toMatch(/SyntaxError|Unexpected token/);
  });

  it("ignores OpenClaw 2026.12+ internal runtime context and system prompt updates in stage4b-mock", () => {
    const mock = readFileSync(join(ROOT, "scripts/stage4b-mock.mjs"), "utf8");
    expect(mock).toContain('text.startsWith("OpenClaw runtime context")');
    expect(mock).toContain('text.startsWith("OpenClaw runtime event.")');
    expect(mock).toContain('text.startsWith("System prompt update.")');
  });
});

describe("gateway smoke Stage 4 dispatch evidence (issue #371)", () => {
  const stage4 = section('echo "==> [6/12]', 'echo "==> [9/12]');
  const stage4bPlus = section('echo "==> [9/12]', 'echo "==> [12/12]');

  it("asserts Core dispatch markers without falling back to plugin delivery failure lines", () => {
    const pattern = /^DISPATCH_EVIDENCE='(.*)'$/m.exec(smoke)?.[1];
    expect(pattern).toBeDefined();
    expect(pattern).toContain("lane=session:agent:main:cliq:");
    expect(pattern).toContain("message dispatch completed: channel=cliq");
    expect(pattern).not.toContain("delivery failed");
  });

  it("runs only the Stage 4 gateways at --log-level debug and keeps Stage 4b+ at info", () => {
    const stage4DebugLaunches = stage4.match(/--log-level debug gateway run/g) ?? [];
    expect(stage4DebugLaunches).toHaveLength(2);
    expect(stage4).not.toMatch(/--log-level info gateway run/);
    expect(stage4bPlus).not.toMatch(/--log-level debug gateway run/);
    expect(stage4bPlus).toMatch(/--log-level info gateway run/);
  });

  it("keeps the missing-webhookSecret negative dispatch assertion active under debug logging", () => {
    const unauthSection = section('echo "==> [6/12]', "# Add the secret and restart");
    expect(unauthSection).toMatch(/--log-level debug gateway run/);
    expect(unauthSection).toMatch(/if grep -Eq "\$DISPATCH_EVIDENCE" "\$GW_LOG"/);
    expect(unauthSection).toMatch(/missing webhookSecret request reached an agent lane/);
  });
});

async function reserveLoopbackPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to reserve loopback port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("stage4b-mock #351 followup echo under 2026.12.x prompt updates (issue #372)", () => {
  it("skips trailing System prompt update user blocks so deferred 351-b turns record and echo their marker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cliq-mock-372-"));
    const port = await reserveLoopbackPort();
    const sendsLog = join(dir, "sends.jsonl");
    const modelLog = join(dir, "model-requests.jsonl");
    const opsLog = join(dir, "message-ops.jsonl");
    const child = spawn(
      process.execPath,
      [join(ROOT, "scripts/stage4b-mock.mjs"), String(port), sendsLog, modelLog, opsLog],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5_000;
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          err ? reject(err) : resolve();
        };
        child.once("error", (err) => finish(err));
        child.once("exit", (code) =>
          finish(new Error(`stage4b-mock exited early with code ${code}`)),
        );
        const poll = async () => {
          while (!settled && Date.now() < deadline) {
            try {
              const res = await fetch(`http://127.0.0.1:${port}/`);
              if (res.status === 404) {
                finish();
                return;
              }
            } catch {
              // Mock not bound yet.
            }
            await new Promise((r) => setTimeout(r, 25));
          }
          finish(new Error("stage4b-mock did not become ready within 5s"));
        };
        void poll();
      });

      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "stub/echo",
          messages: [
            { role: "user", content: "[Mon 2026-12-14 20:41 GMT+1] stage4b-351-a-999" },
            { role: "user", content: "OpenClaw runtime context:\n{\"chat_id\":\"cliq:user:user-351\"}" },
            { role: "assistant", content: "stub-reply: [Mon 2026-12-14 20:41 GMT+1] stage4b-351-a-999" },
            { role: "user", content: "[Mon 2026-12-14 20:41 GMT+1] stage4b-351-b-999" },
            { role: "user", content: "OpenClaw runtime context:\n{\"chat_id\":\"cliq:user:user-351\"}" },
            {
              role: "user",
              content:
                "System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.\n\n## Tooling",
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const reply = body.choices?.[0]?.message?.content ?? "";
      expect(reply).toContain("stub-reply:");
      expect(reply).toContain("stage4b-351-b-999");
      expect(reply).not.toContain("System prompt update.");

      const ops = readFileSync(opsLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { operation?: string; marker?: string });
      expect(ops).toContainEqual({ operation: "model-request", marker: "stage4b-351-b-999" });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 2_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gateway smoke stops gateway before config rewrites and skips cron (issue #372)", () => {
  it("disables cron/heartbeat-main background tasks in the smoke profile", () => {
    expect(smoke).toMatch(/^export OPENCLAW_SKIP_CRON=1$/m);
  });

  it("stops the running gateway before rewriting openclaw.json in 11c and before 11b", () => {
    const stage11c = section('echo "==> [11c/12]', 'SMOKE_REQUIRES_DURABLE=');
    const stopIdx = stage11c.indexOf('stop_running_gateway "$GW_LOG"');
    const writeIdx = stage11c.indexOf("fs.writeFileSync(p");
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(writeIdx).toBeGreaterThan(stopIdx);

    const post11c = section("echo \"OK: a later message on the same session", "echo \"==> [11b/12]");
    const postStopIdx = post11c.indexOf('stop_running_gateway "$GW351_LOG"');
    const postWriteIdx = post11c.indexOf("fs.writeFileSync(p");
    expect(postStopIdx).toBeGreaterThanOrEqual(0);
    expect(postWriteIdx).toBeGreaterThan(postStopIdx);
  });
});
