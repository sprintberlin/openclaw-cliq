# Set a Channel Avatar

No plugin tool or `message` action sets it. Call the Cliq REST API directly.

- Endpoint: `PUT {apiBase}/api/v3/channels/{CHANNEL_ID}` (`channel_id`, not the unique name)
- Scope: `ZohoCliq.Channels.UPDATE` (in the combined profile; refresh-token grant only)
- Body: `{"image_data": "<raw base64>"}`, no `data:` prefix, max ~4 MB, square PNG/JPEG
- Other optional fields: `name`, `description`, `visibility`, `level`
- Limit: 20 requests/min/user, 5 min lock
- Success: HTTP `204`, empty body
- Caller must be channel admin or moderator (`edit_channel_info`)

```bash
# 1. Resolve channel_id (also verifies access)
curl -s -H "Authorization: Zoho-oauthtoken $ACCESS_TOKEN" \
  "$API_BASE/api/v2/channelsbyname/<unique_name>"   # -> data.channel_id (P…)

# 2. Set avatar
python3 -c 'import base64,json,sys;print(json.dumps({"image_data":base64.b64encode(open(sys.argv[1],"rb").read()).decode()}))' logo.png > /tmp/body.json
curl -s -o /dev/null -w '%{http_code}\n' -X PUT \
  -H "Authorization: Zoho-oauthtoken $ACCESS_TOKEN" -H 'Content-Type: application/json' \
  --data @/tmp/body.json "$API_BASE/api/v3/channels/<channel_id>"; rm -f /tmp/body.json

# 3. Verify: GET in step 1 now returns data.image_url
```

Access token: `POST {oauthBase}/oauth/v2/token` with `grant_type=refresh_token`, `client_id`, `client_secret`, `refresh_token` from the account config. Never print or log these values or the token.

Do not parse `~/.openclaw/.env` with `source`/`.`; values may contain shell metacharacters. Read it as plain `KEY=VALUE` lines.

The v2 channel API has no avatar update; use v3.
