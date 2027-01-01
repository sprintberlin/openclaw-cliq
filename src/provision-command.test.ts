import { describe, expect, it, vi } from "vitest";
import { runCliqProvisionCommand, type CliqProvisionCommandDeps } from "./provision-command.js";
import type { CliqProvisioningRunResult } from "./setup-provisioning.js";

function runDeps() {
  const lines: string[] = [];
  const errors: string[] = [];
  const provision = vi.fn<CliqProvisionCommandDeps["provision"]>(async (): Promise<CliqProvisioningRunResult> => ({
    createdBot: false,
    plan: { status: "changes_required", configuredUniqueName: "aura", items: [], evidence: ["would create bot"] },
  }));
  const mutateConfigFile = vi.fn(async () => {});
  const deps: CliqProvisionCommandDeps = {
    provision,
    resolveClient: vi.fn(() => ({})) as never,
    mutateConfigFile,
    writeLine: (line) => lines.push(line),
    writeError: (line) => errors.push(line),
  };
  return { deps, lines, errors, provision, mutateConfigFile };
}

const ENV_NAMES = ["CLIQ_CLIENT_ID", "CLIQ_CLIENT_SECRET", "CLIQ_WEBHOOK_SECRET", "CLIQ_REFRESH_TOKEN"] as const;

function withEnv(values: Partial<Record<(typeof ENV_NAMES)[number], string>>, fn: () => Promise<void>) {
  const original = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  for (const name of ENV_NAMES) {
    delete process.env[name];
  }
  Object.assign(process.env, values);
  return fn().finally(() => {
    for (const name of ENV_NAMES) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  });
}

describe("cliq provision command (issue #246)", () => {
  it("uses env-backed secrets and produces a no-write dry-run by default", async () => {
    await withEnv({ CLIQ_CLIENT_ID: "cid", CLIQ_CLIENT_SECRET: "client-secret", CLIQ_WEBHOOK_SECRET: "webhook-secret" }, async () => {
      const { deps, lines, errors, provision, mutateConfigFile } = runDeps();
      const code = await runCliqProvisionCommand(
        { cfg: { channels: { cliq: {} } } as never, botId: "aura", provisionHandlers: true, publicWebhookUrl: "https://x.example.com/cliq/webhook" },
        deps,
      );
      expect(code).toBe(1);
      expect(provision).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true, confirmed: false }));
      expect(mutateConfigFile).not.toHaveBeenCalled();
      expect(lines.join("\n")).not.toContain("client-secret");
      expect(lines.join("\n")).not.toContain("webhook-secret");
      expect(errors.join("\n")).toMatch(/Dry run only/);
    });
  });

  it("aggregates all missing required inputs at once", async () => {
    await withEnv({}, async () => {
      const { deps, errors } = runDeps();
      const code = await runCliqProvisionCommand(
        { cfg: { channels: { cliq: {} } } as never, provisionHandlers: true },
        deps,
      );
      expect(code).toBe(2);
      expect(errors.join("\n")).toContain("clientId");
      expect(errors.join("\n")).toContain("clientSecret");
      expect(errors.join("\n")).toContain("botId");
      expect(errors.join("\n")).toContain("webhookSecret");
      expect(errors.join("\n")).toContain("publicWebhookUrl");
    });
  });

  it("only persists config after explicit --yes and finishes with supplied preflight", async () => {
    await withEnv({ CLIQ_CLIENT_ID: "cid", CLIQ_CLIENT_SECRET: "client-secret", CLIQ_WEBHOOK_SECRET: "webhook-secret" }, async () => {
      const { deps, lines, mutateConfigFile } = runDeps();
      const preflight = vi.fn(async () => ({ ok: true, detail: "all green" }));
      const code = await runCliqProvisionCommand(
        {
          cfg: { channels: { cliq: {} } } as never,
          botId: "aura",
          publicWebhookUrl: "https://x.example.com/cliq/webhook",
          yes: true,
          preflight,
        },
        deps,
      );
      expect(code).toBe(0);
      expect(mutateConfigFile).toHaveBeenCalledOnce();
      expect(preflight).toHaveBeenCalledWith({ url: "https://x.example.com/cliq/webhook", secret: "webhook-secret" });
      expect(lines.join("\n")).toContain("Cliq config written atomically.");
      expect(lines.join("\n")).toContain("Webhook preflight: all green");
    });
  });

  it("persists secrets as env-backed SecretRefs, never as literals in openclaw.json", async () => {
    await withEnv(
      {
        CLIQ_CLIENT_ID: "cid",
        CLIQ_CLIENT_SECRET: "client-secret-literal",
        CLIQ_WEBHOOK_SECRET: "webhook-secret-literal",
        CLIQ_REFRESH_TOKEN: "refresh-token-literal",
      },
      async () => {
        const { deps, lines } = runDeps();
        let written: Record<string, unknown> = {};
        deps.mutateConfigFile = async ({ mutate }) => {
          const draft = { channels: { cliq: {} } } as never;
          mutate(draft);
          written = draft as unknown as Record<string, unknown>;
        };
        const code = await runCliqProvisionCommand(
          {
            cfg: { channels: { cliq: {} } } as never,
            botId: "aura",
            publicWebhookUrl: "https://x.example.com/cliq/webhook",
            yes: true,
          },
          deps,
        );
        expect(code).toBe(0);

        const serialized = JSON.stringify(written);
        expect(serialized).not.toContain("client-secret-literal");
        expect(serialized).not.toContain("webhook-secret-literal");
        expect(serialized).not.toContain("refresh-token-literal");

        const cliq = (written.channels as Record<string, Record<string, unknown>>).cliq;
        for (const [field, envId] of [
          ["clientSecret", "CLIQ_CLIENT_SECRET"],
          ["webhookSecret", "CLIQ_WEBHOOK_SECRET"],
          ["refreshToken", "CLIQ_REFRESH_TOKEN"],
        ] as const) {
          expect(cliq[field]).toEqual({ source: "env", provider: "default", id: envId });
        }
        // Non-secret fields still persist as plain values.
        expect(cliq.botId).toBe("aura");
        expect(cliq.clientId).toBe("cid");
        expect(lines.join("\n")).toContain("CLIQ_CLIENT_SECRET");
      },
    );
  });

  it("preserves an operator-authored SecretRef instead of overwriting it", async () => {
    const ref = { source: "env", provider: "vaultish", id: "CUSTOM_CLIQ_SECRET" };
    await withEnv({ CLIQ_CLIENT_ID: "cid", CLIQ_WEBHOOK_SECRET: "webhook-secret-literal" }, async () => {
      const { deps } = runDeps();
      let written: Record<string, unknown> = {};
      deps.mutateConfigFile = async ({ mutate }) => {
        const draft = { channels: { cliq: {} } } as never;
        mutate(draft);
        written = draft as unknown as Record<string, unknown>;
      };
      const code = await runCliqProvisionCommand(
        {
          cfg: { channels: { cliq: { clientSecret: ref } } } as never,
          botId: "aura",
          clientSecret: "flag-provided-secret",
          publicWebhookUrl: "https://x.example.com/cliq/webhook",
          yes: true,
        },
        deps,
      );
      expect(code).toBe(0);
      expect(JSON.stringify(written)).not.toContain("flag-provided-secret");
    });
  });

  it("resolves existing SecretRefs for a dry run without CLIQ_* env or flags (issue #429)", async () => {
    await withEnv({}, async () => {
      const { deps, lines, errors, provision, mutateConfigFile } = runDeps();
      const clientRef = { source: "env", provider: "default", id: "PPS_CLIQ_CLIENT_SECRET" };
      const webhookRef = { source: "env", provider: "default", id: "PPS_CLIQ_WEBHOOK_SECRET" };
      process.env.PPS_CLIQ_CLIENT_SECRET = "client-secret-from-ref";
      process.env.PPS_CLIQ_WEBHOOK_SECRET = "webhook-secret-from-ref";
      try {
        const code = await runCliqProvisionCommand(
          {
            cfg: { channels: { cliq: { clientId: "cid", clientSecret: clientRef, webhookSecret: webhookRef } } } as never,
            botId: "aura",
            provisionHandlers: true,
            publicWebhookUrl: "https://x.example.com/cliq/webhook",
          },
          deps,
        );
        expect(code).toBe(1);
        expect(errors.join("\n")).not.toMatch(/Missing required inputs/);
        expect(provision).toHaveBeenCalledWith(
          expect.objectContaining({
            dryRun: true,
            account: expect.objectContaining({
              clientSecret: "client-secret-from-ref",
              webhookSecret: "webhook-secret-from-ref",
            }),
          }),
        );
        expect(mutateConfigFile).not.toHaveBeenCalled();
        expect(lines.join("\n")).not.toContain("client-secret-from-ref");
        expect(lines.join("\n")).not.toContain("webhook-secret-from-ref");
      } finally {
        delete process.env.PPS_CLIQ_CLIENT_SECRET;
        delete process.env.PPS_CLIQ_WEBHOOK_SECRET;
      }
    });
  });

  it("--yes keeps an operator-authored SecretRef and does not claim new env names (issue #429)", async () => {
    await withEnv({}, async () => {
      const { deps, lines } = runDeps();
      let written: Record<string, unknown> = {};
      deps.mutateConfigFile = async ({ mutate }) => {
        const draft = { channels: { cliq: {} } } as never;
        mutate(draft);
        written = draft as unknown as Record<string, unknown>;
      };
      const ref = { source: "env", provider: "default", id: "CUSTOM_CLIQ_CLIENT_SECRET" };
      process.env.CUSTOM_CLIQ_CLIENT_SECRET = "client-secret-from-ref";
      process.env.PPS_CLIQ_WEBHOOK_SECRET = "webhook-secret-from-ref";
      try {
        const code = await runCliqProvisionCommand(
          {
            cfg: {
              channels: {
                cliq: {
                  clientId: "cid",
                  clientSecret: ref,
                  webhookSecret: { source: "env", provider: "default", id: "PPS_CLIQ_WEBHOOK_SECRET" },
                },
              },
            } as never,
            botId: "aura",
            publicWebhookUrl: "https://x.example.com/cliq/webhook",
            yes: true,
          },
          deps,
        );
        expect(code).toBe(0);
        const cliq = (written.channels as Record<string, Record<string, unknown>>).cliq;
        expect(cliq.clientSecret).toEqual(ref);
        expect(cliq.webhookSecret).toEqual({ source: "env", provider: "default", id: "PPS_CLIQ_WEBHOOK_SECRET" });
        expect(JSON.stringify(written)).not.toMatch(/client-secret-from-ref|webhook-secret-from-ref/);
        expect(lines.join("\n")).not.toMatch(/Provide these to the gateway service/);
      } finally {
        delete process.env.CUSTOM_CLIQ_CLIENT_SECRET;
        delete process.env.PPS_CLIQ_WEBHOOK_SECRET;
      }
    });
  });

  it("a configured SecretRef outranks a stale CLIQ_* env, and --yes keeps the ref (issue #429)", async () => {
    await withEnv({ CLIQ_CLIENT_SECRET: "stale-generic-secret", CLIQ_WEBHOOK_SECRET: "stale-generic-webhook" }, async () => {
      const { deps, provision } = runDeps();
      let written: Record<string, unknown> = {};
      deps.mutateConfigFile = async ({ mutate }) => {
        const draft = { channels: { cliq: {} } } as never;
        mutate(draft);
        written = draft as unknown as Record<string, unknown>;
      };
      const clientRef = { source: "env", provider: "default", id: "PPS_CLIQ_CLIENT_SECRET" };
      const webhookRef = { source: "env", provider: "default", id: "PPS_CLIQ_WEBHOOK_SECRET" };
      process.env.PPS_CLIQ_CLIENT_SECRET = "client-secret-from-ref";
      process.env.PPS_CLIQ_WEBHOOK_SECRET = "webhook-secret-from-ref";
      try {
        const code = await runCliqProvisionCommand(
          {
            cfg: { channels: { cliq: { clientId: "cid", clientSecret: clientRef, webhookSecret: webhookRef } } } as never,
            botId: "aura",
            provisionHandlers: true,
            publicWebhookUrl: "https://x.example.com/cliq/webhook",
            yes: true,
          },
          deps,
        );
        expect(code).toBe(0);
        expect(provision).toHaveBeenCalledWith(
          expect.objectContaining({
            account: expect.objectContaining({
              clientSecret: "client-secret-from-ref",
              webhookSecret: "webhook-secret-from-ref",
            }),
          }),
        );
        const cliq = (written.channels as Record<string, Record<string, unknown>>).cliq;
        expect(cliq.clientSecret).toEqual(clientRef);
        expect(cliq.webhookSecret).toEqual(webhookRef);
        expect(JSON.stringify(written)).not.toMatch(/stale-generic|from-ref/);
      } finally {
        delete process.env.PPS_CLIQ_CLIENT_SECRET;
        delete process.env.PPS_CLIQ_WEBHOOK_SECRET;
      }
    });
  });

  it("falls back to CLIQ_* env when a configured SecretRef does not resolve, and --yes repairs it (issue #429)", async () => {
    await withEnv({ CLIQ_CLIENT_SECRET: "fallback-client-secret", CLIQ_WEBHOOK_SECRET: "fallback-webhook-secret" }, async () => {
      const { deps, errors } = runDeps();
      let written: Record<string, unknown> = {};
      deps.mutateConfigFile = async ({ mutate }) => {
        const draft = { channels: { cliq: {} } } as never;
        mutate(draft);
        written = draft as unknown as Record<string, unknown>;
      };
      delete process.env.MISSING_CLIQ_CLIENT_SECRET;
      const code = await runCliqProvisionCommand(
        {
          cfg: {
            channels: {
              cliq: {
                clientId: "cid",
                clientSecret: { source: "env", provider: "default", id: "MISSING_CLIQ_CLIENT_SECRET" },
                webhookSecret: { source: "env", provider: "default", id: "MISSING_CLIQ_WEBHOOK_SECRET" },
              },
            },
          } as never,
          botId: "aura",
          publicWebhookUrl: "https://x.example.com/cliq/webhook",
          yes: true,
        },
        deps,
      );
      expect(code).toBe(0);
      expect(errors.join("\n")).not.toMatch(/Missing required inputs/);
      const cliq = (written.channels as Record<string, Record<string, unknown>>).cliq;
      expect(cliq.clientSecret).toEqual({ source: "env", provider: "default", id: "CLIQ_CLIENT_SECRET" });
      expect(cliq.webhookSecret).toEqual({ source: "env", provider: "default", id: "CLIQ_WEBHOOK_SECRET" });
      expect(JSON.stringify(written)).not.toMatch(/fallback-/);
    });
  });

  it("reports missing inputs when a SecretRef does not resolve and no CLIQ_* env is set", async () => {
    await withEnv({}, async () => {
      const { deps, errors } = runDeps();
      delete process.env.MISSING_CLIQ_CLIENT_SECRET;
      delete process.env.MISSING_CLIQ_WEBHOOK_SECRET;
      const code = await runCliqProvisionCommand(
        {
          cfg: {
            channels: {
              cliq: {
                clientId: "cid",
                clientSecret: { source: "env", provider: "default", id: "MISSING_CLIQ_CLIENT_SECRET" },
                webhookSecret: { source: "env", provider: "default", id: "MISSING_CLIQ_WEBHOOK_SECRET" },
              },
            },
          } as never,
          botId: "aura",
          publicWebhookUrl: "https://x.example.com/cliq/webhook",
        },
        deps,
      );
      expect(code).toBe(2);
      expect(errors.join("\n")).toMatch(/Missing required inputs: .*clientSecret.*webhookSecret/);
    });
  });

  it("--yes still converts a freshly supplied CLIQ_* env secret into the canonical SecretRef", async () => {
    await withEnv({ CLIQ_WEBHOOK_SECRET: "fresh-webhook-secret" }, async () => {
      const { deps } = runDeps();
      let written: Record<string, unknown> = {};
      deps.mutateConfigFile = async ({ mutate }) => {
        const draft = { channels: { cliq: {} } } as never;
        mutate(draft);
        written = draft as unknown as Record<string, unknown>;
      };
      const clientRef = { source: "env", provider: "default", id: "PPS_CLIQ_CLIENT_SECRET" };
      process.env.PPS_CLIQ_CLIENT_SECRET = "client-secret-from-ref";
      try {
        const code = await runCliqProvisionCommand(
          {
            cfg: { channels: { cliq: { clientId: "cid", clientSecret: clientRef } } } as never,
            botId: "aura",
            publicWebhookUrl: "https://x.example.com/cliq/webhook",
            yes: true,
          },
          deps,
        );
        expect(code).toBe(0);
        const cliq = (written.channels as Record<string, Record<string, unknown>>).cliq;
        expect(cliq.clientSecret).toEqual(clientRef);
        expect(cliq.webhookSecret).toEqual({ source: "env", provider: "default", id: "CLIQ_WEBHOOK_SECRET" });
      } finally {
        delete process.env.PPS_CLIQ_CLIENT_SECRET;
      }
    });
  });

  it("does not persist config if atomic mutation fails", async () => {
    await withEnv({ CLIQ_CLIENT_ID: "cid", CLIQ_CLIENT_SECRET: "client-secret", CLIQ_WEBHOOK_SECRET: "webhook-secret" }, async () => {
      const { deps, errors } = runDeps();
      deps.mutateConfigFile = async () => { throw new Error("write failed"); };
      const code = await runCliqProvisionCommand(
        { cfg: { channels: { cliq: {} } } as never, botId: "aura", yes: true },
        deps,
      );
      expect(code).toBe(1);
      expect(errors.join("\n")).toMatch(/no config changes were persisted/i);
    });
  });

  it("supports --create-bot without --handlers or --public-webhook-url (issue #447)", async () => {
    await withEnv({ CLIQ_CLIENT_ID: "cid", CLIQ_CLIENT_SECRET: "client-secret", CLIQ_WEBHOOK_SECRET: "webhook-secret" }, async () => {
      const { deps, lines, provision, mutateConfigFile } = runDeps();
      provision.mockResolvedValueOnce({
        createdBot: true,
        plan: {
          status: "in_sync" as const,
          configuredUniqueName: "aura",
          items: [],
          evidence: ['bot "aura" created (b-1)', "channel_participation set (listen_message, send_message, auto_follow_thread)"],
        },
        apply: { ok: true, applied: true, results: [] },
      });
      const code = await runCliqProvisionCommand(
        { cfg: { channels: { cliq: {} } } as never, botId: "aura", botName: "Aura", createBot: true, yes: true },
        deps,
      );
      expect(code).toBe(0);
      expect(provision).toHaveBeenCalledWith(
        expect.objectContaining({
          dryRun: false,
          confirmed: true,
          provisionHandlers: false,
          service: expect.objectContaining({
            createBot: expect.any(Function),
            updateBotChannelParticipation: expect.any(Function),
          }),
        }),
      );
      expect(mutateConfigFile).toHaveBeenCalledOnce();
      expect(lines.join("\n")).toContain("- bot: created");
      expect(lines.join("\n")).toContain("Bot plan: in_sync.");
    });
  });

  it("exits non-zero when provisioning returns plan.status='blocked' even without apply (issue #447)", async () => {
    await withEnv({ CLIQ_CLIENT_ID: "cid", CLIQ_CLIENT_SECRET: "client-secret", CLIQ_WEBHOOK_SECRET: "webhook-secret" }, async () => {
      const { deps, lines, provision } = runDeps();
      provision.mockResolvedValueOnce({
        createdBot: false,
        plan: {
          status: "blocked" as const,
          configuredUniqueName: "aura",
          items: [],
          evidence: ["the bot could not be created (Zoho reported missing_scope)"],
        },
      });
      const code = await runCliqProvisionCommand(
        {
          cfg: { channels: { cliq: {} } } as never,
          botId: "aura",
          createBot: true,
          provisionHandlers: true,
          publicWebhookUrl: "https://x.example.com/cliq/webhook",
          yes: true,
        },
        deps,
      );
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain("Handler plan: blocked.");
    });
  });
});
