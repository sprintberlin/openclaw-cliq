# Set or Update a Bot Avatar

No plugin tool or `message` action sets it. Call the Cliq REST API directly. This is the **bot** profile image; for a channel use [channel-avatar.md](channel-avatar.md).

- Endpoint: `PATCH {apiBase}/api/v3/bots/{BOT_ID}` with the internal `b-...` id, **not** the unique name. `channels.cliq.botId` holds the unique name.
- Scope: `ZohoCliq.Bots.UPDATE` (plus `ZohoCliq.Bots.READ` to resolve the id), user-context refresh-token grant (live-verified EU, 2026-12-31).
- Body: `{"image": "data:image/jpeg;base64,<base64>"}`. The `data:` prefix is **required** here (the channel endpoint wants raw base64 in `image_data`). Max 3,000,000 characters on the `image` value — larger payloads fail with `input_maxlength_reached` (a 1024 px PNG can exceed this cap; 512 px works).
- Success: HTTP `200` with the bot object. `data.photo_id` is the new image id.

```bash
# 1. Resolve the internal id from the unique name (channels.cliq.botId)
curl -s -H "Authorization: Zoho-oauthtoken $ACCESS_TOKEN" "$API_BASE/api/v3/bots"
#    -> data[] item with unique_name == <botId>; take .id (b-...) and .photo_id (remember it)

# 2. Set the image
python3 -c 'import base64,json,sys;print(json.dumps({"image":"data:image/jpeg;base64,"+base64.b64encode(open(sys.argv[1],"rb").read()).decode()}))' avatar.jpg > /tmp/body.json
curl -s -X PATCH -H "Authorization: Zoho-oauthtoken $ACCESS_TOKEN" -H 'Content-Type: application/json' \
  --data @/tmp/body.json "$API_BASE/api/v3/bots/<b-id>"; rm -f /tmp/body.json

# 3. Verify: GET /api/v3/bots/<b-id> must return a different data.photo_id than before
```

Access token: `POST {oauthBase}/oauth/v2/token` with `grant_type=refresh_token`, `client_id`, `client_secret`, `refresh_token` from the account config. Never print or log these values or the token. Always send a `User-Agent` header from scripts (Cloudflare blocks the default `Python-urllib` agent on some hosts). Read `~/.openclaw/.env` as plain `KEY=VALUE` lines, never with `source`.

Alternative via the Zoho Cliq MCP: `ZohoCliq_update_bot` with `{"path_variables":{"BOT_ID":"b-..."},"body":{"image":"data:image/jpeg;base64,..."}}`.

## Verification

- HTTP `200` plus a **changed `photo_id`** is the proof that Zoho stored the image. A `200` alone is not.
- There is no readable photo URL. `GET .../bots/<id>/photo` and `/api/v2/files/<photo_id>` do not return the image, so the rendered result cannot be checked via API. Ask the human to look.
- Cliq clients cache avatars. If the old image still shows: hard-reload the web client (Ctrl+Shift+R) or fully restart the desktop/mobile app before assuming the upload failed.
- Several bots can look alike (`MB014 ...`, `Gregor MB005`). Confirm `unique_name` and `name` in the `GET` response before patching.

## Building the image

- Square, 256x256 JPEG is enough (and stays well under the 3,000,000-character `image` cap; a 1024 px PNG can trigger `input_maxlength_reached`, while 512 px works). Cliq crops avatars to a circle and shows them tiny; keep everything inside the central ~70 %.
- Check the result at 96 px before uploading. It must stay recognizable.
- A flat logo on a background looks weak. A simple mascot shape (for example a robot head) with the product mark on it reads far better as a bot.
- Do not rely on AI-generated text. Render text yourself (Pillow, bold sans-serif) or leave it out.
- Brand marks: take the official logo (the page `og:image` of the vendor site is usually a clean PNG), cut out the symbol, and reuse it instead of redrawing it.
- If no image-generation provider key is available, Pillow alone is sufficient (`pip install --user pillow numpy`).
