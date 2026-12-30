import { describe, it, expect, vi } from "vitest";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  cliqMessageActions,
  describeCliqMessageTool,
  resolveCliqActions,
  resolveChatIdForAction,
  resolveSendButtons,
  CLIQ_ACTIONS_ALL,
  CLIQ_MESSAGE_CAPABILITIES,
  type CliqClientLike,
} from "./message-actions.js";
import type { ResolvedCliqAccount } from "./client.js";
import { DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES } from "./media-limits.js";

function makeAccount(
  overrides: Partial<ResolvedCliqAccount> = {},
): ResolvedCliqAccount {
  return {
    accountId: null,
    clientId: "id",
    clientSecret: "secret",
    botId: "bot",
    allowFrom: [],
    dmPolicy: undefined,
    ackPolicy: "after_dispatch",
    selfSenderIds: [],
    blockStreaming: false,
    streaming: { mode: "off", progress: {} },
    thinking: { mode: "off", text: "💭 …" },
    welcome: { enabled: false, text: "", textRejoin: "" },
    pairing: { notifyOwnerTarget: null, approveLabel: "Approve", denyLabel: "Deny", approvalTitle: "🔐 Pairing request", approvedOwnerText: "✅ Approved.", deniedOwnerText: "🚫 Denied." },
    ...overrides,
  };
}

function makeCfg(account: Partial<ResolvedCliqAccount>): OpenClawConfig {
  return {
    channels: {
      cliq: {
        clientId: account.clientId ?? "id",
        clientSecret: account.clientSecret ?? "secret",
        botId: account.botId ?? "bot",
        ...(account.refreshToken ? { refreshToken: account.refreshToken } : {}),
      },
    },
  } as unknown as OpenClawConfig;
}

interface FakeClient {
  sends: { to: string; text: string; isDm?: boolean }[];
  medias: { to: string; text?: string; isDm?: boolean; fileName: string; mimeType?: string; bytes: number }[];
  cards: { to: string; text?: string; isDm?: boolean; buttons?: unknown[]; theme?: string; pollOptions?: string[]; slides?: unknown[]; thumbnail?: string; sections?: unknown[] }[];
  edits: { chatId: string; messageId: string; text: string }[];
  deletes: { chatId: string; messageId: string }[];
  reads: {
    chatId: string;
    limit?: number;
    fromTimeMs?: number;
    toTimeMs?: number;
    strictResponse?: boolean;
  }[];
  reacts: { chatId: string; messageId: string; emoji: string; op: "add" | "remove" }[];
  chatIdResolves: string[];
  sendMessage: CliqClientLike["sendMessage"];
  sendMediaMessage: CliqClientLike["sendMediaMessage"];
  sendCard: CliqClientLike["sendCard"];
  editMessage: CliqClientLike["editMessage"];
  deleteMessage: CliqClientLike["deleteMessage"];
  listChatMessages: CliqClientLike["listChatMessages"];
  resolveChannelChatId: CliqClientLike["resolveChannelChatId"];
  addMessageReaction: CliqClientLike["addMessageReaction"];
  removeMessageReaction: CliqClientLike["removeMessageReaction"];
}

function makeFakeClient(opts: {
  chatIdFor?: string;
  deleteOk?: boolean;
  reactOk?: boolean;
  messages?: { messageId: string; chatId: string; text?: string }[];
  mediaSendError?: Error;
} = {}): FakeClient {
  const sends: FakeClient["sends"] = [];
  const medias: FakeClient["medias"] = [];
  const cards: FakeClient["cards"] = [];
  const edits: FakeClient["edits"] = [];
  const deletes: FakeClient["deletes"] = [];
  const reads: FakeClient["reads"] = [];
  const reacts: FakeClient["reacts"] = [];
  const chatIdResolves: string[] = [];
  const reactOk = opts.reactOk ?? true;
  return {
    sends,
    medias,
    cards,
    edits,
    deletes,
    reads,
    reacts,
    chatIdResolves,
    sendMessage: vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
      sends.push(o);
      return { messageId: "m-sent", chatId: o.isDm ? "dm-chat" : undefined };
    }),
    sendMediaMessage: vi.fn(
      async (o: {
        to: string;
        text?: string;
        isDm?: boolean;
        attachment: { bytes: Uint8Array; fileName: string; mimeType?: string };
      }) => {
        if (opts.mediaSendError) throw opts.mediaSendError;
        medias.push({
          to: o.to,
          text: o.text,
          isDm: o.isDm,
          fileName: o.attachment.fileName,
          mimeType: o.attachment.mimeType,
          bytes: o.attachment.bytes.byteLength,
        });
        return { messageId: "m-media", chatId: o.isDm ? "dm-chat" : undefined };
      },
    ),
    sendCard: vi.fn(async (o: { to: string; text?: string; isDm?: boolean; buttons?: unknown[]; theme?: string; pollOptions?: string[]; slides?: unknown[]; thumbnail?: string; sections?: unknown[] }) => {
      cards.push(o);
      return { messageId: "m-card", chatId: o.isDm ? "dm-chat" : undefined };
    }),
    editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => {
      edits.push(o);
      return { messageId: o.messageId, chatId: o.chatId };
    }),
    deleteMessage: vi.fn(async (o: { chatId: string; messageId: string }) => {
      deletes.push(o);
      return opts.deleteOk ?? true;
    }),
    listChatMessages: vi.fn(async (
      chatId: string,
      o?: { limit?: number; fromTimeMs?: number; toTimeMs?: number; strictResponse?: boolean },
    ) => {
      reads.push({
        chatId,
        limit: o?.limit,
        ...(o?.fromTimeMs !== undefined ? { fromTimeMs: o.fromTimeMs } : {}),
        ...(o?.toTimeMs !== undefined ? { toTimeMs: o.toTimeMs } : {}),
        ...(o?.strictResponse !== undefined ? { strictResponse: o.strictResponse } : {}),
      });
      return opts.messages ?? [];
    }),
    resolveChannelChatId: vi.fn(async (name: string) => {
      chatIdResolves.push(name);
      return opts.chatIdFor ?? "CT_resolved";
    }),
    addMessageReaction: vi.fn(async (o: { chatId: string; messageId: string; emoji: string }) => {
      reacts.push({ ...o, op: "add" });
      return reactOk;
    }),
    removeMessageReaction: vi.fn(async (o: { chatId: string; messageId: string; emoji: string }) => {
      reacts.push({ ...o, op: "remove" });
      return reactOk;
    }),
  };
}

describe("cliqMessageActions.describeMessageTool", () => {
  it("returns null when the channel is unconfigured", () => {
    const cfg = { channels: {} } as unknown as OpenClawConfig;
    expect(describeCliqMessageTool({ cfg })).toBeNull();
  });

  it("exposes only `send` when no refresh token is configured (DM-only setup)", () => {
    const cfg = makeCfg(makeAccount({ refreshToken: undefined }));
    const discovery = describeCliqMessageTool({ cfg });
    expect(discovery).not.toBeNull();
    expect(discovery!.actions).toEqual(["send"]);
  });

  it("exposes send/edit/delete/read when a refresh token is configured", () => {
    const cfg = makeCfg(makeAccount({ refreshToken: "rt" }));
    const discovery = describeCliqMessageTool({ cfg });
    expect(discovery!.actions?.slice().sort()).toEqual(
      ["send", "edit", "delete", "read", "react"].slice().sort(),
    );
  });

  it("supportsAction returns true for the canonical Cliq action set", () => {
    for (const a of CLIQ_ACTIONS_ALL) {
      expect(cliqMessageActions.supportsAction!({ action: a })).toBe(true);
    }
    expect(cliqMessageActions.supportsAction!({ action: "pin" })).toBe(false);
  });

  it("resolveExecutionMode is always local", () => {
    expect(cliqMessageActions.resolveExecutionMode!({ action: "send" })).toBe("local");
  });

  it("advertises the portable `presentation` capability", () => {
    const cfg = makeCfg(makeAccount({}));
    const discovery = describeCliqMessageTool({ cfg });
    expect(discovery!.capabilities).toEqual([...CLIQ_MESSAGE_CAPABILITIES]);
    expect(discovery!.capabilities).toContain("presentation");
  });

  it("advertises bounded time filters and the chat id only for a configured read action", () => {
    const configured = describeCliqMessageTool({ cfg: makeCfg(makeAccount({ refreshToken: "rt" })) });
    const schema = configured?.schema;
    expect(Array.isArray(schema)).toBe(false);
    if (!schema || Array.isArray(schema)) throw new Error("expected history schema");
    expect(schema.actions).toEqual(["read"]);
    expect(schema.visibility).toBe("current-channel");
    expect(schema.properties.chatId).toMatchObject({ type: "string" });
    expect(schema.properties.fromTimeMs).toMatchObject({ type: "integer", minimum: 0 });
    expect(schema.properties.toTimeMs).toMatchObject({ type: "integer", minimum: 0 });
    expect(describeCliqMessageTool({ cfg: makeCfg(makeAccount()) })?.schema).toBeNull();
  });
});

describe("resolveCliqActions", () => {
  it("send only without refresh token", () => {
    expect(resolveCliqActions(makeAccount({ refreshToken: undefined }))).toEqual(["send"]);
  });

  it("full set with refresh token", () => {
    const out = resolveCliqActions(makeAccount({ refreshToken: "rt" }));
    expect(out).toContain("send");
    expect(out).toContain("edit");
    expect(out).toContain("delete");
    expect(out).toContain("read");
    expect(out).toContain("react");
  });
});

describe("resolveChatIdForAction", () => {
  it("explicit chatId param wins", async () => {
    const client = makeFakeClient();
    const id = await resolveChatIdForAction(client, {
      chatId: "CT_explicit",
      to: "cliq:channel:general",
    });
    expect(id).toBe("CT_explicit");
    expect(client.chatIdResolves).toHaveLength(0);
  });

  it("cliq:channel:<name> resolves via resolveChannelChatId", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan" });
    const id = await resolveChatIdForAction(client, { to: "cliq:channel:general" });
    expect(id).toBe("CT_chan");
    expect(client.chatIdResolves).toEqual(["general"]);
  });

  it("cliq:user:<id> (DM) cannot be resolved → undefined", async () => {
    const client = makeFakeClient();
    const id = await resolveChatIdForAction(client, { to: "cliq:user:u-1" });
    expect(id).toBeUndefined();
    expect(client.chatIdResolves).toHaveLength(0);
  });

  it("bare `to` is treated as a channel unique name", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_bare" });
    const id = await resolveChatIdForAction(client, { to: "dev-team" });
    expect(id).toBe("CT_bare");
  });

  it("missing `to` and `chatId` returns undefined", async () => {
    const client = makeFakeClient();
    const id = await resolveChatIdForAction(client, {});
    expect(id).toBeUndefined();
  });
});

describe("cliqMessageActions.handleAction", () => {
  function buildCtx(params: Record<string, unknown>, account: ResolvedCliqAccount) {
    return {
      channel: "cliq" as const,
      action: "send" as const,
      cfg: makeCfg(account),
      params,
      accountId: null,
    };
  }

  it("returns a failure result when the channel is unconfigured", async () => {
    const result = await cliqMessageActions.handleAction!({
      channel: "cliq",
      action: "send",
      cfg: { channels: {} } as unknown as OpenClawConfig,
      params: { to: "cliq:channel:general", message: "hi" },
      accountId: null,
    });
    expect(result.details).toMatchObject({ status: "failed" });
    expect(result.content[0]).toMatchObject({ type: "text" });
  });

  it("send: dispatches a channel post via sendMessage", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan" });
    const account = makeAccount({});
    // Inject the fake client by patching resolveCliqClient via the module
    // registry singleton.
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          { to: "cliq:channel:general", message: "**hello**" },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ action: "send", to: "cliq:channel:general", messageId: "m-sent" });
      expect(client.sends).toHaveLength(1);
      // Markdown conversion: **bold** → *bold* (Cliq native)
      expect(client.sends[0].text).toBe("*hello*");
      expect(client.sends[0].isDm).toBe(false);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `buttons` param: dispatches a card via sendCard (no plain send)", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan" });
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:user:u-1",
            message: "Pick one",
            buttons: [
              { label: "Open", url: "https://example.com" },
              { label: "Confirm", value: "yes" },
            ],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({
        action: "send",
        messageId: "m-card",
        buttons: 2,
      });
      expect(client.cards).toHaveLength(1);
      expect(client.sends).toHaveLength(0);
      const card = client.cards[0];
      expect(card.to).toBe("u-1");
      expect(card.isDm).toBe(true);
      // Markdown conversion applies to the body text.
      expect(card.text).toBe("Pick one");
      expect(card.buttons).toHaveLength(2);
      expect(card.buttons![0]).toMatchObject({ action: "openurl", url: "https://example.com" });
      expect(card.buttons![1]).toMatchObject({ action: "invoke", data: "yes" });
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with theme=poll + pollOptions dispatches a poll card (no plain send)", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:channel:dev-team",
            message: "Which feature should we prioritize?",
            theme: "poll",
            pollOptions: ["OAuth 2.0", "Dark mode", "Push notifications"],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({
        action: "send",
        messageId: "m-card",
        theme: "poll",
        pollOptions: 3,
      });
      expect(client.cards).toHaveLength(1);
      expect(client.sends).toHaveLength(0);
      const card = client.cards[0];
      expect(card.to).toBe("dev-team");
      expect(card.isDm).toBe(false);
      expect(card.theme).toBe("poll");
      expect(card.pollOptions).toEqual([
        "OAuth 2.0",
        "Dark mode",
        "Push notifications",
      ]);
      // A poll carries no action buttons.
      expect(card.buttons).toEqual([]);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `slides` param: dispatches a card via sendCard carrying the slides (no plain send)", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:channel:dev-team",
            message: "Sprint summary",
            slides: [
              {
                type: "table",
                title: "Bugs",
                headers: ["ID", "Priority"],
                rows: [
                  { ID: "TKT-1", Priority: "Critical" },
                  { ID: "TKT-2", Priority: "Low" },
                ],
              },
              { type: "list", items: ["one", "two"] },
              { type: "images", urls: ["http://insecure.com/x.png"] },
            ],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({
        action: "send",
        messageId: "m-card",
        buttons: 0,
      });
      expect(client.cards).toHaveLength(1);
      expect(client.sends).toHaveLength(0);
      const card = client.cards[0];
      expect(card.to).toBe("dev-team");
      expect(card.isDm).toBe(false);
      expect(card.slides).toHaveLength(3);
      // The third slide (non-HTTPS images) survives parsing; the renderer
      // drops it later. The agent tool path only parses + forwards.
      expect((card.slides as Array<{ type: string }>)[0].type).toBe("table");
      expect((card.slides as Array<{ type: string }>)[1].type).toBe("list");
      expect((card.slides as Array<{ type: string }>)[2].type).toBe("images");
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with only `slides` (no message/buttons) dispatches a slides-only card", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:user:u-1",
            slides: [{ type: "list", items: ["a", "b"] }],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ action: "send", messageId: "m-card" });
      expect(client.cards).toHaveLength(1);
      expect(client.sends).toHaveLength(0);
      expect(client.cards[0].slides).toHaveLength(1);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `thumbnail` + `sections` params: forwards them to sendCard", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:channel:dev-team",
            message: "Ticket #1",
            thumbnail: "https://example.com/t.png",
            sections: [
              {
                title: "Details",
                fields: [
                  { title: "Priority", value: "High" },
                  { title: "Owner", value: "olivia" },
                ],
              },
            ],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({
        action: "send",
        messageId: "m-card",
        buttons: 0,
      });
      expect(client.cards).toHaveLength(1);
      const card = client.cards[0];
      expect(card.to).toBe("dev-team");
      expect(card.thumbnail).toBe("https://example.com/t.png");
      expect(card.sections).toEqual([
        {
          title: "Details",
          fields: [
            { title: "Priority", value: "High" },
            { title: "Owner", value: "olivia" },
          ],
        },
      ]);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with only `sections` (no message/buttons/slides) dispatches a card", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:channel:dev-team",
            sections: [{ fields: [{ title: "k", value: "v" }] }],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ action: "send", messageId: "m-card" });
      expect(client.cards).toHaveLength(1);
      expect(client.sends).toHaveLength(0);
      expect(client.cards[0].sections).toHaveLength(1);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with empty/invalid `slides` and no text/buttons fails with a helpful error", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:channel:dev-team",
            slides: [{ type: "list", items: [] }],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.cards).toHaveLength(0);
      expect(client.sends).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with theme=poll but <2 pollOptions fails with a helpful error", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:channel:dev-team",
            message: "Pick one",
            theme: "poll",
            pollOptions: ["only"],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ status: "failed" });
      expect(result.content[0].type === "text" && result.content[0].text).toContain("pollOptions");
      expect(client.cards).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `buttons` only (no message) is accepted", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          { to: "cliq:channel:general", buttons: [{ label: "OK", value: "ok" }] },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ action: "send", buttons: 1, messageId: "m-card" });
      expect(client.cards).toHaveLength(1);
      expect(client.cards[0].text).toBeUndefined();
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `presentation` object: body text derives from text/title blocks", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:user:u-9",
            presentation: {
              title: "Choose",
              blocks: [
                { type: "text", text: "An action:" },
                { type: "buttons", buttons: [{ label: "Run", value: "run" }] },
              ],
            },
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ action: "send", buttons: 1 });
      expect(client.cards).toHaveLength(1);
      // Title + text block concatenated into the body.
      expect(client.cards[0].text).toBe("Choose\n\nAn action:");
      expect(client.cards[0].buttons![0]).toMatchObject({ data: "run" });
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with neither message nor buttons is rejected", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx({ to: "cliq:channel:general" }, account) as Parameters<
          NonNullable<typeof cliqMessageActions.handleAction>
        >[0],
      );
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.cards).toHaveLength(0);
      expect(client.sends).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `form` param: renders a prompt card with a button per option", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:user:u-1",
            form: {
              title: "Which priority?",
              fields: [
                {
                  name: "priority",
                  label: "Priority",
                  type: "select",
                  options: [
                    { label: "High", value: "high" },
                    { label: "Low", value: "low" },
                  ],
                },
              ],
            },
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({
        action: "send",
        form: true,
        cards: 1,
        promptCards: 1,
        posted: 1,
        messageId: "m-card",
      });
      expect(client.cards).toHaveLength(1);
      expect(client.sends).toHaveLength(0);
      const card = client.cards[0];
      expect(card.to).toBe("u-1");
      expect(card.isDm).toBe(true);
      expect(card.theme).toBe("prompt");
      expect(card.buttons).toHaveLength(2);
      expect(card.buttons![0]).toMatchObject({ label: "High", action: "invoke", data: "__cliq_form__ priority=high" });
      expect(card.buttons![1]).toMatchObject({ label: "Low", data: "__cliq_form__ priority=low" });
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `form` + text fields: posts a summary card then a prompt card", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:channel:general",
            form: {
              title: "Deploy info",
              fields: [
                { name: "version", type: "text", placeholder: "v1.2.3" },
                {
                  name: "priority",
                  type: "select",
                  options: ["high", "low"],
                },
              ],
            },
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ cards: 2, promptCards: 1, posted: 2 });
      expect(client.cards).toHaveLength(2);
      // Summary card first (modern-inline, no buttons)
      expect(client.cards[0].theme).toBe("modern-inline");
      expect(client.cards[0].buttons).toEqual([]);
      expect(client.cards[0].text).toContain("version");
      // Prompt card second
      expect(client.cards[1].theme).toBe("prompt");
      expect(client.cards[1].buttons).toHaveLength(2);
      expect(client.cards[1].buttons![0]).toMatchObject({ data: "__cliq_form__ priority=high" });
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `form` + `message`: prefixes the first card text", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:user:u-1",
            message: "Please choose:",
            form: {
              fields: [
                { name: "env", type: "select", options: ["prod", "dev"] },
              ],
            },
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(client.cards).toHaveLength(1);
      expect(client.cards[0].text).toContain("Please choose:");
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with a degenerate `form` (no viable fields) fails with a helpful error", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:user:u-1",
            form: { fields: [] },
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.cards).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  // --- issue #238: attachments must be delivered or fail loudly ---------

  it("send with `media` path: uploads via sendMediaMessage, never a plain text send", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg: makeCfg(account),
        accountId: null,
        mediaReadFile: async () => Buffer.from("XLSXBYTES"),
        params: {
          to: "cliq:user:929484733",
          message: "Hier ist die Datei",
          media: "/tmp/report.xlsx",
        },
      } as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0]);
      expect(result.details).toMatchObject({
        action: "send",
        media: true,
        fileName: "report.xlsx",
        messageId: "m-media",
      });
      expect(client.medias).toHaveLength(1);
      expect(client.medias[0]).toMatchObject({
        to: "929484733",
        isDm: true,
        fileName: "report.xlsx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        bytes: 9,
      });
      // The bug in #238 was a silent fallback to the text-only path.
      expect(client.sends).toHaveLength(0);
      expect(client.cards).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `attachments[]`: honours the declared name and mimeType", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg: makeCfg(account),
        accountId: null,
        mediaReadFile: async () => Buffer.from("DATA"),
        params: {
          to: "cliq:channel:general",
          message: "Bericht",
          attachments: [
            {
              media: "/tmp/raw.bin",
              name: "Report.xlsx",
              mimeType: "application/vnd.ms-excel",
            },
          ],
        },
      } as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0]);
      expect(result.details).toMatchObject({ media: true, fileName: "Report.xlsx" });
      expect(client.medias).toHaveLength(1);
      expect(client.medias[0]).toMatchObject({
        to: "general",
        isDm: false,
        fileName: "Report.xlsx",
        mimeType: "application/vnd.ms-excel",
      });
      expect(client.sends).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with a top-level `media` duplicated in `attachments[]` uploads the file once", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg: makeCfg(account),
        accountId: null,
        mediaReadFile: async () => Buffer.from("DATA"),
        params: {
          to: "cliq:user:u-1",
          media: "/tmp/same.xlsx",
          attachments: [{ media: "/tmp/same.xlsx", type: "file" }],
        },
      } as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0]);
      expect(result.details).toMatchObject({ media: true });
      expect(client.medias).toHaveLength(1);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with an attachment carrying no loadable `media` fails loudly and sends nothing", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:user:u-1",
            message: "Hier ist die Datei",
            attachments: [{ type: "file", name: "report.xlsx", fileId: "abc" }],
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      // Regression for #238: this used to return a plain-text success.
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.sends).toHaveLength(0);
      expect(client.medias).toHaveLength(0);
      expect(client.cards).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with media plus buttons is rejected instead of dropping either part", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg: makeCfg(account),
        accountId: null,
        mediaReadFile: async () => Buffer.from("DATA"),
        params: {
          to: "cliq:user:u-1",
          media: "/tmp/report.xlsx",
          buttons: [{ label: "Open", value: "x" }],
        },
      } as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0]);
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.medias).toHaveLength(0);
      expect(client.cards).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with more than one media attachment is rejected", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg: makeCfg(account),
        accountId: null,
        mediaReadFile: async () => Buffer.from("DATA"),
        params: {
          to: "cliq:user:u-1",
          attachments: [{ media: "/tmp/a.xlsx" }, { media: "/tmp/b.xlsx" }],
        },
      } as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0]);
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.medias).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send reports failure when the media source cannot be read", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg: makeCfg(account),
        accountId: null,
        mediaReadFile: async () => {
          throw new Error("ENOENT: no such file");
        },
        params: { to: "cliq:user:u-1", media: "/tmp/missing.xlsx" },
      } as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0]);
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.medias).toHaveLength(0);
      expect(client.sends).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send rejects an oversized remote media response and sends nothing (#441)", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "content-length": String(DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES + 1),
      },
    })));
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg: makeCfg(account),
        accountId: null,
        params: { to: "cliq:user:u-1", media: "https://example.com/media/huge.pdf" },
      } as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0]);
      expect(result.details).toMatchObject({ status: "failed" });
      const text = (result.content[0] as { text?: string })?.text ?? "";
      expect(text).toContain("outbound limit");
      expect(text).not.toContain("maxInboundMb");
      expect(canceled).toBe(true);
      expect(client.medias).toHaveLength(0);
      expect(client.sends).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      setCliqClientRegistry(null);
    }
  });

  it("send reports failure when the media upload itself is rejected", async () => {
    const client = makeFakeClient({ mediaSendError: new Error("413 too large") });
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg: makeCfg(account),
        accountId: null,
        mediaReadFile: async () => Buffer.from("DATA"),
        params: { to: "cliq:user:u-1", media: "/tmp/report.xlsx" },
      } as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0]);
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.sends).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send without media is unchanged (no media call)", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      await cliqMessageActions.handleAction!(
        buildCtx(
          { to: "cliq:user:u-1", message: "plain" },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(client.sends).toHaveLength(1);
      expect(client.medias).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("send with `form` param takes precedence over `buttons`", async () => {
    const client = makeFakeClient({});
    const account = makeAccount({});
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!(
        buildCtx(
          {
            to: "cliq:user:u-1",
            buttons: [{ label: "Ignored", value: "x" }],
            form: {
              fields: [
                { name: "env", type: "select", options: ["prod", "dev"] },
              ],
            },
          },
          account,
        ) as Parameters<NonNullable<typeof cliqMessageActions.handleAction>>[0],
      );
      expect(result.details).toMatchObject({ form: true });
      expect(client.cards).toHaveLength(1);
      // The form buttons, not the `buttons` param buttons
      expect(client.cards[0].buttons![0]).toMatchObject({ data: "__cliq_form__ env=prod" });
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("`buttons` param takes precedence over `presentation`", () => {
    const out = resolveSendButtons({
      buttons: [{ label: "A", value: "a" }],
      presentation: {
        blocks: [{ type: "buttons", buttons: [{ label: "B", value: "b" }] }],
      },
    });
    expect(out.buttons).toHaveLength(1);
    expect(out.buttons[0]).toMatchObject({ label: "A" });
  });

  it("resolveSendButtons returns empty for no button params", () => {
    expect(resolveSendButtons({ message: "hi" }).buttons).toEqual([]);
  });

  it("edit: requires chatId resolution + markdown conversion", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan" });
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "edit",
        cfg: makeCfg(account),
        params: { to: "cliq:channel:general", messageId: "m1", message: "_italic_" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ action: "edit", chatId: "CT_chan", messageId: "m1" });
      expect(client.edits).toHaveLength(1);
      expect(client.edits[0].text).toBe("_italic_");
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("edit: returns a failure when chatId cannot be resolved (DM)", async () => {
    const client = makeFakeClient();
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "edit",
        cfg: makeCfg(account),
        params: { to: "cliq:user:u-1", messageId: "m1", message: "x" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.edits).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("edit without refresh token is rejected up front", async () => {
    const client = makeFakeClient();
    const account = makeAccount({ refreshToken: undefined });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "edit",
        cfg: makeCfg(account),
        params: { chatId: "CT_x", messageId: "m1", message: "x" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ status: "failed" });
      expect(result.details).toMatchObject({ error: expect.stringContaining("refresh token") });
      expect(client.edits).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("delete: dispatches deleteMessage with the resolved chat id", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan", deleteOk: true });
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "delete",
        cfg: makeCfg(account),
        params: { to: "cliq:channel:general", messageId: "m1" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ action: "delete", chatId: "CT_chan", messageId: "m1" });
      expect(client.deletes).toEqual([{ chatId: "CT_chan", messageId: "m1" }]);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("delete: surfaces a rejected delete as a failure", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan", deleteOk: false });
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "delete",
        cfg: makeCfg(account),
        params: { to: "cliq:channel:general", messageId: "m1" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ status: "failed" });
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("read: dispatches listChatMessages with the resolved chat id + limit", async () => {
    const client = makeFakeClient({
      chatIdFor: "CT_chan",
      messages: [{ messageId: "m1", chatId: "CT_chan", text: "hi" }],
    });
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "read",
        cfg: makeCfg(account),
        params: { to: "cliq:channel:general", limit: 10 },
        accountId: null,
      });
      expect(result.details).toMatchObject({ action: "read", chatId: "CT_chan", count: 1, completeness: "unknown" });
      expect(client.reads).toEqual([{ chatId: "CT_chan", limit: 10, strictResponse: true }]);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("read: forwards explicit windows and keeps duplicate timestamps with distinct IDs", async () => {
    const client = makeFakeClient();
    client.listChatMessages = vi.fn(async () => [
      { messageId: "m1", chatId: "CT_dm", text: "one", timestamp: "2025-01-01T00:00:00.000Z", senderName: "A" },
      { messageId: "m2", chatId: "CT_dm", text: "two", timestamp: "2025-01-01T00:00:00.000Z", senderName: "B" },
    ]);
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq", action: "read", cfg: makeCfg(makeAccount({ refreshToken: "rt" })),
        params: { chatId: "CT_dm", limit: "2", fromTimeMs: 1735689600000, toTimeMs: 1735689601000 },
        accountId: null,
      });
      expect(client.listChatMessages).toHaveBeenCalledWith("CT_dm", {
        limit: 2, fromTimeMs: 1735689600000, toTimeMs: 1735689601000, strictResponse: true,
      });
      expect(result.details).toMatchObject({
        count: 2, completeness: "unknown", messages: [
          { messageId: "m1", timestamp: "2025-01-01T00:00:00.000Z", senderName: "A" },
          { messageId: "m2", timestamp: "2025-01-01T00:00:00.000Z", senderName: "B" },
        ],
      });
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("read: rejects invalid limits, dates, reversed windows and unsupported cursors before any request", async () => {
    const client = makeFakeClient();
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const invalid: Record<string, unknown>[] = [
        { limit: 0 }, { limit: 201 }, { limit: 1.2 }, { limit: "not-a-number" },
        { limit: NaN }, { limit: null }, { fromTimeMs: -1 }, { toTimeMs: 1.1 },
        { fromTimeMs: Number.MAX_SAFE_INTEGER }, { toTimeMs: "2025-01-01" },
        { fromTimeMs: 11, toTimeMs: 10 }, { before: "id" }, { after: "id" }, { cursor: "id" },
      ];
      for (const args of invalid) {
        const result = await cliqMessageActions.handleAction!({
          channel: "cliq", action: "read", cfg: makeCfg(makeAccount({ refreshToken: "rt" })),
          params: { to: "cliq:channel:general", ...args }, accountId: null,
        });
        expect(result.details).toMatchObject({ status: "failed" });
      }
      expect(client.reads).toHaveLength(0);
      expect(client.chatIdResolves).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("read: requires a refresh token and resolvable chat id, and never returns upstream error bodies", async () => {
    const client = makeFakeClient();
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const noToken = await cliqMessageActions.handleAction!({
        channel: "cliq", action: "read", cfg: makeCfg(makeAccount()),
        params: { chatId: "CT_dm" }, accountId: null,
      });
      expect(noToken.details).toMatchObject({ status: "failed" });
      const noChat = await cliqMessageActions.handleAction!({
        channel: "cliq", action: "read", cfg: makeCfg(makeAccount({ refreshToken: "rt" })),
        params: { to: "cliq:user:u1" }, accountId: null,
      });
      expect(noChat.details).toMatchObject({ status: "failed" });
      client.listChatMessages = vi.fn(async () => { throw new Error("private-response-body secret-token"); });
      const failed = await cliqMessageActions.handleAction!({
        channel: "cliq", action: "read", cfg: makeCfg(makeAccount({ refreshToken: "rt" })),
        params: { chatId: "CT_dm" }, accountId: null,
      });
      expect(failed.details).toMatchObject({ status: "failed" });
      expect(JSON.stringify(failed)).not.toContain("private-response-body");
      expect(JSON.stringify(failed)).not.toContain("secret-token");
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("react (add): dispatches addMessageReaction with the resolved chat id + emoji", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan" });
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "react",
        cfg: makeCfg(account),
        params: { to: "cliq:channel:general", messageId: "m1", emoji: ":smile:" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ action: "react", op: "add", chatId: "CT_chan", messageId: "m1", emoji: ":smile:" });
      expect(client.reacts).toEqual([{ chatId: "CT_chan", messageId: "m1", emoji: ":smile:", op: "add" }]);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("react (remove): op=remove dispatches removeMessageReaction", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan" });
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "react",
        cfg: makeCfg(account),
        params: { to: "cliq:channel:general", messageId: "m1", emoji: "😄", op: "remove" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ action: "react", op: "remove", emoji: "😄" });
      expect(client.reacts).toEqual([{ chatId: "CT_chan", messageId: "m1", emoji: "😄", op: "remove" }]);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("react without refresh token is rejected up front", async () => {
    const client = makeFakeClient();
    const account = makeAccount({ refreshToken: undefined });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "react",
        cfg: makeCfg(account),
        params: { chatId: "CT_x", messageId: "m1", emoji: ":smile:" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ status: "failed" });
      expect(result.details).toMatchObject({ error: expect.stringContaining("refresh token") });
      expect(client.reacts).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("react: missing emoji is a failure (no throw)", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan" });
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "react",
        cfg: makeCfg(account),
        params: { chatId: "CT_x", messageId: "m1" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ status: "failed" });
      expect(client.reacts).toHaveLength(0);
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("react: surfaces a rejected react as a failure", async () => {
    const client = makeFakeClient({ chatIdFor: "CT_chan", reactOk: false });
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "react",
        cfg: makeCfg(account),
        params: { chatId: "CT_x", messageId: "m1", emoji: ":smile:" },
        accountId: null,
      });
      expect(result.details).toMatchObject({ status: "failed" });
    } finally {
      setCliqClientRegistry(null);
    }
  });

  it("unsupported action returns a failure (no throw)", async () => {
    const client = makeFakeClient();
    const account = makeAccount({ refreshToken: "rt" });
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      const result = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "pin",
        cfg: makeCfg(account),
        params: {},
        accountId: null,
      });
      expect(result.details).toMatchObject({ status: "failed" });
    } finally {
      setCliqClientRegistry(null);
    }
  });
});

describe("cliqMessageActions DM edit chatId resolution (issue #419)", () => {
  async function withIsolatedState(
    fn: (client: FakeClient, account: ResolvedCliqAccount) => Promise<void>,
  ): Promise<void> {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { setCliqClientRegistry, CliqClientRegistry } = await import("./runtime-api.js");
    const prevStateDir = process.env.OPENCLAW_STATE_DIR;
    const stateDir = mkdtempSync(join(tmpdir(), "cliq-msg-actions-419-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    const client = makeFakeClient();
    client.sendMessage = vi.fn(async (o: { to: string; text: string; isDm?: boolean }) => {
      client.sends.push(o);
      return {
        messageId: "1798474015714 24652522466",
        chatId: o.isDm ? "CT_1345377160839547777_20098818989-B2" : undefined,
      };
    });
    const account = makeAccount({ refreshToken: "rt" });
    const reg = new CliqClientRegistry();
    (reg as unknown as { getOrCreate: () => CliqClientLike }).getOrCreate = () => client;
    setCliqClientRegistry(reg);
    try {
      await fn(client, account);
    } finally {
      setCliqClientRegistry(null);
      if (prevStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  it("resolveChatIdForAction accepts native CT_ chat ids directly without channel lookup", async () => {
    const client = makeFakeClient();
    expect(
      await resolveChatIdForAction(client, { to: "CT_1345377160839547777_20098818989-B2" }),
    ).toBe("CT_1345377160839547777_20098818989-B2");
    expect(
      await resolveChatIdForAction(client, { to: "chat:CT_1345377160839547777_20098818989-B2" }),
    ).toBe("CT_1345377160839547777_20098818989-B2");
    expect(
      await resolveChatIdForAction(client, { to: "cliq:chat:CT_1345377160839547777_20098818989-B2" }),
    ).toBe("CT_1345377160839547777_20098818989-B2");
    expect(client.chatIdResolves).toHaveLength(0);
  });

  it("records chatId on DM send so a subsequent CLI-style edit with -t user:<id> succeeds", async () => {
    await withIsolatedState(async (client, account) => {
      const cfg = makeCfg(account);
      const sent = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg,
        params: { to: "user:20098818989", message: "v1" },
        accountId: null,
      });
      expect(sent.details).toMatchObject({
        action: "send",
        messageId: "1798474015714 24652522466",
        chatId: "CT_1345377160839547777_20098818989-B2",
      });

      const edited = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "edit",
        cfg,
        params: {
          to: "user:20098818989",
          messageId: "1798474015714 24652522466",
          message: "v2",
        },
        accountId: null,
      });
      expect(edited.details).toMatchObject({
        action: "edit",
        chatId: "CT_1345377160839547777_20098818989-B2",
        messageId: "1798474015714 24652522466",
      });
      expect(client.edits).toEqual([
        {
          chatId: "CT_1345377160839547777_20098818989-B2",
          messageId: "1798474015714 24652522466",
          text: "v2",
        },
      ]);

      // Different user cannot reuse another user's recorded DM chat id.
      const wrongUser = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "edit",
        cfg,
        params: {
          to: "user:99999999999",
          messageId: "1798474015714 24652522466",
          message: "nope",
        },
        accountId: null,
      });
      expect(wrongUser.details).toMatchObject({ status: "failed" });
      expect(client.edits).toHaveLength(1);
    });
  });

  it("allows CLI-style edit with -t CT_<chatId> directly without a prior local send", async () => {
    await withIsolatedState(async (client, account) => {
      const edited = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "edit",
        cfg: makeCfg(account),
        params: {
          to: "CT_direct_chat_1",
          messageId: "m-unrecorded",
          message: "v2",
        },
        accountId: null,
      });
      expect(edited.details).toMatchObject({
        action: "edit",
        chatId: "CT_direct_chat_1",
        messageId: "m-unrecorded",
      });
      expect(client.chatIdResolves).toHaveLength(0);
    });
  });
  it("keeps read strictly separate from the DM edit message-to-chatId store", async () => {
    await withIsolatedState(async (client, account) => {
      const cfg = makeCfg(account);
      await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "send",
        cfg,
        params: { to: "user:20098818989", message: "v1" },
        accountId: null,
      });
      const readRes = await cliqMessageActions.handleAction!({
        channel: "cliq",
        action: "read",
        cfg,
        params: { to: "user:20098818989", messageId: "1798474015714 24652522466" },
        accountId: null,
      });
      expect(readRes.details).toMatchObject({ status: "failed" });
      expect(client.reads).toHaveLength(0);
    });
  });
});
