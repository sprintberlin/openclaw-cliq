import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { resolveCliqConfig, resolveCliqApiVersion } from "./client.js";
import {
  DEFAULT_CLIQ_THINKING_ANIMATE_INTERVAL_MS,
  MIN_CLIQ_THINKING_ANIMATE_INTERVAL_MS,
} from "./client.js";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  readFileSync(resolve(here, "..", "openclaw.plugin.json"), "utf8"),
) as {
  configSchema: JsonSchema;
  channelConfigs: { cliq: { schema: JsonSchema } };
};

interface JsonSchema {
  type?: string;
  additionalProperties?: boolean | JsonSchema;
  properties?: Record<string, JsonSchema>;
  enum?: unknown[];
  required?: string[];
  default?: unknown;
  oneOf?: JsonSchema[];
}

function cfgWith(section: Record<string, unknown>): OpenClawConfig {
  return { channels: { cliq: section } } as unknown as OpenClawConfig;
}

/**
 * Minimal JSON-schema validator covering the subset our manifest uses:
 * `type`, `additionalProperties`, `properties`, `enum`, `required`.
 * Avoids pulling in `ajv` as a dependency just for this one test.
 */
function validate(
  schema: JsonSchema,
  value: unknown,
  path = "$",
): string[] {
  const errors: string[] = [];
  if (schema.oneOf) {
    // A value is valid against `oneOf` if it matches EXACTLY one sub-schema.
    const perBranch = schema.oneOf.map((sub) => validate(sub, value, path));
    const matches = perBranch.filter((e) => e.length === 0).length;
    if (matches === 1) return [];
    if (matches === 0) {
      // No branch matched — surface every branch's errors so the caller can
      // see WHY (e.g. "must not have additional properties: bogus").
      for (const errs of perBranch) errors.push(...errs);
      return errors;
    }
    errors.push(
      `${path}: value matched ${matches} of ${schema.oneOf.length} oneOf branches (must match exactly one)`,
    );
    return errors;
  }
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      errors.push(`${path}: expected object, got ${Array.isArray(value) ? "array" : typeof value}`);
      return errors;
    }
    const obj = value as Record<string, unknown>;
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(schema.properties && key in schema.properties)) {
          errors.push(`${path}: must not have additional properties: "${key}"`);
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      for (const key of Object.keys(obj)) {
        if (schema.properties && key in schema.properties) continue;
        errors.push(...validate(schema.additionalProperties, obj[key], `${path}.${key}`));
      }
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in obj) {
        errors.push(...validate(sub, obj[key], `${path}.${key}`));
      }
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array, got ${typeof value}`);
    }
  } else if (schema.type === "string") {
    if (typeof value !== "string") {
      errors.push(`${path}: expected string, got ${typeof value}`);
    }
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") {
      errors.push(`${path}: expected boolean, got ${typeof value}`);
    }
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: "${String(value)}" is not one of [${schema.enum.map(String).join(", ")}]`);
  }
  return errors;
}

describe("cliq manifest DM policy schema (issue #9)", () => {
  const schema = manifest.channelConfigs.cliq.schema;
  const baseConfig = {
    clientId: "id",
    clientSecret: "sec",
    botId: "bot",
  };

  it("allows dmPolicy with each valid enum value", () => {
    for (const policy of ["open", "allowlist", "pairing", "disabled"]) {
      const errors = validate(schema, { ...baseConfig, dmPolicy: policy });
      expect(errors).toEqual([]);
    }
  });

  it("rejects dmPolicy with an unknown enum value", () => {
    const errors = validate(schema, { ...baseConfig, dmPolicy: "open-sesame" });
    expect(errors.some((e) => e.includes("not one of"))).toBe(true);
  });

  it("rejects the legacy mistyped field name dmSecurity (additionalProperties:false)", () => {
    const errors = validate(schema, { ...baseConfig, dmSecurity: "open" });
    expect(
      errors.some((e) => e.includes('must not have additional properties: "dmSecurity"')),
    ).toBe(true);
  });

  it("accepts allowFrom without dmPolicy (fallback path)", () => {
    const errors = validate(schema, { ...baseConfig, allowFrom: ["gregor"] });
    expect(errors).toEqual([]);
  });

  it("accepts trustedOrganization acknowledgement metadata", () => {
    const errors = validate(schema, {
      ...baseConfig,
      trustedOrganization: {
        acknowledged: true,
        label: "Pay-Jet",
        acknowledgedAt: "2026-08-27T00:00:00.000Z",
      },
    });
    expect(errors).toEqual([]);
  });

  it("the top-level configSchema also allows dmPolicy", () => {
    expect(manifest.configSchema.properties?.dmPolicy).toBeDefined();
    expect(manifest.configSchema.properties?.dmPolicy?.enum).toEqual([
      "open",
      "allowlist",
      "pairing",
      "disabled",
    ]);
  });

  it("does not list dmSecurity anywhere in the manifest", () => {
    const json = JSON.stringify(manifest);
    expect(json).not.toContain("dmSecurity");
  });
});

describe("cliq resolveCliqConfig reads dmPolicy (issue #9)", () => {
  it("resolves dmPolicy from channels.cliq.dmPolicy", () => {
    const cfg = cfgWith({ ...{ clientId: "id", clientSecret: "s", botId: "b" }, dmPolicy: "open" });
    const account = resolveCliqConfig(cfg);
    expect(account.dmPolicy).toBe("open");
  });

  it("returns undefined dmPolicy when not set (falls back to allowlist downstream)", () => {
    const cfg = cfgWith({ clientId: "id", clientSecret: "s", botId: "b" });
    const account = resolveCliqConfig(cfg);
    expect(account.dmPolicy).toBeUndefined();
  });

  it("does NOT read the legacy dmSecurity field", () => {
    const cfg = cfgWith({ clientId: "id", clientSecret: "s", botId: "b", dmSecurity: "open" });
    const account = resolveCliqConfig(cfg);
    expect(account.dmPolicy).toBeUndefined();
  });
});

describe("cliq reactions config schema", () => {
  const schema = manifest.channelConfigs.cliq.schema;
  const baseConfig = {
    clientId: "id",
    clientSecret: "sec",
    botId: "bot",
  };

  it("accepts reactions.agentGuidance with each valid enum value", () => {
    for (const g of ["minimal", "extensive", "off"]) {
      const errors = validate(schema, {
        ...baseConfig,
        reactions: { agentGuidance: g },
      });
      expect(errors).toEqual([]);
    }
  });

  it("rejects an unknown agentGuidance value", () => {
    const errors = validate(schema, {
      ...baseConfig,
      reactions: { agentGuidance: "always" },
    });
    expect(errors.some((e) => e.includes("not one of"))).toBe(true);
  });

  it("rejects extra keys inside reactions (additionalProperties:false)", () => {
    const errors = validate(schema, {
      ...baseConfig,
      reactions: { agentGuidance: "minimal", extra: 1 },
    });
    expect(
      errors.some((e) => e.includes('must not have additional properties: "extra"')),
    ).toBe(true);
  });

  it("the top-level configSchema also declares reactions", () => {
    expect(manifest.configSchema.properties?.reactions).toBeDefined();
    const r = manifest.configSchema.properties?.reactions?.properties?.agentGuidance;
    expect(r?.enum).toEqual(["minimal", "extensive", "off"]);
  });
});

describe("cliq replyToMode config schema", () => {
  const schema = manifest.channelConfigs.cliq.schema;
  const baseConfig = {
    clientId: "id",
    clientSecret: "sec",
    botId: "bot",
  };

  it("accepts replyToMode with each valid enum value", () => {
    for (const m of ["off", "first", "all", "batched"]) {
      const errors = validate(schema, { ...baseConfig, replyToMode: m });
      expect(errors).toEqual([]);
    }
  });

  it("rejects an unknown replyToMode value", () => {
    const errors = validate(schema, { ...baseConfig, replyToMode: "always" });
    expect(errors.some((e) => e.includes("not one of"))).toBe(true);
  });

  it("accepts replyToModeByChatType with valid chat-type keys + modes", () => {
    const errors = validate(schema, {
      ...baseConfig,
      replyToModeByChatType: {
        direct: "off",
        group: "first",
        channel: "all",
      },
    });
    expect(errors).toEqual([]);
  });

  it("rejects an unknown chat-type key in replyToModeByChatType", () => {
    const errors = validate(schema, {
      ...baseConfig,
      replyToModeByChatType: { forum: "all" },
    });
    expect(
      errors.some((e) => e.includes('must not have additional properties: "forum"')),
    ).toBe(true);
  });

  it("rejects extra keys inside replyToModeByChatType (additionalProperties:false)", () => {
    const errors = validate(schema, {
      ...baseConfig,
      replyToModeByChatType: { group: "first", extra: 1 },
    });
    expect(
      errors.some((e) => e.includes('must not have additional properties: "extra"')),
    ).toBe(true);
  });

  it("the top-level configSchema also declares replyToMode + replyToModeByChatType", () => {
    expect(manifest.configSchema.properties?.replyToMode).toBeDefined();
    expect(manifest.configSchema.properties?.replyToMode?.enum).toEqual([
      "off",
      "first",
      "all",
      "batched",
    ]);
    expect(
      manifest.configSchema.properties?.replyToModeByChatType,
    ).toBeDefined();
  });
});

describe("cliq thinking config schema (issue #47)", () => {
  const schema = manifest.channelConfigs.cliq.schema;
  const baseConfig = {
    clientId: "id",
    clientSecret: "sec",
    botId: "bot",
  };

  it("accepts thinking.mode with each valid enum value", () => {
    for (const m of ["off", "placeholder", "card"]) {
      const errors = validate(schema, {
        ...baseConfig,
        thinking: { mode: m, text: "💭 …" },
      });
      expect(errors).toEqual([]);
    }
  });

  it("rejects an unknown thinking.mode value", () => {
    const errors = validate(schema, {
      ...baseConfig,
      thinking: { mode: "status" },
    });
    expect(errors.some((e) => e.includes("not one of"))).toBe(true);
  });

  it("rejects extra keys inside thinking (additionalProperties:false)", () => {
    const errors = validate(schema, {
      ...baseConfig,
      thinking: { mode: "off", extra: 1 },
    });
    expect(
      errors.some((e) => e.includes('must not have additional properties: "extra"')),
    ).toBe(true);
  });

  it("accepts a custom thinking.text", () => {
    const errors = validate(schema, {
      ...baseConfig,
      thinking: { mode: "placeholder", text: "Working on it…" },
    });
    expect(errors).toEqual([]);
  });

  it("the top-level configSchema also declares thinking", () => {
    expect(manifest.configSchema.properties?.thinking).toBeDefined();
    expect(manifest.configSchema.properties?.thinking?.properties?.mode?.enum).toEqual([
      "off",
      "placeholder",
      "card",
    ]);
  });

  it("uiHints declare the thinking field", () => {
    const uiHints = (manifest as unknown as {
      channelConfigs: {
        cliq: {
          uiHints?: Record<string, { label?: string; options?: string[] }>;
        };
      };
    }).channelConfigs.cliq.uiHints;
    expect(uiHints?.thinking).toBeDefined();
    expect(uiHints?.thinking?.options).toEqual(["off", "placeholder", "card"]);
  });

  it("declares thinking.animate + animateFrames + animateIntervalMs (issue #86)", () => {
    const t = schema.properties?.thinking?.properties;
    expect(t?.animate?.enum).toEqual(["off", "dots", "spinner", "custom"]);
    expect(t?.animate?.default).toBe("dots");
    expect(t?.animateFrames?.type).toBe("array");
    expect(t?.animateIntervalMs?.type).toBe("number");
    const tt = manifest.configSchema.properties?.thinking?.properties;
    expect(tt?.animate?.enum).toEqual(["off", "dots", "spinner", "custom"]);
  });
});

describe("cliq resolveCliqConfig reads thinking (issue #47)", () => {
  it("resolves thinking.mode === 'placeholder' + custom text", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "s",
      botId: "b",
      thinking: { mode: "placeholder", text: "Thinking…" },
    });
    const account = resolveCliqConfig(cfg);
    expect(account.thinking.mode).toBe("placeholder");
    expect(account.thinking.text).toBe("Thinking…");
  });

  it("defaults thinking.mode to 'placeholder' and animate to 'dots' for new installs (issue #89)", () => {
    const cfg = cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
    });
    const account = resolveCliqConfig(cfg);
    expect(account.thinking.mode).toBe("placeholder");
    expect(account.thinking.text).toBe("💭 …");
    expect(account.thinking.animate).toBe("dots");
  });

  it("falls back to the default text when only mode is set", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "s",
      botId: "b",
      thinking: { mode: "placeholder" },
    });
    const account = resolveCliqConfig(cfg);
    expect(account.thinking.mode).toBe("placeholder");
    expect(account.thinking.text).toBe("💭 …");
  });

  it("resolves thinking.mode === 'card' with the card default title", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "s",
      botId: "b",
      thinking: { mode: "card" },
    });
    const account = resolveCliqConfig(cfg);
    expect(account.thinking.mode).toBe("card");
    expect(account.thinking.text).toBe("Generating…");
  });

  it("resolves a custom thinking.text for card mode", () => {
    const cfg = cfgWith({
      clientId: "id",
      clientSecret: "s",
      botId: "b",
      thinking: { mode: "card", text: "Working…" },
    });
    const account = resolveCliqConfig(cfg);
    expect(account.thinking.mode).toBe("card");
    expect(account.thinking.text).toBe("Working…");
  });

  it("defaults thinking.animate to 'dots' and the interval to the default when unset (issue #89)", () => {
    const cfg = cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      thinking: { mode: "placeholder" },
    });
    const account = resolveCliqConfig(cfg);
    expect(account.thinking.animate).toBe("dots");
    expect(account.thinking.animateFrames).toEqual([]);
    expect(account.thinking.animateIntervalMs).toBe(DEFAULT_CLIQ_THINKING_ANIMATE_INTERVAL_MS);
  });

  it("resolves thinking.animate='dots' / 'spinner' / 'custom' and a floored interval (issue #86)", () => {
    for (const m of ["dots", "spinner", "custom"] as const) {
      const cfg = cfgWith({
        clientId: "id", clientSecret: "s", botId: "b",
        thinking: {
          mode: "placeholder",
          animate: m,
          animateFrames: m === "custom" ? ["a", "b", "c"] : undefined,
          animateIntervalMs: 100,
        },
      });
      const account = resolveCliqConfig(cfg);
      expect(account.thinking.animate).toBe(m);
      // 100 is below the 800 ms floor → clamped.
      expect(account.thinking.animateIntervalMs).toBe(MIN_CLIQ_THINKING_ANIMATE_INTERVAL_MS);
    }
    expect(
      resolveCliqConfig(cfgWith({
        clientId: "id", clientSecret: "s", botId: "b",
        thinking: { mode: "placeholder", animate: "custom", animateFrames: ["x", "y"] },
      })).thinking.animateFrames,
    ).toEqual(["x", "y"]);
  });

  it("drops non-string / empty custom animateFrames (issue #86)", () => {
    const cfg = cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      thinking: { mode: "placeholder", animate: "custom", animateFrames: ["ok", "", 5, null] },
    });
    const account = resolveCliqConfig(cfg);
    expect(account.thinking.animateFrames).toEqual(["ok"]);
  });
});

describe("cliq streaming manifest defaults (issue #181 and #207)", () => {
  const channelSchema = manifest.channelConfigs.cliq.schema;
  const topLevelSchema = manifest.configSchema;
  const accountSchema = channelSchema.properties?.accounts?.additionalProperties as JsonSchema | undefined;
  const topLevelAccountSchema = topLevelSchema.properties?.accounts?.additionalProperties as JsonSchema | undefined;

  it("declares streaming.mode in every schema copy with the 4 supported modes", () => {
    const modes = ["off", "partial", "block", "progress"];
    expect(channelSchema.properties?.streaming?.properties?.mode?.enum).toEqual(modes);
    expect(topLevelSchema.properties?.streaming?.properties?.mode?.enum).toEqual(modes);
    expect(accountSchema?.properties?.streaming?.properties?.mode?.enum).toEqual(modes);
    expect(topLevelAccountSchema?.properties?.streaming?.properties?.mode?.enum).toEqual(modes);
  });

  it("declares streaming.progress in every schema copy accepting Core progress keys", () => {
    expect(channelSchema.properties?.streaming?.properties?.progress?.type).toBe("object");
    expect(topLevelSchema.properties?.streaming?.properties?.progress?.type).toBe("object");
    expect(accountSchema?.properties?.streaming?.properties?.progress?.type).toBe("object");
    expect(topLevelAccountSchema?.properties?.streaming?.properties?.progress?.type).toBe("object");
  });

  it("preserves legacy preview and minEditIntervalMs in schema", () => {
    expect(channelSchema.properties?.streaming?.properties?.preview?.enum).toEqual(["on", "off"]);
    expect(channelSchema.properties?.streaming?.properties?.minEditIntervalMs?.default).toBe(1000);
  });

  it("declares streaming.finalDelivery in every schema copy defaulting to edit (issue #400)", () => {
    const values = ["edit", "new"];
    expect(channelSchema.properties?.streaming?.properties?.finalDelivery?.enum).toEqual(values);
    expect(topLevelSchema.properties?.streaming?.properties?.finalDelivery?.enum).toEqual(values);
    expect(accountSchema?.properties?.streaming?.properties?.finalDelivery?.enum).toEqual(values);
    expect(topLevelAccountSchema?.properties?.streaming?.properties?.finalDelivery?.enum).toEqual(values);
    expect(channelSchema.properties?.streaming?.properties?.finalDelivery?.default).toBe("edit");
  });

  it("declares ackReactionActiveTurn in every schema copy without a manifest default (issue #407)", () => {
    for (const schema of [channelSchema, topLevelSchema, accountSchema, topLevelAccountSchema]) {
      expect(schema?.properties?.ackReactionActiveTurn?.type).toBe("string");
      expect(schema?.properties?.ackReactionActiveTurn).not.toHaveProperty("default");
    }
  });

  it("omitted streaming block resolves to partial mode and blockStreaming=true", () => {
    const resolved = resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
    }));
    expect(resolved.streaming.mode).toBe("partial");
    expect(resolved.streaming.finalDelivery).toBe("edit");
    expect(resolved.blockStreaming).toBe(true);
    expect(resolved.streamingMinEditIntervalMs).toBe(1000);
  });

  it("resolves explicit streaming.finalDelivery=new and falls back to edit for unknown values", () => {
    const resolvedNew = resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      streaming: { mode: "progress", finalDelivery: "new" },
    }));
    expect(resolvedNew.streaming.finalDelivery).toBe("new");

    const resolvedInvalid = resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      streaming: { mode: "progress", finalDelivery: "bogus" as unknown as "edit" },
    }));
    expect(resolvedInvalid.streaming.finalDelivery).toBe("edit");
  });

  it("resolves explicit streaming.mode=progress with progress subconfig", () => {
    const resolved = resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      streaming: {
        mode: "progress",
        minEditIntervalMs: 1500,
        progress: { toolProgress: true, commentary: true, label: "Working..." },
      },
    }));
    expect(resolved.streaming.mode).toBe("progress");
    expect(resolved.blockStreaming).toBe(true);
    expect(resolved.streamingMinEditIntervalMs).toBe(1500);
    expect(resolved.streaming.progress).toEqual({
      toolProgress: true,
      commentary: true,
      label: "Working...",
    });
  });

  it("resolves legacy preview: off to mode: off", () => {
    const resolved = resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      streaming: { preview: "off" },
    }));
    expect(resolved.streaming.mode).toBe("off");
    expect(resolved.blockStreaming).toBe(false);
  });

  it("resolves legacy preview: on to mode: partial", () => {
    const resolved = resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      streaming: { preview: "on" },
    }));
    expect(resolved.streaming.mode).toBe("partial");
    expect(resolved.blockStreaming).toBe(true);
  });

  it("lets explicit streaming.mode win over legacy preview", () => {
    const resolved = resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      streaming: { preview: "off", mode: "progress" },
    }));
    expect(resolved.streaming.mode).toBe("progress");
    expect(resolved.blockStreaming).toBe(true);
  });

  it("uiHints distinguish the four streaming lanes (issue #210)", () => {
    const uiHints = (manifest as unknown as {
      channelConfigs: {
        cliq: {
          uiHints?: Record<string, { label?: string; options?: string[] }>;
        };
      };
    }).channelConfigs.cliq.uiHints;
    const label = uiHints?.streaming?.label ?? "";
    expect(uiHints?.streaming?.options).toEqual(["off", "partial", "block", "progress"]);
    expect(label).toContain("Core work-event draft");
    expect(label).toContain("no answer-preview dependency");
    expect(label).toContain("answer previews only when the model emits them");
    expect(label).toContain("not token streaming");
    expect(label).toContain("final-only delivery");
  });
});

describe("cliq thinking manifest defaults (issue #89)", () => {
  const channelSchema = manifest.channelConfigs.cliq.schema;
  const topLevelSchema = manifest.configSchema;

  it("declares thinking.mode default as 'placeholder' in both schemas", () => {
    expect(channelSchema.properties?.thinking?.properties?.mode?.default).toBe("placeholder");
    expect(topLevelSchema.properties?.thinking?.properties?.mode?.default).toBe("placeholder");
  });

  it("declares thinking.animate default as 'dots' in both schemas", () => {
    expect(channelSchema.properties?.thinking?.properties?.animate?.default).toBe("dots");
    expect(topLevelSchema.properties?.thinking?.properties?.animate?.default).toBe("dots");
  });

  it("omitted thinking block resolves to mode='placeholder' + animate='dots' through the full config-resolution path", () => {
    const cfg = cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
    });
    const resolved = resolveCliqConfig(cfg);
    expect(resolved.thinking.mode).toBe("placeholder");
    expect(resolved.thinking.animate).toBe("dots");
  });

  it("preserves explicit thinking mode and animation opt-outs", () => {
    const cfg = cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
      thinking: { mode: "off", animate: "off" },
    });
    const resolved = resolveCliqConfig(cfg);
    expect(resolved.thinking.mode).toBe("off");
    expect(resolved.thinking.animate).toBe("off");
  });
});

describe("cliq native typing identity policy (issue #222)", () => {
  const channelSchema = manifest.channelConfigs.cliq.schema;
  const topLevelSchema = manifest.configSchema;
  const accountSchema = channelSchema.properties?.accounts?.additionalProperties as JsonSchema | undefined;
  const topLevelAccountSchema = topLevelSchema.properties?.accounts?.additionalProperties as JsonSchema | undefined;

  it("declares heartbeat.typing=off|dm|all with a safe dm default in every schema copy", () => {
    for (const schema of [channelSchema, topLevelSchema, accountSchema, topLevelAccountSchema]) {
      expect(schema?.properties?.heartbeat?.properties?.typing?.enum).toEqual([
        "off",
        "dm",
        "all",
      ]);
      expect(schema?.properties?.heartbeat?.properties?.typing?.default).toBe("dm");
    }
  });

  it("resolves omitted typing to dm and preserves explicit opt-in or opt-out", () => {
    expect(resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b",
    })).heartbeatTyping).toBe("dm");
    expect(resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b", heartbeat: { typing: "all" },
    })).heartbeatTyping).toBe("all");
    expect(resolveCliqConfig(cfgWith({
      clientId: "id", clientSecret: "s", botId: "b", heartbeat: { typing: "off" },
    })).heartbeatTyping).toBe("off");
  });

  it("rejects an unknown typing policy", () => {
    const errors = validate(channelSchema, {
      clientId: "id",
      clientSecret: "s",
      botId: "b",
      heartbeat: { typing: "bot" },
    });
    expect(errors.some((error) => error.includes("not one of"))).toBe(true);
  });
});

describe("cliq apiVersion manifest schema (issue #86)", () => {
  // The bug: the manifest declared `apiVersion` as a string with
  // `"default": "v2"`. OpenClaw injects manifest config-schema defaults at
  // runtime, so the resolved config got `apiVersion: "v2"` even when the
  // operator set nothing — which `normalizeCliqApiVersionConfig` then read as
  // a GLOBAL "v2" override, silently defeating the code's `dmPost: "v3"`
  // default. The fix: the schema accepts BOTH the string and the per-family
  // object, and declares NO default (so the code's per-family defaults apply).
  const channelSchema = manifest.channelConfigs.cliq.schema;
  const topLevelSchema = manifest.configSchema;

  it("does NOT declare a manifest `default` for apiVersion (so the runtime cannot inject v2)", () => {
    expect(channelSchema.properties?.apiVersion?.default).toBeUndefined();
    expect(topLevelSchema.properties?.apiVersion?.default).toBeUndefined();
  });

  it("accepts the string global override (v2 / v3)", () => {
    for (const v of ["v2", "v3"]) {
      const errors = validate(channelSchema, {
        clientId: "id", clientSecret: "s", botId: "b",
        apiVersion: v,
      });
      expect(errors).toEqual([]);
    }
  });

  it("accepts the per-family object form", () => {
    const errors = validate(channelSchema, {
      clientId: "id", clientSecret: "s", botId: "b",
      apiVersion: { dmPost: "v3", channelPost: "v2", channelCard: "v2", delete: "v2" },
    });
    expect(errors).toEqual([]);
  });

  it("accepts a partial per-family object (only one family set)", () => {
    const errors = validate(channelSchema, {
      clientId: "id", clientSecret: "s", botId: "b",
      apiVersion: { channelPost: "v3" },
    });
    expect(errors).toEqual([]);
  });

  it("rejects an unknown family key in the per-family object (additionalProperties:false)", () => {
    const errors = validate(channelSchema, {
      clientId: "id", clientSecret: "s", botId: "b",
      apiVersion: { dmPost: "v3", bogus: "v2" },
    });
    expect(
      errors.some((e) => e.includes('must not have additional properties: "bogus"')),
    ).toBe(true);
  });

  it("rejects an unknown apiVersion string value", () => {
    const errors = validate(channelSchema, {
      clientId: "id", clientSecret: "s", botId: "b",
      apiVersion: "v4",
    });
    expect(errors.some((e) => e.includes("not one of"))).toBe(true);
  });

  it("omitted apiVersion resolves dmPost→v3, channelPost→v3, and the rest→v2 through the full config-resolution path", () => {
    // This is the regression that was broken when the manifest injected a "v2"
    // default: the runtime-resolved config differed from the raw one. With the
    // manifest `default` removed, an omitted `apiVersion` stays `undefined`
    // through resolution → the code's CLIQ_API_FAMILY_DEFAULTS apply.
    const cfg = cfgWith({ clientId: "id", clientSecret: "s", botId: "b" });
    const resolved = resolveCliqConfig(cfg);
    expect(resolved.apiVersion).toBeUndefined();
    expect(resolveCliqApiVersion(resolved.apiVersion, "dmPost")).toBe("v3");
    expect(resolveCliqApiVersion(resolved.apiVersion, "channelPost")).toBe("v3");
    expect(resolveCliqApiVersion(resolved.apiVersion, "channelCard")).toBe("v2");
    expect(resolveCliqApiVersion(resolved.apiVersion, "delete")).toBe("v2");
  });
});

describe("cliq allowBlockingAck manifest schema (issue #344)", () => {
  const channelSchema = manifest.channelConfigs.cliq.schema;
  const topLevelSchema = manifest.configSchema;
  const accountSchema = channelSchema.properties?.accounts?.additionalProperties as JsonSchema | undefined;
  const topLevelAccountSchema = topLevelSchema.properties?.accounts?.additionalProperties as JsonSchema | undefined;
  const baseConfig = { clientId: "id", clientSecret: "s", botId: "b" };

  it("declares allowBlockingAck as a boolean next to ackPolicy in every schema copy", () => {
    for (const schema of [channelSchema, topLevelSchema, accountSchema, topLevelAccountSchema]) {
      expect(schema?.properties?.allowBlockingAck?.type).toBe("boolean");
    }
  });

  it("accepts an explicit boolean override and rejects other types", () => {
    expect(validate(channelSchema, { ...baseConfig, allowBlockingAck: true })).toEqual([]);
    expect(validate(channelSchema, { ...baseConfig, allowBlockingAck: false })).toEqual([]);
    expect(validate(channelSchema, { ...baseConfig, allowBlockingAck: "yes" }).length).toBeGreaterThan(0);
    expect(
      validate(topLevelSchema, {
        ...baseConfig,
        accounts: { alpha: { ...baseConfig, allowBlockingAck: true } },
      }),
    ).toEqual([]);
  });

  it("resolves the override through the full config-resolution path, defaulting to off", () => {
    expect(resolveCliqConfig(cfgWith(baseConfig)).allowBlockingAck).toBe(false);
    expect(
      resolveCliqConfig(cfgWith({ ...baseConfig, allowBlockingAck: true })).allowBlockingAck,
    ).toBe(true);
    expect(
      resolveCliqConfig(
        cfgWith({ ...baseConfig, accounts: { alpha: { ...baseConfig, allowBlockingAck: true } } }),
        "alpha",
      ).allowBlockingAck,
    ).toBe(true);
  });

  it("exposes the override in the inspected account", async () => {
    const { inspectCliqAccount } = await import("./account-inspect.js");
    expect(inspectCliqAccount({ cfg: cfgWith(baseConfig) }).config.allowBlockingAck).toBe(false);
    expect(
      inspectCliqAccount({ cfg: cfgWith({ ...baseConfig, allowBlockingAck: true }) }).config
        .allowBlockingAck,
    ).toBe(true);
  });
});

describe("cliq inbound media limit schema (issue #318)", () => {
  const schemas = [manifest.configSchema, manifest.channelConfigs.cliq.schema];
  const base = { clientId: "id", clientSecret: "secret", botId: "bot" };

  it("accepts media.maxInboundMb at the root and in named accounts", () => {
    for (const schema of schemas) {
      expect(validate(schema, { ...base, media: { maxInboundMb: 30 } })).toEqual([]);
      expect(validate(schema, {
        ...base,
        accounts: { alpha: { ...base, media: { maxInboundMb: 1.5 } } },
      })).toEqual([]);
    }
  });

  it("constrains the cap to a finite number between 1 and 100 MiB in all copies", () => {
    for (const schema of schemas) {
      for (const props of [
        schema.properties,
        (schema.properties?.accounts?.additionalProperties as JsonSchema)?.properties,
      ]) {
        const property = props?.media;
        expect(property?.type).toBe("object");
        expect(property?.additionalProperties).toBe(false);
        const cap = property?.properties?.maxInboundMb as JsonSchema & { minimum?: number; maximum?: number };
        expect(cap.type).toBe("number");
        expect(cap.minimum).toBe(1);
        expect(cap.maximum).toBe(100);
      }
      expect(validate(schema, { ...base, media: { bogus: true } }))
        .toContain('$.media: must not have additional properties: "bogus"');
    }
  });

  it("resolves configured and omitted limits for default and named accounts", () => {
    const cfg = cfgWith({
      ...base,
      media: { maxInboundMb: 30 },
      accounts: {
        larger: { ...base, media: { maxInboundMb: 40 } },
        inherited: { ...base },
      },
    });
    expect(resolveCliqConfig(cfg).media?.maxInboundBytes).toBe(30 * 1024 * 1024);
    expect(resolveCliqConfig(cfg, "larger").media?.maxInboundBytes).toBe(40 * 1024 * 1024);
    expect(resolveCliqConfig(cfg, "inherited").media?.maxInboundBytes).toBe(30 * 1024 * 1024);
    expect(resolveCliqConfig(cfgWith(base)).media?.maxInboundBytes).toBe(20 * 1024 * 1024);
  });
});

describe("cliq enabled + bundled-channel shape audit (issue #125)", () => {
  const channelSchema = manifest.channelConfigs.cliq.schema;
  const topLevelSchema = manifest.configSchema;
  const baseConfig = { clientId: "id", clientSecret: "secret", botId: "bot" };

  it("accepts channels.cliq.enabled as a boolean in both schema copies", () => {
    for (const enabled of [true, false]) {
      expect(validate(channelSchema, { ...baseConfig, enabled })).toEqual([]);
      expect(validate(topLevelSchema, { ...baseConfig, enabled })).toEqual([]);
    }
  });

  it("rejects a non-boolean enabled value", () => {
    const errors = validate(channelSchema, { ...baseConfig, enabled: "yes" });
    expect(errors).toContain("$.enabled: expected boolean, got string");
  });

  it("accepts the documented named-account shape and per-account enabled overrides", () => {
    const section = {
      webhookSecret: "shared",
      accounts: {
        alpha: { ...baseConfig, enabled: true },
        beta: { ...baseConfig, botId: "beta", enabled: false },
      },
    };
    expect(validate(channelSchema, section)).toEqual([]);
    expect(validate(topLevelSchema, section)).toEqual([]);
  });

  it("keeps strict unknown-key rejection after auditing bundled Telegram/Discord keys", () => {
    // `enabled` is the one common copied key whose semantics Cliq implements.
    // The named `accounts` shape was already implemented and documented, so
    // it is declared too. Other channel-specific keys are not silently
    // ignored: copying one must keep producing a validation failure rather
    // than an operator believing a no-op setting took effect.
    for (const key of [
      "token",
      "proxy",
      "historyLimit",
      "textChunkLimit",
      "mediaMaxMb",
      "mentionPatterns",
      "responsePrefix",
      "threadBindings",
      "guilds",
    ]) {
      const errors = validate(channelSchema, { ...baseConfig, [key]: true });
      expect(errors, key).toContain(`$: must not have additional properties: "${key}"`);
    }
  });
});
