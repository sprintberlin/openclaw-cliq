# Production Settings

For streaming progress across all model tiers, configure `openclaw.json`:

```jsonc
{
  "channels": {
    "cliq": {
      "streaming": {
        "mode": "progress",
        "minEditIntervalMs": 1000,
        "progress": { "toolProgress": true }
      },
      "thinking": {
        "mode": "placeholder",
        "animate": "off"
      }
    }
  },
  "session": {
    "dmScope": "per-channel-peer"
  }
}
```

*Note:* `session.dmScope: "per-channel-peer"` is required whenever more than one person can DM the bot, ensuring isolated conversation state per user.

Recommended: `progress.toolProgress: true` shows tool activity in the draft (Core default: `false`).
