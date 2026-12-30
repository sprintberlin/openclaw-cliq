const BYTES_PER_MB = 1024 * 1024;

export const DEFAULT_CLIQ_INBOUND_MEDIA_MAX_MB = 20;
export const MIN_CLIQ_INBOUND_MEDIA_MAX_MB = 1;
export const MAX_CLIQ_INBOUND_MEDIA_MAX_MB = 100;

export const DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES =
  DEFAULT_CLIQ_INBOUND_MEDIA_MAX_MB * BYTES_PER_MB;

export const DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_MB = 20;
export const DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_BYTES =
  DEFAULT_CLIQ_OUTBOUND_MEDIA_MAX_MB * BYTES_PER_MB;

export const CLIQ_ERROR_BODY_MAX_BYTES = 8 * 1024;

export type CliqMediaLimitDirection = "inbound" | "outbound";

export class CliqAttachmentTooLargeError extends Error {
  readonly actualBytes: number;
  readonly maxBytes: number;
  /** True when `actualBytes` is only a lower bound because the stream was canceled on overflow. */
  readonly partial: boolean;

  constructor(
    actualBytes: number,
    maxBytes: number,
    opts?: { partial?: boolean; direction?: CliqMediaLimitDirection },
  ) {
    const partial = opts?.partial === true;
    const direction = opts?.direction ?? "inbound";
    const sizeLabel = partial
      ? `at least ${formatCliqMediaMb(actualBytes)}`
      : formatCliqMediaMb(actualBytes);
    const message =
      direction === "outbound"
        ? `cliq: media is ${sizeLabel}, which exceeds the ${formatCliqMediaMb(maxBytes)} outbound limit`
        : `cliq: attachment is ${sizeLabel}, which exceeds the ${formatCliqMediaMb(maxBytes)} inbound limit (channels.cliq.media.maxInboundMb)`;
    super(message);
    this.name = "CliqAttachmentTooLargeError";
    this.actualBytes = actualBytes;
    this.maxBytes = maxBytes;
    this.partial = partial;
  }
}

export function assertCliqMaxBytes(
  maxBytes: number,
  body?: ReadableStream<Uint8Array> | null,
): number {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    void body?.cancel().catch(() => undefined);
    throw new RangeError(`maxBytes must be a non-negative finite number: ${maxBytes}`);
  }
  return Math.floor(maxBytes);
}

/**
 * Parse a `Content-Length` header strictly as a non-negative safe integer.
 * Rejects malformed or conflicting multi-value headers while accepting
 * duplicate identical values (matching OpenClaw Core).
 */
export function parseMediaContentLength(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmedValues = raw.split(",").map((value) => value.replace(/^[\t ]+|[\t ]+$/g, ""));
  const value = trimmedValues[0] ?? "";
  const size = Number(value);
  if (
    !/^\d+$/.test(value) ||
    trimmedValues.some((candidate) => candidate !== value) ||
    !Number.isSafeInteger(size)
  ) {
    throw new Error(`invalid content-length header: ${raw}`);
  }
  return size;
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0 || totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1) {
    const only = chunks[0]!;
    if (only.byteOffset === 0 && only.byteLength === only.buffer.byteLength) {
      return only;
    }
  }
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Read a Fetch `Response` body into a `Uint8Array` while enforcing `maxBytes`:
 * rejects excessive or malformed `Content-Length` before reading, then streams
 * via `ReadableStream.getReader()` and cancels immediately on overflow without
 * buffering the overflowing chunk.
 */
export async function readResponseBytesWithLimit(
  res: Response,
  maxBytes: number,
  opts?: { direction?: CliqMediaLimitDirection },
): Promise<Uint8Array> {
  const direction = opts?.direction ?? "inbound";
  const label = direction === "outbound" ? "media fetch" : "attachment download";
  const bodyLabel = direction === "outbound" ? "media response" : "attachment response";
  const limit = assertCliqMaxBytes(maxBytes, res.body);
  let declaredLength: number | null;
  try {
    declaredLength = parseMediaContentLength(res.headers.get("content-length"));
  } catch {
    void res.body?.cancel().catch(() => undefined);
    throw new Error(`cliq: ${label} received invalid content-length header`);
  }
  if (declaredLength !== null && declaredLength > limit) {
    void res.body?.cancel().catch(() => undefined);
    throw new CliqAttachmentTooLargeError(declaredLength, limit, { direction });
  }
  const body = res.body;
  if (body === null) return new Uint8Array(0);
  if (typeof body.getReader !== "function") {
    throw new Error(`cliq: ${bodyLabel} body is not streamable`);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > limit) {
        void reader.cancel().catch(() => undefined);
        throw new CliqAttachmentTooLargeError(totalBytes, limit, { partial: true, direction });
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors after cancellation or stream failure.
    }
  }
  return concatUint8Arrays(chunks, totalBytes);
}

/**
 * Read at most `maxBytes` of a Fetch `Response` body as UTF-8 text, canceling
 * the stream immediately once the cap is exceeded. Never throws on body-read
 * errors so callers can still report the HTTP status.
 */
export async function readResponseTextPrefixWithLimit(
  res: Response,
  maxBytes: number = CLIQ_ERROR_BODY_MAX_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  const limit = assertCliqMaxBytes(maxBytes, res.body);
  const body = res.body;
  if (body === null || typeof body.getReader !== "function") {
    return { text: "", truncated: false };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > limit) {
        const remaining = limit - totalBytes;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        void reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch {
    void reader.cancel().catch(() => undefined);
    return { text: "", truncated: false };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors after cancellation or stream failure.
    }
  }
  const bytes = concatUint8Arrays(chunks, totalBytes);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes, { stream: truncated });
  return { text, truncated };
}

export function resolveCliqInboundMediaMaxBytes(maxInboundMb: unknown): number {
  if (typeof maxInboundMb !== "number" || !Number.isFinite(maxInboundMb)) {
    return DEFAULT_CLIQ_INBOUND_MEDIA_MAX_BYTES;
  }
  const clamped = Math.min(
    MAX_CLIQ_INBOUND_MEDIA_MAX_MB,
    Math.max(MIN_CLIQ_INBOUND_MEDIA_MAX_MB, maxInboundMb),
  );
  return Math.floor(clamped * BYTES_PER_MB);
}

export function formatCliqMediaMb(bytes: number): string {
  const mb = bytes / BYTES_PER_MB;
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

export const CLIQ_MULTIPART_ENVELOPE_BYTES = 128 * 1024;
export const CLIQ_MULTIPART_OVERSIZE_HEADROOM_BYTES = 5 * BYTES_PER_MB;

