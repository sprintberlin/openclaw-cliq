---
name: cliq
description: Operate, provision, diagnose, and report defects for the OpenClaw Zoho Cliq channel plugin (@sprintcx/openclaw-cliq), including creating agent channels (create, add bot, no-mention config, avatar).
metadata: {
  "openclaw": {
    "requires": {
      "config": ["channels.cliq"]
    }
  }
}
---

# Zoho Cliq Channel Operations

Use this skill when installing, provisioning, operating, troubleshooting, or reporting defects for the native Zoho Cliq channel plugin (`@sprintcx/openclaw-cliq`).

This skill is bundled directly with the plugin package and is published to `~/.openclaw/plugin-skills/cliq/` upon plugin installation. It applies equally to installations from ClawHub (`clawhub:@sprintcx/openclaw-cliq`) and local repository checkouts (`sprintberlin/openclaw-cliq`).

Source repository: [sprintberlin/openclaw-cliq](https://github.com/sprintberlin/openclaw-cliq)

## Key Invariants

1. **Inbound requires an open HTTP ingress route**: Zoho Cliq delivers messages through Deluge webhook POST requests to `/cliq/webhook`. Unlike Telegram (polling) or Discord (outbound gateway WebSocket), the host running OpenClaw must expose a reachable HTTPS endpoint (Cloudflare Tunnel, reverse proxy, or ngrok).
2. **Never expose credentials in reports or issues**: Never log, print, commit, or include `clientSecret`, `refreshToken`, `webhookSecret`, OAuth authorization codes, or user message content in GitHub issues, transcripts, or bug reports.
3. **Every bug and every improvement idea gets a GitHub issue** on `sprintberlin/openclaw-cliq`, filed in the same task. No issue, no done. See "Issue Rule" below.

## References

Load only the file that matches the task: `skills_read({ name: "cliq", relativePath: "references/<file>" })`.

| Task | File |
|------|------|
| Install, OAuth scopes, provisioning, verification (`doctor`, `webhook-preflight`) | [references/setup-and-provisioning.md](references/setup-and-provisioning.md) |
| Streaming, thinking, `dmScope` | [references/production-settings.md](references/production-settings.md) |
| Eyes and hourglass ack reactions | [references/ack-reactions.md](references/ack-reactions.md) |
| Agent creates a channel for itself (create, add bot, no-mention, avatar) | [references/agent-channel.md](references/agent-channel.md) |
| Channel dedicated to one bot: all gates, loop protection, verification | [references/topic-channel.md](references/topic-channel.md) |
| Set a channel avatar via REST v3 | [references/channel-avatar.md](references/channel-avatar.md) |

## Issue Rule

Everything that does not work or could be better gets a GitHub issue on `sprintberlin/openclaw-cliq` — bugs and improvement ideas alike, from agents, operators, and humans. File it in the same task, before reporting done. Unsure whether it is a defect? File anyway; duplicates are closed without fuss.

```bash
gh issue create --repo sprintberlin/openclaw-cliq --label bug \
  --title "<one line>" --body "<what happened / what you expected / environment>"
```

Use label `enhancement` for improvement ideas.

Not an issue on our side (fix locally instead): expired OAuth tokens, network/gateway down, Zoho rate limiting (429), missing Deluge handlers in Zoho.

Never put in an issue: `clientSecret`, `refreshToken`, `webhookSecret`, OAuth codes, message text, file content, user/chat IDs, email addresses. When in doubt, redact more.
