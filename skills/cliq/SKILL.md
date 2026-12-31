---
name: cliq
description: Operate, provision, diagnose, and optionally draft redacted reports for the OpenClaw Zoho Cliq channel plugin (@sprintcx/openclaw-cliq), including creating agent channels (create, add bot, no-mention config, avatar) and setting the bot profile image.
metadata: {
  "openclaw": {
    "requires": {
      "config": ["channels.cliq"]
    }
  }
}
---

# Zoho Cliq Channel Operations

Use this skill when installing, provisioning, operating, troubleshooting, or optionally drafting redacted reports for the native Zoho Cliq channel plugin (`@sprintcx/openclaw-cliq`).

This skill is bundled directly with the plugin package and is published to `~/.openclaw/plugin-skills/cliq/` upon plugin installation. It applies equally to installations from ClawHub (`clawhub:@sprintcx/openclaw-cliq`) and local repository checkouts (`sprintberlin/openclaw-cliq`).

Source repository: [sprintberlin/openclaw-cliq](https://github.com/sprintberlin/openclaw-cliq)

## Key Invariants

1. **Inbound requires an open HTTP ingress route**: Zoho Cliq delivers messages through Deluge webhook POST requests to `/cliq/webhook`. Unlike Telegram (polling) or Discord (outbound gateway WebSocket), the host running OpenClaw must expose a reachable HTTPS endpoint (Cloudflare Tunnel, reverse proxy, or ngrok).
2. **Never expose credentials in reports or issues**: Never log, print, commit, or include `clientSecret`, `refreshToken`, `webhookSecret`, OAuth authorization codes, or user message content in GitHub issues, transcripts, or bug reports.
3. **No unsolicited external writes**: Issue filing is optional. Default to a local redacted draft, and require explicit approval of the destination, title, and body before creating a GitHub issue or performing any other external write.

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
| Set or update the bot's own profile image (`PATCH /api/v3/bots/<b-id>`, verify via `photo_id`) | [references/bot-avatar.md](references/bot-avatar.md) |

## Drafting Reports (Optional)

Filing a GitHub issue is optional and never required to finish a task or local diagnosis. When the operator wants to capture a plugin bug or enhancement idea, default to writing a **local redacted draft** (what happened, what was expected, and environment; suggested label `bug` or `enhancement`).

Before creating an issue on `sprintberlin/openclaw-cliq` or making any other external write, obtain **explicit operator approval** of the exact:

- destination (repository or tracker)
- title
- body

Usually local configuration issues (not plugin defects): expired OAuth tokens, network/gateway down, Zoho rate limiting (429), missing Deluge handlers in Zoho.

Redaction rules for any draft or approved report — never include: `clientSecret`, `refreshToken`, `webhookSecret`, OAuth codes, message text, file content, user/chat IDs, email addresses. When in doubt, redact more.
