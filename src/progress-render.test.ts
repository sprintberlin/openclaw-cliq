import { afterEach, describe, expect, it, vi } from "vitest";
import { renderCliqProgressDraftText } from "./progress-render.js";

const localTime = (h: number, m: number, s: number) =>
  new Date(2026, 11, 22, h, m, s).getTime();

afterEach(() => {
  vi.useRealTimers();
});

describe("renderCliqProgressDraftText (issue #209)", () => {
  it("renders Core headline, plan checklist, and rolling lines as Cliq text with the local time line", () => {
    const now = () => localTime(15, 3, 4);
    expect(
      renderCliqProgressDraftText(
        "Working\n\nChecking the docs\n\n• Read docs.md\n▸ Look it up",
        [
          { kind: "tool", text: "📖 Read: docs.md", label: "Read", icon: "📖" },
        ],
        { now },
      ),
    ).toBe("Working\n\nChecking the docs\n\n• Read docs.md\n▸ Look it up\n_15:03:04_");
  });

  it("preserves the Core-rendered headline, checklist, and rolling line snapshot", () => {
    const now = () => localTime(9, 4, 5);
    const snapshot = [
      "Working",
      "",
      "Checking the docs",
      "",
      "- [x] Inspect transport",
      "- [ ] Run tests",
      "",
      "📖 Read: docs.md",
      "🔎 Web Search: for Zoho Cliq edit message",
    ].join("\n");
    expect(renderCliqProgressDraftText(snapshot, undefined, { now })).toMatchInlineSnapshot(`
      "Working

      Checking the docs

      - [x] Inspect transport
      - [ ] Run tests

      📖 Read: docs.md
      🔎 Web Search: for Zoho Cliq edit message
      _09:04:05_"
    `);
  });

  it("converts Core markdown with the existing Cliq converter and appends the italic time line", () => {
    const now = () => localTime(23, 59, 59);
    expect(
      renderCliqProgressDraftText("**Working**\n\n_Checking_", undefined, { now }),
    ).toBe("*Working*\n\n_Checking_\n_23:59:59_");
  });

  it("does not invent a local tool/icon dictionary", async () => {
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile(new URL("./progress-render.ts", import.meta.url), "utf8"),
    );
    expect(source).not.toMatch(/telegram/i);
    expect(source).not.toMatch(/Record<string,\s*string>/);
  });
});

describe("renderCliqProgressDraftText last-update time line (issue #386)", () => {
  it("zero-pads single-digit host local hours, minutes, and seconds with no label or date", () => {
    const now = () => localTime(0, 5, 9);
    const rendered = renderCliqProgressDraftText("Working", undefined, { now });
    expect(rendered).toBe("Working\n_00:05:09_");
    const lines = rendered.split("\n");
    expect(lines.at(-1)).toMatch(/^_\d{2}:\d{2}:\d{2}_$/);
  });

  it("uses host local time from Date.now when no clock is injected", () => {
    vi.useFakeTimers();
    const target = new Date(2026, 5, 1, 7, 8, 9);
    vi.setSystemTime(target);
    expect(renderCliqProgressDraftText("Working")).toBe("Working\n_07:08:09_");
  });

  it("updates the final line only when rendered again, calling the clock once per render", () => {
    let current = localTime(12, 0, 1);
    const now = vi.fn(() => current);
    expect(renderCliqProgressDraftText("Working", undefined, { now })).toBe(
      "Working\n_12:00:01_",
    );
    current = localTime(12, 0, 42);
    expect(renderCliqProgressDraftText("Working", undefined, { now })).toBe(
      "Working\n_12:00:42_",
    );
    expect(now).toHaveBeenCalledTimes(2);
  });

  it("keeps the time line directly on its own final line when progress text ends with a newline", () => {
    const now = () => localTime(14, 20, 30);
    expect(renderCliqProgressDraftText("Working\n", undefined, { now })).toBe(
      "Working\n_14:20:30_",
    );
  });

  it("leaves empty and whitespace-only progress text without a timestamp line", () => {
    const now = vi.fn(() => localTime(14, 20, 30));
    expect(renderCliqProgressDraftText("", undefined, { now })).toBe("");
    expect(renderCliqProgressDraftText("   \n", undefined, { now })).toBe("   \n");
    expect(now).not.toHaveBeenCalled();
  });

  it("does not schedule any timer or heartbeat", async () => {
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile(new URL("./progress-render.ts", import.meta.url), "utf8"),
    );
    expect(source).not.toMatch(/setInterval|setTimeout/);
  });
});
