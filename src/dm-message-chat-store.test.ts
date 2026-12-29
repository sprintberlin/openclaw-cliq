import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLIQ_DM_MESSAGE_CHAT_MAX_ENTRIES,
  CLIQ_DM_MESSAGE_CHAT_TTL_MS,
  readCliqDmMessageChatId,
  recordCliqDmMessageChatId,
} from "./dm-message-chat-store.js";

function withTempStore(fn: (storePath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "cliq-dm-msg-chat-"));
  try {
    fn(join(dir, "dm-message-chats.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("dm-message-chat-store (issue #419)", () => {
  it("records and reads back a DM chatId using an opaque mode-600 JSON file", () => {
    withTempStore((storePath) => {
      recordCliqDmMessageChatId({
        accountId: null,
        userId: "20098818989",
        messageId: "1798474015714 24652522466",
        chatId: "CT_1345377160839547777_20098818989-B2",
        now: 1_000,
        storePath,
      });

      expect(
        readCliqDmMessageChatId({
          accountId: "default",
          userId: "20098818989",
          messageId: "1798474015714 24652522466",
          now: 2_000,
          storePath,
        }),
      ).toBe("CT_1345377160839547777_20098818989-B2");

      const raw = readFileSync(storePath, "utf8");
      expect(raw).not.toContain("1798474015714 24652522466");
      expect(statSync(storePath).mode & 0o777).toBe(0o600);
    });
  });

  it("isolates lookups by accountId and binds them to the target DM userId", () => {
    withTempStore((storePath) => {
      recordCliqDmMessageChatId({
        accountId: "alpha",
        userId: "user-alice",
        messageId: "m-1",
        chatId: "CT_alice_alpha",
        now: 1_000,
        storePath,
      });

      expect(
        readCliqDmMessageChatId({
          accountId: "alpha",
          userId: "user-bob",
          messageId: "m-1",
          now: 1_000,
          storePath,
        }),
      ).toBeUndefined();

      expect(
        readCliqDmMessageChatId({
          accountId: "beta",
          userId: "user-alice",
          messageId: "m-1",
          now: 1_000,
          storePath,
        }),
      ).toBeUndefined();

      expect(
        readCliqDmMessageChatId({
          accountId: "alpha",
          userId: "user-alice",
          messageId: "m-1",
          now: 1_000,
          storePath,
        }),
      ).toBe("CT_alice_alpha");
    });
  });

  it("ignores non-CT_ chat ids and empty user/message ids", () => {
    withTempStore((storePath) => {
      recordCliqDmMessageChatId({
        userId: "u-1",
        messageId: "m-1",
        chatId: "dm-chat",
        now: 1_000,
        storePath,
      });
      recordCliqDmMessageChatId({
        userId: "",
        messageId: "m-1",
        chatId: "CT_valid",
        now: 1_000,
        storePath,
      });
      recordCliqDmMessageChatId({
        userId: "u-1",
        messageId: "   ",
        chatId: "CT_valid",
        now: 1_000,
        storePath,
      });
      expect(
        readCliqDmMessageChatId({ userId: "u-1", messageId: "m-1", now: 1_000, storePath }),
      ).toBeUndefined();
    });
  });

  it("expires entries older than TTL and prunes beyond the max entry cap", () => {
    withTempStore((storePath) => {
      const start = 10_000;
      recordCliqDmMessageChatId({
        userId: "u-old",
        messageId: "m-old",
        chatId: "CT_old",
        now: start,
        storePath,
      });
      expect(
        readCliqDmMessageChatId({
          userId: "u-old",
          messageId: "m-old",
          now: start + CLIQ_DM_MESSAGE_CHAT_TTL_MS + 1,
          storePath,
        }),
      ).toBeUndefined();

      const total = CLIQ_DM_MESSAGE_CHAT_MAX_ENTRIES + 5;
      for (let i = 0; i < total; i++) {
        recordCliqDmMessageChatId({
          userId: "u-cap",
          messageId: `m-${i}`,
          chatId: `CT_${i}`,
          now: start + i,
          storePath,
        });
      }
      expect(
        readCliqDmMessageChatId({
          userId: "u-cap",
          messageId: "m-0",
          now: start + total,
          storePath,
        }),
      ).toBeUndefined();
      expect(
        readCliqDmMessageChatId({
          userId: "u-cap",
          messageId: `m-${total - 1}`,
          now: start + total,
          storePath,
        }),
      ).toBe(`CT_${total - 1}`);
    });
  });

  it("returns undefined for missing or corrupt store files without throwing", () => {
    withTempStore((storePath) => {
      expect(
        readCliqDmMessageChatId({ userId: "u-1", messageId: "m-1", storePath }),
      ).toBeUndefined();
      writeFileSync(storePath, "{not-valid-json", "utf8");
      expect(
        readCliqDmMessageChatId({ userId: "u-1", messageId: "m-1", storePath }),
      ).toBeUndefined();
    });
  });
});
