const { saveMediaBufferMock } = vi.hoisted(() => ({
  saveMediaBufferMock: vi.fn(async (
    _buffer: Buffer,
    contentType?: string,
    _subdir?: string,
    _maxBytes?: number,
    originalFilename?: string,
  ) => ({
    id: `mock-${originalFilename ?? "file"}`,
    path: `/mocked/media-store/inbound/${originalFilename ?? "file"}`,
    size: 4,
    contentType,
  })),
}));

vi.mock("openclaw/plugin-sdk/media-store", () => ({
  saveMediaBuffer: saveMediaBufferMock,
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  isCliqMediaPlaceholderText,
  prepareInboundMedia,
  resolveCliqCaptionFromHistory,
  resolveInboundAttachmentFileIds,
  mediaKindFromMime,
  type CliqInboundAttachment,
} from "./inbound-media.js";
import {
  CliqAttachmentTooLargeError,
  DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES,
  resolveCliqInboundMediaMaxBytes,
} from "./media-limits.js";

vi.mock("openclaw/plugin-sdk/media-store", () => ({
  saveMediaBuffer: saveMediaBufferMock,
}));

beforeEach(() => {
  saveMediaBufferMock.mockClear();
});

describe("mediaKindFromMime", () => {
  it("classifies image/video/audio and falls back to document/unknown", () => {
    expect(mediaKindFromMime("image/png")).toBe("image");
    expect(mediaKindFromMime("image/jpeg; charset=binary")).toBe("image");
    expect(mediaKindFromMime("video/mp4")).toBe("video");
    expect(mediaKindFromMime("audio/mpeg")).toBe("audio");
    expect(mediaKindFromMime("application/pdf")).toBe("document");
    expect(mediaKindFromMime("text/plain")).toBe("document");
    expect(mediaKindFromMime("application/octet-stream")).toBe("unknown");
    expect(mediaKindFromMime("")).toBe("unknown");
    expect(mediaKindFromMime(undefined)).toBe("unknown");
  });
});

describe("prepareInboundMedia", () => {
  it("downloads, stages via saveMediaBuffer, and returns media facts", async () => {
    const downloadAttachment = vi.fn(async (fileId: string) => ({
      bytes: new Uint8Array([10, 20, 30]),
      contentType: fileId === "voice-1" ? "audio/mpeg" : "image/png",
    }));
    const attachments: CliqInboundAttachment[] = [
      { fileId: "img-1", fileName: "photo.png", mimeType: "image/png" },
      { fileId: "voice-1", fileName: "voice.mp3", mimeType: "audio/mpeg" },
    ];
    const { media, paths } = await prepareInboundMedia({
      attachments,
      client: { downloadAttachment },
      messageId: "m1",
    });
    expect(downloadAttachment).toHaveBeenCalledTimes(2);
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(2);
    // First call: image
    expect(saveMediaBufferMock.mock.calls[0][0]).toBeInstanceOf(Buffer);
    expect(saveMediaBufferMock.mock.calls[0][1]).toBe("image/png");
    expect(saveMediaBufferMock.mock.calls[0][2]).toBe("inbound");
    expect(saveMediaBufferMock.mock.calls[0][4]).toBe("photo.png");
    // Second call: audio
    expect(saveMediaBufferMock.mock.calls[1][1]).toBe("audio/mpeg");
    expect(saveMediaBufferMock.mock.calls[1][4]).toBe("voice.mp3");
    expect(media).toHaveLength(2);
    expect(paths).toHaveLength(2);
    expect(media[0].contentType).toBe("image/png");
    expect(media[0].kind).toBe("image");
    expect(media[0].transcribed).toBeUndefined();
    expect(media[0].messageId).toBe("m1");
    expect(media[0].path).toBe("/mocked/media-store/inbound/photo.png");
    expect(media[1].contentType).toBe("audio/mpeg");
    expect(media[1].kind).toBe("audio");
    expect(media[1].transcribed).toBe(false);
  });

  it("swallows a per-file download failure and continues with the rest", async () => {
    const calls: string[] = [];
    const downloadAttachment = vi.fn(async (fileId: string) => {
      calls.push(fileId);
      if (fileId === "bad") throw new Error("nope");
      return { bytes: new Uint8Array([1]), contentType: "image/png" };
    });
    const reported: { kind: string; fileId: string }[] = [];
    const { media, paths } = await prepareInboundMedia({
      attachments: [
        { fileId: "bad", fileName: "x.png" },
        { fileId: "good", fileName: "y.png" },
      ],
      client: { downloadAttachment },
      onError: (err, info) => {
        reported.push(info);
        expect(String(err)).toContain("nope");
      },
    });
    expect(calls).toEqual(["bad", "good"]);
    expect(media).toHaveLength(1);
    expect(paths).toHaveLength(1);
    expect(reported).toEqual([{ kind: "inbound-media-download", fileId: "bad" }]);
    // saveMediaBuffer called only for the successful download.
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(1);
  });

  it("uses the response Content-Type over the payload mime when both are present", async () => {
    const downloadAttachment = vi.fn(async () => ({
      bytes: new Uint8Array([0]),
      contentType: "image/webp",
    }));
    const { media } = await prepareInboundMedia({
      attachments: [{ fileId: "f", mimeType: "application/octet-stream" }],
      client: { downloadAttachment },
    });
    expect(media[0].contentType).toBe("image/webp");
    expect(media[0].kind).toBe("image");
    // saveMediaBuffer receives the response content-type.
    expect(saveMediaBufferMock.mock.calls[0][1]).toBe("image/webp");
  });

  it("falls back to the attachment mimeType when the download has no content-type", async () => {
    const downloadAttachment = vi.fn(async () => ({
      bytes: new Uint8Array([0]),
      contentType: undefined,
    }));
    const { media } = await prepareInboundMedia({
      attachments: [{ fileId: "f", mimeType: "image/gif" }],
      client: { downloadAttachment },
    });
    expect(media[0].contentType).toBe("image/gif");
    // saveMediaBuffer receives the resolved contentType (fetched ?? attachment).
    expect(saveMediaBufferMock.mock.calls[0][1]).toBe("image/gif");
  });

  it("skips a name-only attachment (no fileId) without a download attempt", async () => {
    const downloadAttachment = vi.fn(async () => ({
      bytes: new Uint8Array([0]),
      contentType: "image/png",
    }));
    const reported: { kind: string; fileId: string }[] = [];
    const { media, paths } = await prepareInboundMedia({
      attachments: [{ fileName: "2020_03.png" }],
      client: { downloadAttachment },
      onError: (err, info) => {
        reported.push(info);
        expect(String(err)).toMatch(/no resolvable file id/);
      },
    });
    expect(downloadAttachment).not.toHaveBeenCalled();
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
    expect(media).toHaveLength(0);
    expect(paths).toHaveLength(0);
    expect(reported).toEqual([{ kind: "inbound-media-no-fileid", fileId: "" }]);
  });

  it("stages multipart-forwarded voice bytes without a second download", async () => {
    const downloadAttachment = vi.fn();
    const { media } = await prepareInboundMedia({
      attachments: [{
        bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
        fileName: "voice-sample.wav",
        mimeType: "audio/wav",
      }],
      client: { downloadAttachment },
      messageId: "voice-event",
    });
    expect(downloadAttachment).not.toHaveBeenCalled();
    expect(media).toMatchObject([{
      contentType: "audio/wav",
      kind: "audio",
      transcribed: false,
      messageId: "voice-event",
    }]);
  });

  it("infers audio/wav from the live voice filename when multipart omits MIME", async () => {
    const { media } = await prepareInboundMedia({
      attachments: [{
        bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
        fileName: "voice-sample.wav",
      }],
      client: { downloadAttachment: vi.fn() },
    });
    expect(media[0]).toMatchObject({
      contentType: "audio/wav",
      kind: "audio",
      transcribed: false,
    });
  });

  it("downloads a URL-backed attachment through the dedicated client method", async () => {
    const downloadAttachment = vi.fn();
    const downloadAttachmentUrl = vi.fn(async () => ({
      bytes: new Uint8Array([1, 2]),
      contentType: "audio/wav",
    }));
    const { media } = await prepareInboundMedia({
      attachments: [{
        downloadUrl: "/api/v2/attachments/download?token=opaque",
        fileName: "voice.wav",
      }],
      client: { downloadAttachment, downloadAttachmentUrl },
    });
    expect(downloadAttachment).not.toHaveBeenCalled();
    expect(downloadAttachmentUrl).toHaveBeenCalledWith(
      "/api/v2/attachments/download?token=opaque",
      { maxBytes: DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES },
    );
    expect(media[0]?.kind).toBe("audio");
  });

  it("passes the configured maxBytes to downloadAttachment and maps CliqAttachmentTooLargeError", async () => {
    const downloadAttachment = vi.fn(async (fileId: string) => {
      if (fileId === "big-exact") {
        throw new CliqAttachmentTooLargeError(9 * 1024 * 1024, 8 * 1024 * 1024);
      }
      if (fileId === "big-partial") {
        throw new CliqAttachmentTooLargeError(
          8.5 * 1024 * 1024,
          8 * 1024 * 1024,
          { partial: true },
        );
      }
      return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    });
    const reported: { kind: string; fileId: string }[] = [];
    const errors: string[] = [];
    const { media } = await prepareInboundMedia({
      attachments: [
        { fileId: "big-exact", fileName: "exact.bin" },
        { fileId: "big-partial", fileName: "stream.bin" },
        { fileId: "ok", fileName: "ok.png" },
      ],
      client: { downloadAttachment },
      maxBytes: 8 * 1024 * 1024,
      onError: (err, info) => {
        reported.push(info);
        errors.push(String(err));
      },
    });
    expect(downloadAttachment).toHaveBeenNthCalledWith(1, "big-exact", {
      maxBytes: 8 * 1024 * 1024,
    });
    expect(downloadAttachment).toHaveBeenNthCalledWith(2, "big-partial", {
      maxBytes: 8 * 1024 * 1024,
    });
    expect(downloadAttachment).toHaveBeenNthCalledWith(3, "ok", {
      maxBytes: 8 * 1024 * 1024,
    });
    expect(media).toHaveLength(1);
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([
      { kind: "inbound-media-too-large", fileId: "big-exact" },
      { kind: "inbound-media-too-large", fileId: "big-partial" },
    ]);
    expect(errors[0]).toMatch(/exact\.bin.*9 MB.*exceeds the 8 MB inbound limit.*media\.maxInboundMb/);
    expect(errors[1]).toMatch(/stream\.bin.*at least 8\.5 MB.*exceeds the 8 MB inbound limit.*media\.maxInboundMb/);
  });

  it("maps CliqAttachmentTooLargeError from downloadAttachmentUrl to inbound-media-too-large", async () => {
    const downloadAttachmentUrl = vi.fn(async () => {
      throw new CliqAttachmentTooLargeError(6 * 1024 * 1024, 5 * 1024 * 1024, {
        partial: true,
      });
    });
    const reported: { kind: string; fileId: string }[] = [];
    const errors: string[] = [];
    const { media } = await prepareInboundMedia({
      attachments: [
        { downloadUrl: "/api/v2/attachments/download?token=opaque", fileName: "huge.wav" },
      ],
      client: { downloadAttachment: vi.fn(), downloadAttachmentUrl },
      maxBytes: 5 * 1024 * 1024,
      onError: (err, info) => {
        reported.push(info);
        errors.push(String(err));
      },
    });
    expect(downloadAttachmentUrl).toHaveBeenCalledWith(
      "/api/v2/attachments/download?token=opaque",
      { maxBytes: 5 * 1024 * 1024 },
    );
    expect(media).toHaveLength(0);
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
    expect(reported).toEqual([{ kind: "inbound-media-too-large", fileId: "" }]);
    expect(errors[0]).toMatch(/huge\.wav.*at least 6 MB.*exceeds the 5 MB inbound limit/);
  });

  it("passes the configured cap as the saveMediaBuffer maxBytes argument (issue #318)", async () => {
    const downloadAttachment = vi.fn(async () => ({
      bytes: new Uint8Array(8 * 1024 * 1024),
      contentType: "audio/mpeg",
    }));
    await prepareInboundMedia({
      attachments: [{ fileId: "voice-big", fileName: "voice.mp3" }],
      client: { downloadAttachment },
      maxBytes: 30 * 1024 * 1024,
    });
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(1);
    expect(saveMediaBufferMock.mock.calls[0][3]).toBe(30 * 1024 * 1024);
  });

  it("defaults the saveMediaBuffer maxBytes argument to the 20 MiB plugin cap", async () => {
    const downloadAttachment = vi.fn(async () => ({
      bytes: new Uint8Array(6 * 1024 * 1024),
      contentType: "image/png",
    }));
    await prepareInboundMedia({
      attachments: [{ fileId: "img", fileName: "photo.png" }],
      client: { downloadAttachment },
    });
    expect(saveMediaBufferMock.mock.calls[0][3]).toBe(
      DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES,
    );
  });

  it("stages an attachment above 5 MiB but below the configured cap (issue #318)", async () => {
    const downloadAttachment = vi.fn(async () => ({
      bytes: new Uint8Array(8 * 1024 * 1024),
      contentType: "audio/mpeg",
    }));
    const { media, paths } = await prepareInboundMedia({
      attachments: [{ fileId: "voice-1", fileName: "voice.mp3", mimeType: "audio/mpeg" }],
      client: { downloadAttachment },
      maxBytes: 30 * 1024 * 1024,
      messageId: "m1",
    });
    expect(media).toHaveLength(1);
    expect(paths).toHaveLength(1);
    expect(media[0]).toMatchObject({ kind: "audio", messageId: "m1" });
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an attachment above the cap through onError with a clear reason (issue #318)", async () => {
    const downloadAttachment = vi.fn(async () => ({
      bytes: new Uint8Array(9 * 1024 * 1024),
      contentType: "audio/mpeg",
    }));
    const reported: { kind: string; fileId: string }[] = [];
    const errors: string[] = [];
    const { media, paths } = await prepareInboundMedia({
      attachments: [{ fileId: "voice-huge", fileName: "voice.mp3" }],
      client: { downloadAttachment },
      maxBytes: 8 * 1024 * 1024,
      onError: (err, info) => {
        reported.push(info);
        errors.push(String(err));
      },
    });
    expect(media).toHaveLength(0);
    expect(paths).toHaveLength(0);
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
    expect(reported).toEqual([{ kind: "inbound-media-too-large", fileId: "voice-huge" }]);
    expect(errors[0]).toMatch(/voice\.mp3/);
    expect(errors[0]).toMatch(/exceeds the 8 MB inbound limit/);
    expect(errors[0]).toMatch(/media\.maxInboundMb/);
  });

  it("rejects oversize multipart-forwarded bytes without staging them", async () => {
    const reported: { kind: string; fileId: string }[] = [];
    const { media } = await prepareInboundMedia({
      attachments: [{
        bytes: new Uint8Array(2 * 1024 * 1024),
        fileName: "voice-sample.wav",
        mimeType: "audio/wav",
      }],
      client: { downloadAttachment: vi.fn() },
      maxBytes: 1 * 1024 * 1024,
      onError: (_err, info) => reported.push(info),
    });
    expect(media).toHaveLength(0);
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
    expect(reported).toEqual([{ kind: "inbound-media-too-large", fileId: "" }]);
  });

  it("continues staging later attachments after an oversize one", async () => {
    const downloadAttachment = vi.fn(async (fileId: string) => ({
      bytes: new Uint8Array(fileId === "big" ? 8 * 1024 * 1024 : 16),
      contentType: "image/png",
    }));
    const reported: { kind: string; fileId: string }[] = [];
    const { media } = await prepareInboundMedia({
      attachments: [
        { fileId: "big", fileName: "big.png" },
        { fileId: "small", fileName: "small.png" },
      ],
      client: { downloadAttachment },
      maxBytes: 5 * 1024 * 1024,
      onError: (_err, info) => reported.push(info),
    });
    expect(media).toHaveLength(1);
    expect(saveMediaBufferMock).toHaveBeenCalledTimes(1);
    expect(saveMediaBufferMock.mock.calls[0][3]).toBe(5 * 1024 * 1024);
    expect(saveMediaBufferMock.mock.calls[0][4]).toBe("small.png");
    expect(reported).toEqual([{ kind: "inbound-media-too-large", fileId: "big" }]);
  });
});

describe("resolveCliqInboundMediaMaxBytes (issue #318)", () => {
  it("returns the 20 MiB default for unset, non-finite, and non-number values", () => {
    expect(resolveCliqInboundMediaMaxBytes(undefined)).toBe(20 * 1024 * 1024);
    expect(resolveCliqInboundMediaMaxBytes(null)).toBe(20 * 1024 * 1024);
    expect(resolveCliqInboundMediaMaxBytes(Number.NaN)).toBe(20 * 1024 * 1024);
    expect(resolveCliqInboundMediaMaxBytes("30")).toBe(20 * 1024 * 1024);
  });

  it("maps configured MiB values to bytes, including fractions", () => {
    expect(resolveCliqInboundMediaMaxBytes(30)).toBe(30 * 1024 * 1024);
    expect(resolveCliqInboundMediaMaxBytes(1.5)).toBe(1.5 * 1024 * 1024);
  });

  it("clamps to the documented floor and ceiling", () => {
    expect(resolveCliqInboundMediaMaxBytes(0.1)).toBe(1 * 1024 * 1024);
    expect(resolveCliqInboundMediaMaxBytes(1000)).toBe(100 * 1024 * 1024);
  });
});

describe("resolveInboundAttachmentFileIds (issue #84)", () => {
  it("resolves a name-only attachment's fileId by matching the file name", async () => {
    const listChatMessages = vi.fn(async () => [
      {
        messageId: "m-text",
        chatId: "CT_dm",
        text: "hi",
      },
      {
        messageId: "m-file",
        chatId: "CT_dm",
        file: { id: "fileid-1", name: "2020_03.png", type: "image/png" },
      },
    ]);
    const out = await resolveInboundAttachmentFileIds({
      attachments: [{ fileName: "2020_03.png" }],
      client: { listChatMessages },
      chatId: "CT_dm",
      canReadChatMessages: true,
    });
    expect(listChatMessages).toHaveBeenCalledWith("CT_dm", { limit: 50 });
    expect(out).toEqual([
      {
        fileName: "2020_03.png",
        fileId: "fileid-1",
        mimeType: "image/png",
      },
    ]);
  });

  it("falls back to the most recent file message when no name matches", async () => {
    const listChatMessages = vi.fn(async () => [
      { messageId: "m", chatId: "CT_dm", file: { id: "latest-id", name: "other.png" } },
    ]);
    const out = await resolveInboundAttachmentFileIds({
      attachments: [{ fileName: "mystery.png" }],
      client: { listChatMessages },
      chatId: "CT_dm",
      canReadChatMessages: true,
    });
    expect(out[0].fileId).toBe("latest-id");
  });

  it("does not map multiple unmatched attachment names to one latest file", async () => {
    const listChatMessages = vi.fn(async () => [
      { messageId: "m", chatId: "CT_dm", file: { id: "latest-id", name: "other.wav" } },
    ]);
    const out = await resolveInboundAttachmentFileIds({
      attachments: [{ fileName: "a.wav" }, { fileName: "b.wav" }],
      client: { listChatMessages },
      chatId: "CT_dm",
      canReadChatMessages: true,
    });
    expect(out.every((attachment) => attachment.fileId === undefined)).toBe(true);
  });

  it("is a no-op when all attachments already have a fileId (no API call)", async () => {
    const listChatMessages = vi.fn(async () => []);
    const out = await resolveInboundAttachmentFileIds({
      attachments: [{ fileId: "f1", fileName: "a.png" }],
      client: { listChatMessages },
      chatId: "CT_dm",
      canReadChatMessages: true,
    });
    expect(listChatMessages).not.toHaveBeenCalled();
    expect(out[0].fileId).toBe("f1");
  });

  it("is a no-op without a refresh token (canReadChatMessages false)", async () => {
    const listChatMessages = vi.fn(async () => []);
    const out = await resolveInboundAttachmentFileIds({
      attachments: [{ fileName: "a.png" }],
      client: { listChatMessages },
      chatId: "CT_dm",
      canReadChatMessages: false,
    });
    expect(listChatMessages).not.toHaveBeenCalled();
    expect(out[0].fileId).toBeUndefined();
  });

  it("is a no-op without a chatId", async () => {
    const listChatMessages = vi.fn(async () => []);
    const out = await resolveInboundAttachmentFileIds({
      attachments: [{ fileName: "a.png" }],
      client: { listChatMessages },
      chatId: undefined,
      canReadChatMessages: true,
    });
    expect(listChatMessages).not.toHaveBeenCalled();
    expect(out[0].fileId).toBeUndefined();
  });

  it("degrades to name-only when the fetch throws (never breaks)", async () => {
    const listChatMessages = vi.fn(async () => {
      throw new Error("api down");
    });
    const reported: { kind: string }[] = [];
    const out = await resolveInboundAttachmentFileIds({
      attachments: [{ fileName: "a.png" }],
      client: { listChatMessages },
      chatId: "CT_dm",
      canReadChatMessages: true,
      onError: (err, info) => {
        reported.push(info);
        expect(String(err)).toMatch(/api down/);
      },
    });
    expect(out[0].fileId).toBeUndefined();
    expect(reported).toEqual([{ kind: "inbound-media-fileid-fetch" }]);
  });

  it("degrades to name-only when no file message is found", async () => {
    const listChatMessages = vi.fn(async () => [
      { messageId: "m", chatId: "CT_dm", text: "just text" },
    ]);
    const out = await resolveInboundAttachmentFileIds({
      attachments: [{ fileName: "a.png" }],
      client: { listChatMessages },
      chatId: "CT_dm",
      canReadChatMessages: true,
    });
    expect(out[0].fileId).toBeUndefined();
  });
});

describe("isCliqMediaPlaceholderText and resolveCliqCaptionFromHistory (issue #412)", () => {
  it("matches only synthesized placeholders for the first attachment", () => {
    expect(
      isCliqMediaPlaceholderText("<media:image>", [
        { fileId: "f1", fileName: "a.png", mimeType: "image/png" },
      ]),
    ).toBe(true);
    expect(
      isCliqMediaPlaceholderText("<media>", [
        { fileId: "f1", fileName: "a.bin" },
      ]),
    ).toBe(true);
    expect(
      isCliqMediaPlaceholderText("<file: a.png>", [{ fileName: "a.png" }]),
    ).toBe(true);
    // Post-merge multipart shape: parseCliqWebhookPayload emitted `<file: a.png>`
    // before index.ts merged `bytes` and `mimeType` onto the attachment.
    expect(
      isCliqMediaPlaceholderText("<file: a.png>", [
        { fileName: "a.png", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) },
      ]),
    ).toBe(true);
    expect(
      isCliqMediaPlaceholderText("<file>", [
        { mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) },
      ]),
    ).toBe(true);
    expect(
      isCliqMediaPlaceholderText("<file: a.png>\nreal caption", [
        { fileName: "a.png", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) },
      ]),
    ).toBe(false);
    expect(
      isCliqMediaPlaceholderText("real caption", [
        { fileId: "f1", fileName: "a.png", mimeType: "image/png" },
      ]),
    ).toBe(false);
    expect(isCliqMediaPlaceholderText("<media:image>", [])).toBe(false);
  });

  it("recovers caption by exact native message id and checks senderId", async () => {
    const listChatMessages = vi.fn(async () => [
      {
        messageId: "1734868800000_9",
        chatId: "CT_c",
        senderId: "u-1",
        text: "Exact id caption",
      },
    ]);
    await expect(
      resolveCliqCaptionFromHistory({
        client: { listChatMessages },
        chatId: "CT_c",
        messageId: "1734868800000_9",
        senderId: "u-1",
        attachments: [{ fileId: "f1", mimeType: "image/png" }],
      }),
    ).resolves.toBe("Exact id caption");

    await expect(
      resolveCliqCaptionFromHistory({
        client: { listChatMessages },
        chatId: "CT_c",
        messageId: "1734868800000_9",
        senderId: "u-other",
        attachments: [{ fileId: "f1", mimeType: "image/png" }],
      }),
    ).resolves.toBeUndefined();
  });

  it("recovers caption by unique file.id when message id is synthetic", async () => {
    const listChatMessages = vi.fn(async () => [
      {
        messageId: "m-1",
        chatId: "CT_c",
        senderId: "u-1",
        text: "Caption via file id",
        file: { id: "f-unique", name: "photo.png", type: "image/png" },
      },
    ]);
    await expect(
      resolveCliqCaptionFromHistory({
        client: { listChatMessages },
        chatId: "CT_c",
        messageId: "evt:123",
        senderId: "u-1",
        attachments: [{ fileId: "f-unique", fileName: "photo.png", mimeType: "image/png" }],
      }),
    ).resolves.toBe("Caption via file id");
  });

  it("fails closed when multiple history entries share a file.id", async () => {
    const listChatMessages = vi.fn(async () => [
      { messageId: "m-1", chatId: "CT_c", senderId: "u-1", text: "one", file: { id: "f-dup" } },
      { messageId: "m-2", chatId: "CT_c", senderId: "u-1", text: "two", file: { id: "f-dup" } },
    ]);
    await expect(
      resolveCliqCaptionFromHistory({
        client: { listChatMessages },
        chatId: "CT_c",
        messageId: "evt:dup",
        senderId: "u-1",
        attachments: [{ fileId: "f-dup", mimeType: "image/png" }],
      }),
    ).resolves.toBeUndefined();
  });

  it("recovers caption by unique file.name + senderId + timestamp window", async () => {
    const listChatMessages = vi.fn(async () => [
      {
        messageId: "m-1",
        chatId: "CT_c",
        senderId: "u-1",
        timestamp: "2026-12-27T18:00:01.000Z",
        text: "Name match caption",
        file: { name: "photo.png", type: "image/png" },
      },
    ]);
    await expect(
      resolveCliqCaptionFromHistory({
        client: { listChatMessages },
        chatId: "CT_c",
        messageId: "syn:abc",
        senderId: "u-1",
        timestamp: "2026-12-27T18:00:00.000Z",
        attachments: [{ fileName: "photo.png" }],
      }),
    ).resolves.toBe("Name match caption");
  });

  it("reports inbound-caption-fetch and degrades to undefined on history error", async () => {
    const onError = vi.fn();
    const listChatMessages = vi.fn(async () => {
      throw new Error("history boom");
    });
    await expect(
      resolveCliqCaptionFromHistory({
        client: { listChatMessages },
        chatId: "CT_c",
        messageId: "1734868800000_9",
        senderId: "u-1",
        attachments: [{ fileId: "f1", mimeType: "image/png" }],
        onError,
      }),
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toEqual({ kind: "inbound-caption-fetch" });
  });
});
