import { describe, expect, it } from "vitest";
import { clearAmbientCliqEnv, isAmbientCliqEnvVar } from "./test-setup.js";

describe("test-setup ambient Cliq env isolation (issue #402)", () => {
  it("strips CLIQ_* and known OPENCLAW_CLIQ_* variables while preserving unrelated env", () => {
    const env: NodeJS.ProcessEnv = {
      CLIQ_CLIENT_ID: "ambient-id",
      CLIQ_CLIENT_SECRET: "ambient-secret",
      CLIQ_WEBHOOK_SECRET: "ambient-webhook",
      CLIQ_REFRESH_TOKEN: "ambient-refresh",
      CLIQ_CUSTOM_FLAG: "1",
      OPENCLAW_CLIQ_AUTH_CODE: "ambient-code",
      OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE: "/tmp/hold",
      PATH: "/usr/bin",
      HOME: "/home/test",
      OPENCLAW_STATE_DIR: "/tmp/state",
    };

    clearAmbientCliqEnv(env);

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/test",
      OPENCLAW_STATE_DIR: "/tmp/state",
    });
  });

  it("exposes no ambient Cliq variables in process.env when a test file starts", () => {
    const leaked = Object.keys(process.env).filter(isAmbientCliqEnvVar);
    expect(leaked).toEqual([]);
  });
});
