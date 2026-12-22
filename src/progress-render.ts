import type { ChannelProgressDraftCompositorLine } from "openclaw/plugin-sdk/channel-outbound";
import { markdownToCliq } from "./markdown.js";

export interface RenderCliqProgressDraftOptions {
  /** Clock source returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
}

function formatProgressLocalTime(now: () => number): string {
  const date = new Date(now());
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `_${hh}:${mm}:${ss}_`;
}

export function renderCliqProgressDraftText(
  text: string,
  _lines?: readonly ChannelProgressDraftCompositorLine[],
  options?: RenderCliqProgressDraftOptions,
): string {
  const body = markdownToCliq(text);
  if (!body.trim()) return body;
  const stamp = formatProgressLocalTime(options?.now ?? (() => Date.now()));
  return body.endsWith("\n") ? `${body}${stamp}` : `${body}\n${stamp}`;
}
