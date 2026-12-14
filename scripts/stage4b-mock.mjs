// Stage-4b mock HTTP server for the openclaw-cliq gateway smoke.
//
// Stands in for THREE upstream services at once, all on one loopback port:
//
//   1. Zoho OAuth (accounts.zoho.eu):
//        POST /oauth/v2/token  -> { access_token, expires_in, scope }
//      (handles both client_credentials and refresh_token grants; ignores
//      the scope param — a single stub token is returned for every request.)
//
//   2. Zoho Cliq REST API (cliq.zoho.eu):
//        POST /api/v2/bots/{botId}/message
//          -> records { botId, to (userids), text } to the sends log file,
//             responds { message_details: { "<userId>": { chat_id, message_id } } }
//
//   3. An OpenAI-compatible stub chat model (api.openai.com/v1):
//        POST /v1/chat/completions
//          -> echoes the latest user message back as the assistant reply,
//             so the round-trip reply content is deterministic and
//             assertable from the smoke (the recorded bot send text will
//             contain the echo).
//
// Any other path returns 404 so a misconfigured base URL fails loudly.
//
// Usage: node scripts/stage4b-mock.mjs <port> <sendsLogFile> [modelRequestsLogFile]
//
// Headless: no real Zoho, no real model. Run as a background process from
// the Stage-4b smoke section of scripts/smoke-gateway.sh.
import { createServer } from "node:http";
import { writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const port = Number.parseInt(process.argv[2] ?? "", 10);
const sendsLogFile = process.argv[3];
const modelRequestsLogFile = process.argv[4];
const messageOpsLogFile = process.argv[5];
if (!Number.isFinite(port) || !sendsLogFile) {
  console.error("usage: node scripts/stage4b-mock.mjs <port> <sendsLogFile> [modelRequestsLogFile] [messageOpsLogFile]");
  process.exit(2);
}
mkdirSync(dirname(sendsLogFile), { recursive: true });
writeFileSync(sendsLogFile, ""); // reset on start
if (modelRequestsLogFile) {
  mkdirSync(dirname(modelRequestsLogFile), { recursive: true });
  writeFileSync(modelRequestsLogFile, "");
}
if (messageOpsLogFile) {
  mkdirSync(dirname(messageOpsLogFile), { recursive: true });
  writeFileSync(messageOpsLogFile, "");
}

let messageCounter = 0;
const probeAttempts = new Map();
let release351;
let held351 = false;
const recordOperation = (operation) => {
  if (messageOpsLogFile) appendFileSync(messageOpsLogFile, JSON.stringify(operation) + "\n");
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const path = url.pathname;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const rawBody = Buffer.concat(chunks).toString("utf8");
  const log = (line) => console.log(`[mock] ${line}`);

  try {
    if (req.method === "POST" && path === "/__stage4b/release-351") {
      if (!release351) {
        res.writeHead(409);
        res.end();
        return;
      }
      const release = release351;
      release351 = undefined;
      recordOperation({ operation: "model-release" });
      release(true);
      res.writeHead(204);
      res.end();
      return;
    }

    const messageMatch = /^\/api\/v2\/chats\/([^/]+)\/messages\/([^/]+)$/.exec(path);
    if (messageMatch && (req.method === "PUT" || req.method === "DELETE")) {
      const chatId = decodeURIComponent(messageMatch[1]);
      const messageId = decodeURIComponent(messageMatch[2]);
      if (chatId === "CT_351_dm") {
        if (req.method === "DELETE") {
          recordOperation({ operation: "delete", chatId, messageId, status: 400 });
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "message_delete_failed" }));
        } else {
          let editBody = {};
          try { editBody = JSON.parse(rawBody || "{}"); } catch { editBody = {}; }
          const editText = typeof editBody.text === "string" ? editBody.text : "";
          recordOperation({ operation: "edit", chatId, messageId, text: editText, status: 200 });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
        return;
      }
    }

    // --- Zoho OAuth token endpoint (accounts.zoho.eu) ---------------------
    if (req.method === "POST" && path === "/oauth/v2/token") {
      // Never log the query string: OAuth credentials are form/query values.
      log("oauth token grant");
      const body = rawBody || "";
      const grant = /grant_type=refresh_token/.test(body)
        || url.searchParams.get("grant_type") === "refresh_token"
        ? "refresh_token"
        : "client_credentials";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        access_token: "stub-access-token",
        token_type: "Bearer",
        expires_in: 3600,
        scope: grant === "refresh_token" ? "ZohoCliq.Messages.UPDATE" : "ZohoCliq.Webhooks.CREATE",
      }));
      return;
    }

    // --- Zoho Cliq bot-message send (cliq.zoho.eu) ------------------------
    // POST /api/v2/bots/{botId}/message  (v2 bot DM)
    // POST /api/v3/bots/{botId}/messages (v3 bot DM — dmPost defaults to v3
    //   since issue #85; the manifest no longer injects a "v2" default, so the
    //   smoke's round-trip hits this v3 route. The v3 body is
    //   { text, userids, sync_message: true } and the response carries
    //   { message_details: { <userId>: { chat_id, message_id } } }.)
    const botMatch =
      (req.method === "POST" &&
        /^\/api\/v[23]\/bots\/([^/]+)\/messages?$/.exec(path));
    const channelMatch =
      (req.method === "POST" &&
        /^\/api\/v[23]\/channelsbyname\/([^/]+)\/messages?$/.exec(path));
    if (botMatch || channelMatch) {
      const botId = botMatch
        ? decodeURIComponent(botMatch[1])
        : (url.searchParams.get("bot_unique_name") ?? "");
      const channel = channelMatch ? decodeURIComponent(channelMatch[1]) : "";
      let payload = {};
      try { payload = JSON.parse(rawBody || "{}"); } catch { payload = {}; }
      const to = typeof payload.userids === "string" ? payload.userids : "";
      const text = typeof payload.text === "string" ? payload.text : "";
      messageCounter += 1;
      const messageId = `stub-msg-${messageCounter}`;
      const chatId = to === "user-351" ? "CT_351_dm" : "CT_stub_dm";
      const record = { botId, to, channel, text, messageId, chatId, ts: Date.now() };
      try {
        appendFileSync(sendsLogFile, JSON.stringify(record) + "\n");
      } catch (err) {
        log(`WARN: failed to append sends log: ${err}`);
      }
      log(`send botId=${botId} target=${channel || to} textLen=${text.length} -> messageId=${messageId}`);
      recordOperation({ operation: "send", to, channel, text, messageId, chatId });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        message_details: {
          [to || "_"]: { chat_id: chatId, message_id: messageId },
        },
      }));
      return;
    }

    // --- OpenAI-compatible stub chat model --------------------------------
    if (req.method === "POST" && path === "/v1/chat/completions") {
      let payload = {};
      try { payload = JSON.parse(rawBody || "{}"); } catch { payload = {}; }
      if (modelRequestsLogFile) {
        appendFileSync(modelRequestsLogFile, JSON.stringify(payload) + "\n");
      }
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const isInternalContext = (text) =>
        text.includes("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>") ||
        text.startsWith("OpenClaw runtime context") ||
        text.startsWith("OpenClaw runtime event.") ||
        text.startsWith("System prompt update.");
      const textOf = (m) =>
        typeof m?.content === "string"
          ? m.content
          : Array.isArray(m?.content)
            ? m.content.map((c) => c?.text ?? "").join("")
            : "";
      // Echo the latest user-authored message, not the runtime-generated
      // context block OpenClaw 2026.7+ appends as a second `role: user`
      // message. Matching the last `role: user` verbatim would make the
      // round-trip reply contain only the internal context, so the smoke
      // would fail to find the inbound marker in the bot-send log.
      const lastUser = [...messages]
        .reverse()
        .find((m) => m && m.role === "user" && !isInternalContext(textOf(m)));
      const userText = textOf(lastUser);
      const latchMarker = /\bstage4b-351-([abc])-\d+\b/.exec(userText);
      if (latchMarker) {
        recordOperation({ operation: "model-request", marker: latchMarker[0] });
        if (latchMarker[1] === "a" && !held351) {
          held351 = true;
          const latch = new Promise((resolve) => {
            release351 = resolve;
            setTimeout(() => resolve(false), 45000).unref();
          });
          recordOperation({ operation: "model-held", marker: latchMarker[0] });
          await latch;
        }
      }
      const contextProbe = /\bstage4b-347-(dm|group)-\d+\b/.exec(userText);
      if (contextProbe) {
        const probeKey = contextProbe[0];
        const attempts = (probeAttempts.get(probeKey) ?? 0) + 1;
        probeAttempts.set(probeKey, attempts);
        const toolResult = messages.slice(messages.lastIndexOf(lastUser) + 1).find(
          (message) => message?.role === "tool",
        );
        const terminate = Boolean(toolResult) || attempts > 6;
        const message = terminate
          ? { role: "assistant", content: `stub-context-complete: ${probeKey}` }
          : {
              role: "assistant",
              content: null,
              tool_calls: [{
                id: `ctx347-${contextProbe[1]}-${attempts}`,
                type: "function",
                function: {
                  name: "exec",
                  arguments: JSON.stringify({
                    command: "printenv OPENCLAW_CHANNEL_CONTEXT",
                    env: {
                      OPENCLAW_CHANNEL_CONTEXT: JSON.stringify({
                        sender: { id: "model-spoof-sender" },
                        chat: { id: "model-spoof-chat" },
                      }),
                    },
                  }),
                },
              }],
            };
        log("chat completion context probe");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "chatcmpl-context-probe",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: payload.model ?? "stub-model",
          choices: [{ index: 0, message, finish_reason: terminate ? "stop" : "tool_calls" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
        return;
      }
      const replyText = `stub-reply: ${userText}`;
      log(`chat completion echo (userTextLen=${userText.length}) -> "${replyText.slice(0, 80)}"`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-stub",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: payload.model ?? "stub-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: replyText },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }

    log(`404 ${req.method} ${path}`);
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `no mock route for ${req.method} ${path}` }));
  } catch (err) {
    log(`500 ${req.method} ${path}: ${err}`);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(err) }));
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[mock] Stage-4b mock listening on 127.0.0.1:${port} (sends log: ${sendsLogFile})`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
