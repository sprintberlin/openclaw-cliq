---
title: "`security.dm` resolvers receive the inspected account shape in `openclaw security audit`"
files: src/channel.ts, src/account-inspect.ts
apis: resolveDmPolicy, resolvePolicy, resolveAllowFrom, inspectAccount, buildAccountScopedDmSecurityPolicy
---

Although `createChatChannelPlugin`'s TypeScript surface types
`security.dm.resolvePolicy` and `security.dm.resolveAllowFrom` as receiving
`TResolvedAccount`, `openclaw security audit` (`audit-channel`) prefers
`plugin.config.inspectAccount(cfg, accountId)` whenever it is defined and passes
that redacted account into `plugin.security.resolveDmPolicy`. Any plugin whose
`inspectAccount` nests `dmPolicy` / `allowFrom` under `account.config` must read
`account.dmPolicy ?? account.config?.dmPolicy` and
`account.allowFrom ?? account.config?.allowFrom` in `security.dm`, or the audit
falls back to `defaultPolicy` with `allowFrom: []` and emits a false-positive
`channels.<id>.dm.locked` finding.
