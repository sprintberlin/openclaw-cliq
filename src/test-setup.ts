/**
 * Global Vitest setup — strips ambient Cliq environment variables before each
 * test file runs so live shell credentials (`CLIQ_*`, `OPENCLAW_CLIQ_AUTH_CODE`,
 * or `OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE`) cannot affect unit test results.
 *
 * Tests that intentionally exercise env-backed behavior set their own values
 * inside the test and clean them up afterwards.
 *
 * Test-only: excluded from the published `dist/` build in `tsconfig.build.json`.
 */

const AMBIENT_CLIQ_EXACT_ENV_VARS = new Set([
  "OPENCLAW_CLIQ_AUTH_CODE",
  "OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE",
]);

export function isAmbientCliqEnvVar(key: string): boolean {
  return key.startsWith("CLIQ_") || AMBIENT_CLIQ_EXACT_ENV_VARS.has(key);
}

export function clearAmbientCliqEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (isAmbientCliqEnvVar(key)) {
      delete env[key];
    }
  }
}

clearAmbientCliqEnv();
