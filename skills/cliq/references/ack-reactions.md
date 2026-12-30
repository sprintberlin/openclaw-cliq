# Ack Reactions

The plugin reacts to inbound messages on its own: eyes (`ackReaction`, default `👀`) when a fresh turn starts, hourglass (`ackReactionActiveTurn`, default `⏳`) when the message arrives while another turn is already running on the same conversation. No manual `message(action=react)` is needed.

If DMs get no reaction, the cause is almost always scope, not the plugin. OpenClaw's global `messages.ackReactionScope` defaults to `group-mentions`, which skips DMs. Fix:

```bash
openclaw config get messages.ackReactionScope
openclaw config set channels.cliq.ackReactionScope '"direct"'   # Cliq-only override
openclaw config validate
```

No gateway restart needed. Also required: a user-context `refreshToken` with `ZohoCliq.messageactions.CREATE`, and `ackReaction` not set to `""` (empty disables both). Verify with two real messages: the second, sent while the first still runs, must get the hourglass. `openclaw cliq doctor` does not check this. Reactions are add-only.
