import { describe, expect, it, vi } from "vitest";
import {
  buildCliqHandlerScript,
  planCliqHandlerProvisioning,
  type CliqProvisioningReader,
} from "./bot-provisioning.js";
import {
  CLIQ_HANDLER_SCHEMA_FIELD,
  CLIQ_HANDLER_SCHEMA_VERSION,
} from "./handler-schema.js";
import { parseCliqReplyToContext } from "./inbound-quote.js";

const URL_OK = "https://cliq.example.com/cliq/webhook";
const SECRET = "config-secret";

function script(
  secret = SECRET,
  url = URL_OK,
  extra = `payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "${CLIQ_HANDLER_SCHEMA_VERSION}");\npayload.put("eventId", eventId);\npayload.put("message_details", message_details);\npayload.put("data", data);\npayload.put("time", data.get("time"));\nresponse.put("eventId", eventId);\npayload.put("attachments", attachments);\nfiles  : requestFiles\npayloadPart.put("paramName", "payload");\ndelivery = invokeUrl [url: webhookUrl type: POST body: payload headers: headers detailed: true];\nif (delivery.get("responseCode") < 200 || delivery.get("responseCode") > 299)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}\ntry\n{\n}\ncatch (e)\n{\n    response = Map();\n    response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");\n}`,
): string {
  return `webhookUrl = "${url}";\nwebhookSecret = "${secret}";\npayload = Map();\n${extra}`;
}

function reader(overrides: Partial<CliqProvisioningReader> = {}): CliqProvisioningReader {
  return {
    listBots: vi.fn(async () => [{ id: "b-464329000000074001", unique_name: "franzi" }]),
    readHandlerScript: vi.fn(async () => ({ script: script() })),
    ...overrides,
  };
}

function plan(params: {
  reader?: CliqProvisioningReader;
  secret?: string;
  url?: string;
} = {}) {
  return planCliqHandlerProvisioning({
    account: { botId: "franzi", webhookSecret: params.secret ?? SECRET },
    publicWebhookUrl: params.url ?? URL_OK,
    reader: params.reader ?? reader(),
  });
}

describe("buildCliqHandlerScript", () => {
  it("passes the Deluge Map directly on the text-only Message-handler path", () => {
    const body = buildCliqHandlerScript({
      handlerType: "message_handler",
      webhookUrl: URL_OK,
      webhookSecret: SECRET,
    });
    expect(body).toContain('payload.put("handler", "message")');
    expect(body).toContain(`payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "${CLIQ_HANDLER_SCHEMA_VERSION}");`);
    expect(body).toContain("attachments");
    expect(body).toContain("attachment.getFileName()");
    expect(body).toContain("files  : requestFiles");
    expect(body).toContain("body   : payload");
    expect(body).not.toContain("body   : payload.toString()");
    // v5: the multipart branch sends one flat scalar stringPart per payload
    // field instead of one ambiguous payload.toString() map literal.
    expect(body).toContain('partHandler.put("paramName", "handler")');
    expect(body).toContain('partSchema.put("paramName", "handlerSchema")');
    expect(body).toContain('partMessage.put("paramName", "message")');
    expect(body).toContain('partMessage.put("content", "" + message)');
    expect(body).toContain('partUserId.put("paramName", "userId")');
    expect(body).toContain('partUserId.put("content", "" + user.get("id"))');
    expect(body).toContain('partChatId.put("paramName", "chatId")');
    expect(body).not.toContain("payload.toString()");
    expect(body).toContain('headers.put("Content-Type", "application/json")');
    expect(body).not.toContain("parameters");
    expect(body).toContain('eventId = zoho.currenttime.toString("yyyyMMddHHmmss") + "-" + randomNumber(100000,999999) + randomNumber(100000,999999)');
    expect(body).toContain('payload.put("eventId", eventId)');
    const eventIdLine = body.indexOf('payload.put("eventId"');
    const invokeUrl = body.indexOf("invokeUrl");
    expect(eventIdLine).toBeGreaterThan(-1);
    expect(invokeUrl).toBeGreaterThan(eventIdLine);
  });

  it.each(["mention_handler", "welcome_handler"] as const)(
    "passes the Deluge Map directly on the %s raw-body path",
    (handlerType) => {
      const body = buildCliqHandlerScript({
        handlerType,
        webhookUrl: URL_OK,
        webhookSecret: SECRET,
      });
      expect(body).toContain("body   : payload");
      expect(body).not.toContain("body   : payload.toString()");
    },
  );

  describe("correlated execution output (issue #231)", () => {
    const handlerTypes = [
      "message_handler",
      "mention_handler",
      "welcome_handler",
    ] as const;

    it.each(handlerTypes)("%s returns its eventId instead of a bare {}", (handlerType) => {
      const body = buildCliqHandlerScript({
        handlerType,
        webhookUrl: URL_OK,
        webhookSecret: SECRET,
      });
      // Without the echo every Zoho execution row reads `output: "{}"`, so a
      // delivered message and a handler that returned before `invokeUrl` are
      // indistinguishable in the only log Zoho exposes.
      expect(body).toContain('response.put("eventId", eventId);');
      const responseMap = body.indexOf("response = Map();");
      const echo = body.indexOf('response.put("eventId"');
      const ret = body.indexOf("return response;");
      expect(responseMap).toBeGreaterThan(-1);
      expect(echo).toBeGreaterThan(responseMap);
      expect(ret).toBeGreaterThan(echo);
    });

    it.each(handlerTypes)(
      "%s returns the eventId without echoing a message or secret",
      (handlerType) => {
        const body = buildCliqHandlerScript({ handlerType, webhookUrl: URL_OK, webhookSecret: SECRET });
        expect(body).toContain('response.put("eventId", eventId);');
        expect(body).not.toContain('response.put("message"');
        expect(body).not.toContain('response.put("secret"');
        const expectedFallback = handlerType !== "welcome_handler";
        expect(body.includes('response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");')).toBe(expectedFallback);
      },
    );

    it("keeps the Welcome handler fire-and-forget while Message/Mention capture delivery status", () => {
      for (const handlerType of handlerTypes) {
        const body = buildCliqHandlerScript({ handlerType, webhookUrl: URL_OK, webhookSecret: SECRET });
        expect(body).toContain("eventId = zoho.currenttime");
        if (handlerType === "welcome_handler") {
          expect(body).not.toMatch(/=\s*invokeUrl/);
        } else {
          expect(body).toContain("delivery = invokeUrl");
          expect(body).toContain("detailed: true");
        }
      }
    });
  });

  describe("handler response isolation (issue #393)", () => {
    it.each(["message_handler", "mention_handler"] as const)(
      "%s never forwards the webhook HTTP body or user text into the returned response map",
      (handlerType) => {
        const body = buildCliqHandlerScript({
          handlerType,
          webhookUrl: URL_OK,
          webhookSecret: SECRET,
        });
        // On 2xx, the response map holds only eventId (no message/text/reply_to/card).
        const preTry = body.slice(0, body.indexOf("try\n{"));
        const preTryPuts = [...preTry.matchAll(/response\.put\("([^"]+)"/g)].map((m) => m[1]);
        expect(preTryPuts).toEqual(["eventId"]);

        // The Deluge script inspects only delivery.get("responseCode") — never
        // responseText or any HTTP body returned by /cliq/webhook.
        expect(body).not.toMatch(/delivery\.get\("(?!responseCode")/);
        expect(body).not.toMatch(/response\.put\([^)]*\bdelivery\b/);

        // Every response.put across the entire script is either eventId or the
        // fixed content-free fallback text referencing eventId.
        const allPuts = [...body.matchAll(/response\.put\("([^"]+)",\s*([^;]+)\);/g)];
        for (const [, key, valueExpr] of allPuts) {
          if (key === "eventId") {
            expect(valueExpr).toBe("eventId");
          } else {
            expect(key).toBe("text");
            expect(valueExpr).toBe(
              '"Your message could not be processed (Ref " + eventId + "). Please send it again."',
            );
          }
        }
      },
    );

    it.each(["participation_handler", "welcome_handler"] as const)(
      "%s returns only eventId and never echoes message or delivery",
      (handlerType) => {
        const body = buildCliqHandlerScript({
          handlerType,
          webhookUrl: URL_OK,
          webhookSecret: SECRET,
        });
        const allPuts = [...body.matchAll(/response\.put\("([^"]+)",\s*([^;]+)\);/g)];
        expect(allPuts.map((m) => m[1])).toEqual(["eventId"]);
        expect(allPuts[0]?.[2]).toBe("eventId");
      },
    );
  });

  it("puts the static v3 schema marker in every generated handler without a new Deluge variable (#228)", () => {
    for (const handlerType of ["message_handler", "mention_handler", "welcome_handler"] as const) {
      const body = buildCliqHandlerScript({
        handlerType,
        webhookUrl: URL_OK,
        webhookSecret: SECRET,
      });
      expect(body).toContain(`payload.put("${CLIQ_HANDLER_SCHEMA_FIELD}", "${CLIQ_HANDLER_SCHEMA_VERSION}");`);
      expect(body).not.toMatch(/handlerSchema\s*=/);
    }
  });

  it("keeps failure visibility deterministic for every delivery status", () => {
    const statuses = [200, 204, 400, 401, 405, 413, 500, 503];
    for (const handlerType of ["message_handler", "mention_handler"] as const) {
      const body = buildCliqHandlerScript({
        handlerType,
        webhookUrl: URL_OK,
        webhookSecret: SECRET,
      });
      expect(body.match(/delivery = invokeUrl/g)).toHaveLength(handlerType === "message_handler" ? 2 : 1);
      expect(body.match(/\btry\b/g)).toHaveLength(1);
      expect(body.match(/\bcatch \(e\)/g)).toHaveLength(1);
      const fallback = 'response.put("text", "Your message could not be processed (Ref " + eventId + "). Please send it again.");';
      expect(body.split(fallback)).toHaveLength((handlerType === "message_handler" ? 2 : 1) + 2);
      // Zoho silently discards text if eventId is another key in the same
      // response map. Success keeps its log-only eventId, failure replaces the
      // map and includes the reference only in the visible generic text.
      expect(body.match(/response = Map\(\);\s*response\.put\("text", "Your message could not be processed \(Ref " \+ eventId \+ "\)\. Please send it again\."\);/g))
        .toHaveLength(handlerType === "message_handler" ? 3 : 2);
      expect(body).toMatch(/response = Map\(\);\s*response\.put\("eventId", eventId\);\s*try/);
      const predicate = body.match(/if \(delivery\.get\("responseCode"\) < 200 \|\| delivery\.get\("responseCode"\) > 299\)/g) ?? [];
      expect(predicate).toHaveLength(handlerType === "message_handler" ? 2 : 1);
      for (const status of statuses) {
        const visible = status < 200 || status > 299;
        expect(visible).toBe(![200, 204].includes(status));
      }
      expect(body).not.toContain("responseText");
      if (handlerType === "mention_handler") expect(body).not.toContain("attachments");
    }
  });

  it("omits attachments from the mention handler, which Zoho does not provide", () => {
    const body = buildCliqHandlerScript({
      handlerType: "mention_handler",
      webhookUrl: URL_OK,
      webhookSecret: SECRET,
    });
    expect(body).toContain('payload.put("handler", "mention")');
    expect(body).not.toContain("attachments");
    expect(body).not.toContain("requestFiles");
    expect(body).toContain('payload.put("eventId"');
  });

  it("never produces byte-identical message and mention scripts", () => {
    const message = buildCliqHandlerScript({
      handlerType: "message_handler",
      webhookUrl: URL_OK,
      webhookSecret: SECRET,
    });
    const mention = buildCliqHandlerScript({
      handlerType: "mention_handler",
      webhookUrl: URL_OK,
      webhookSecret: SECRET,
    });
    expect(message).not.toBe(mention);
  });

  it("emits a welcome handler that forwards the newuser flag", () => {
    const body = buildCliqHandlerScript({
      handlerType: "welcome_handler",
      webhookUrl: URL_OK,
      webhookSecret: SECRET,
    });
    expect(body).toContain('payload.put("handler", "welcome")');
    expect(body).toContain("newuser");
    expect(body).not.toContain("attachments");
    expect(body).toContain('payload.put("eventId"');
  });

  describe("reply context without a proven handler-side source (issues #230 and #339)", () => {
    const handlerTypes = [
      "message_handler",
      "mention_handler",
      "participation_handler",
      "welcome_handler",
    ] as const;

    it.each(handlerTypes)("%s does not reference unverified reply symbols", (handlerType) => {
      const body = buildCliqHandlerScript({ handlerType, webhookUrl: URL_OK, webhookSecret: SECRET });
      expect(body).not.toMatch(/\b(?:reply_to|replied_to|repliedTo|parent|parent_message|quoted|quoted_message|reply_to_message)\b/);
    });

    it.each(handlerTypes)("%s sends only to the authenticated webhook", (handlerType) => {
      const body = buildCliqHandlerScript({ handlerType, webhookUrl: URL_OK, webhookSecret: SECRET });
      const calls = [...body.matchAll(/\binvokeUrl\s*\[([\s\S]*?)\]\s*;/g)].map((match) => match[1]);
      expect(calls).toHaveLength(handlerType === "message_handler" ? 2 : 1);
      for (const call of calls) {
        expect(call).toMatch(/\burl\s*:\s*webhookUrl\b/);
        expect(call).toMatch(/\btype\s*:\s*POST\b/);
        expect(call).toMatch(/headers\s*:\s*(?:headers|\{"x-cliq-webhook-secret":webhookSecret\})/);
        expect(call).not.toMatch(/\bconnection\s*:/);
      }
      expect(body).not.toMatch(/\b(?:Authorization|Bearer|accessToken|refreshToken|clientSecret)\b/i);
      expect(body).not.toMatch(/response\.put\("(?:message|parent|quoted|webhookSecret)"/);
    });

    it.each(["message_handler", "mention_handler"] as const)(
      "%s forwards the existing message argument without projecting a parent",
      (handlerType) => {
        const body = buildCliqHandlerScript({ handlerType, webhookUrl: URL_OK, webhookSecret: SECRET });
        expect(body).toContain('payload.put("message", message);');
        expect(body).toContain("body   : payload");
        if (handlerType === "message_handler") {
          expect(body).toContain('partMessage.put("content", "" + message);');
        }
      },
    );

    it("forwards the participation message value without projecting its fields", () => {
      const body = buildCliqHandlerScript({
        handlerType: "participation_handler",
        webhookUrl: URL_OK,
        webhookSecret: SECRET,
      });
      expect(body).toContain('payload.put("message", data.get("message"));');
      expect(body).toContain("body   : payload");
    });

    it("keeps parser compatibility intact when a custom handler forwards parent metadata", () => {
      const parsedFromCustomMap = parseCliqReplyToContext({
        message: {
          text: "custom reply",
          replied_to: { id: "p-1", content: "quoted text", sender: { id: "u-9", name: "Alice" } },
        },
      });
      expect(parsedFromCustomMap).toEqual({
        messageId: "p-1",
        text: "quoted text",
        senderId: "u-9",
        senderName: "Alice",
      });
    });
  });
});

describe("planCliqHandlerProvisioning — read-only", () => {
  it("reports no changes when both handlers already carry the configured URL and secret", async () => {
    const result = await plan();
    expect(result.status).toBe("in_sync");
    expect(result.botId).toBe("b-464329000000074001");
    expect(result.items.map((item) => item.action)).toEqual(["none", "none", "none"]);
  });

  it("plans a Message Handler repair when attachments are serialized but not forwarded as files", async () => {
    const legacyMessage = script().replace(
      '\nfiles  : requestFiles\npayloadPart.put("paramName", "payload");',
      "",
    );
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async (type: string) => ({
          script: type === "message_handler" ? legacyMessage : script(),
        })),
      }),
    });
    expect(result.status).toBe("conflict");
    expect(result.items[0]).toMatchObject({
      type: "message_handler",
      action: "repair",
      conflict: "stale_script",
      requiresConfirmation: true,
    });
    expect(result.items[0]?.reason).toMatch(/multipart files|voice\/file bytes/i);
    expect(result.items[1]?.action).toBe("none");
  });

  it("plans a confirmed repair for a handler that does not echo its eventId (issue #231)", async () => {
    // A handler from before #231: it forwards the eventId but still returns a
    // bare map, so its Zoho execution rows stay "{}".
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          script: script(SECRET, URL_OK, 'payload.put("eventId", eventId);'),
        })),
      }),
    });
    expect(result.status).toBe("conflict");
    for (const item of result.items) {
      expect(item.action).toBe("repair");
      expect(item.conflict).toBe("stale_script");
      expect(item.requiresConfirmation).toBe(true);
      expect(item.reason).toMatch(/does not return its eventId/i);
    }
    // The reason must stay free of secret material.
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("plans a confirmed repair for an otherwise-current handler that lacks the schema marker (#228)", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          script: script(
            SECRET,
            URL_OK,
            'payload.put("eventId", eventId);\nresponse.put("eventId", eventId);',
          ),
        })),
      }),
    });
    expect(result.status).toBe("conflict");
    for (const item of result.items) {
      expect(item.action).toBe("repair");
      expect(item.conflict).toBe("stale_script");
      expect(item.requiresConfirmation).toBe(true);
      expect(item.reason).toMatch(new RegExp(`handlerSchema ${CLIQ_HANDLER_SCHEMA_VERSION}`, "i"));
      expect(item.reason).toMatch(/restart does not update/i);
    }
  });

  it("plans a confirmed repair for an unsupported schema version (#228)", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          script: script(
            SECRET,
            URL_OK,
            'payload.put("handlerSchema", "v999");\npayload.put("eventId", eventId);\nresponse.put("eventId", eventId);',
          ),
        })),
      }),
    });
    expect(result.status).toBe("conflict");
    expect(result.items[0]?.conflict).toBe("stale_script");
    expect(result.items[0]?.reason).toContain("handlerSchema v999");
  });

  it("plans a confirmed repair for a legacy handler with no eventId (issue #196)", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({ script: script(SECRET, URL_OK, "") })),
      }),
    });
    expect(result.status).toBe("conflict");
    for (const item of result.items) {
      expect(item.action).toBe("repair");
      expect(item.conflict).toBe("stale_script");
      expect(item.requiresConfirmation).toBe(true);
      expect(item.reason).toContain("eventId");
    }
  });

  it("plans a create for a handler Zoho does not have yet", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async (type: string) =>
          type === "mention_handler"
            ? { error: "Zoho answered HTTP 404" }
            : { script: script() },
        ),
      }),
    });
    expect(result.status).toBe("changes_required");
    const mention = result.items.find((item) => item.type === "mention_handler")!;
    expect(mention.action).toBe("create");
    expect(mention.requiresConfirmation).toBe(true);
  });

  it("treats a matching URL with a diverging secret as a first-class conflict, not 'already configured'", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({ script: script("stale-host-secret", URL_OK) })),
      }),
    });
    expect(result.status).toBe("conflict");
    for (const item of result.items) {
      expect(item.action).toBe("repair");
      expect(item.conflict).toBe("secret_mismatch");
      expect(item.requiresConfirmation).toBe(true);
      expect(item.reason).toMatch(/secret/i);
    }
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("stale-host-secret");
    expect(serialized).not.toContain(SECRET);
  });

  it("reports a diverging webhook URL as its own conflict", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          script: script(SECRET, "https://old-host.example.com/cliq/webhook"),
        })),
      }),
    });
    expect(result.status).toBe("conflict");
    expect(result.items[0].conflict).toBe("url_mismatch");
  });

  it("never plans a silent overwrite of an unrecognised hand-written handler", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          script: "secret = zoho.vault.get(\"cliq\");\ninvokeUrl[];",
        })),
      }),
    });
    expect(result.status).toBe("conflict");
    expect(result.items[0].conflict).toBe("unrecognised_script");
    expect(result.items[0].requiresConfirmation).toBe(true);
  });

  it("plans creation for Zoho's HTTP 400 execution_handler_not_found code", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          error: "Zoho answered HTTP 400",
          errorCode: "execution_handler_not_found",
        })),
      }),
    });
    expect(result.status).toBe("changes_required");
    expect(result.items[0].action).toBe("create");
    expect(result.items[0].conflict).toBe("missing");
  });

  it("does not treat an unrelated HTTP 400 as an absent handler", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          error: "Zoho answered HTTP 400",
          errorCode: "request_url_invalid",
        })),
      }),
    });
    expect(result.status).toBe("blocked");
    expect(result.items[0].action).toBe("blocked");
    expect(result.items[0].conflict).toBe("unreadable");
  });

  it("blocks instead of guessing when the handler cannot be read at all", async () => {
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({
          error: "Zoho refused the read with HTTP 403",
        })),
      }),
    });
    expect(result.status).toBe("blocked");
    expect(result.items[0].action).toBe("blocked");
    expect(result.items[0].conflict).toBe("unreadable");
  });

  it("blocks when the configured bot cannot be resolved to an internal id", async () => {
    const result = await plan({ reader: reader({ listBots: vi.fn(async () => []) }) });
    expect(result.status).toBe("blocked");
    expect(result.botId).toBeUndefined();
    expect(result.evidence.join(" ")).toMatch(/unique name/i);
  });

  it("blocks when no webhook secret or public URL is configured rather than writing an empty one", async () => {
    const noSecret = await plan({ secret: "" });
    expect(noSecret.status).toBe("blocked");
    const noUrl = await plan({ url: "" });
    expect(noUrl.status).toBe("blocked");
  });

  it("never reads a handler with the configured unique name instead of the internal id", async () => {
    const readHandlerScript = vi.fn(
      async (_type: string, _botId?: string) => ({ script: script() }),
    );
    await plan({ reader: reader({ readHandlerScript }) });
    for (const call of readHandlerScript.mock.calls) {
      expect(call[1]).toBe("b-464329000000074001");
    }
  });

  it("keeps handler bodies, secrets, and tokens out of the plan evidence", async () => {
    const leaked = 'webhookSecret = "live-secret"; access_token = "tok-123";';
    const result = await plan({
      reader: reader({
        readHandlerScript: vi.fn(async () => ({ script: leaked })),
      }),
    });
    const serialized = JSON.stringify(result);    expect(serialized).not.toContain("live-secret");
    expect(serialized).not.toContain("tok-123");
    expect(serialized).not.toContain(leaked);
  });
});

describe("planCliqHandlerProvisioning — optional welcome handler", () => {
  it("ignores the welcome handler unless it is explicitly requested", async () => {
    const result = await planCliqHandlerProvisioning({
      account: { botId: "franzi", webhookSecret: SECRET },
      publicWebhookUrl: URL_OK,
      reader: reader(),
    });
    expect(result.items.map((item) => item.type)).toEqual([
      "message_handler",
      "mention_handler",
      "participation_handler",
    ]);
  });

  it("plans the welcome handler when the greeting is opted in", async () => {
    const result = await planCliqHandlerProvisioning({
      account: { botId: "franzi", webhookSecret: SECRET },
      publicWebhookUrl: URL_OK,
      includeWelcome: true,
      reader: reader({
        readHandlerScript: vi.fn(async (type: string) =>
          type === "welcome_handler"
            ? { error: "Zoho answered HTTP 404" }
            : { script: script() },
        ),
      }),
    });
    const welcome = result.items.find((item) => item.type === "welcome_handler")!;
    expect(welcome.action).toBe("create");
    expect(result.status).toBe("changes_required");
  });
});
