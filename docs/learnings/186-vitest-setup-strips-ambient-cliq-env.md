---
title: Vitest setup strips ambient CLIQ_* env vars before each test file
category: Testing / hermeticity
files: vitest.config.ts,src/test-setup.ts,tsconfig.build.json
apis: CLIQ_CLIENT_ID,CLIQ_CLIENT_SECRET,CLIQ_WEBHOOK_SECRET,CLIQ_REFRESH_TOKEN,OPENCLAW_CLIQ_AUTH_CODE,OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE
---
- **Unit tests read live shell `CLIQ_*` credentials unless Vitest clears them before test files load.** Production CLI and setup helpers (`src/setup-wizard.ts`, `src/provision-command.ts`, `src/oauth-exchange-command.ts`) legitimately fall back to `process.env.CLIQ_*` / `OPENCLAW_CLIQ_AUTH_CODE`, so a developer shell with those exported breaks scripted prompter flows and missing-input assertions. `vitest.config.ts` loads `src/test-setup.ts` (excluded from `tsconfig.build.json`) to delete ambient `CLIQ_*`, `OPENCLAW_CLIQ_AUTH_CODE`, and `OPENCLAW_CLIQ_TEST_HOLD_DISPATCH_FILE` keys before each test file runs; tests that exercise env-backed behavior set only their own values and restore them afterwards.
