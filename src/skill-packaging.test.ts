import { describe, it, expect } from "vitest";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(new URL(".", import.meta.url).pathname, "..");
const manifestPath = join(ROOT, "openclaw.plugin.json");
const packageJsonPath = join(ROOT, "package.json");
const skillMdPath = join(ROOT, "skills", "cliq", "SKILL.md");
const skillReferencesDir = join(ROOT, "skills", "cliq", "references");
const iconPath = join(ROOT, "assets", "icon.png");

describe("bundled cliq companion skill packaging and manifest (issue #274)", () => {
  it("declares skills root in openclaw.plugin.json", () => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.skills).toEqual(["./skills"]);
  });

  it("includes skills directory in package.json files array", () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    expect(pkg.files).toContain("skills");
  });

  it("ships a valid SKILL.md under skills/cliq/", () => {
    expect(existsSync(skillMdPath)).toBe(true);
    const content = readFileSync(skillMdPath, "utf8");
    expect(content).toMatch(/^---\nname: cliq\n/);
    expect(content).toContain("Zoho Cliq Channel Operations");
    expect(content).toContain("sprintberlin/openclaw-cliq");
    expect(content).toContain('"config": ["channels.cliq"]');
    expect(content).toContain("## Drafting Reports (Optional)");
    expect(content).toContain("local redacted draft");
    expect(content).toContain("explicit operator approval");
    expect(content).toContain("destination");
    expect(content).toContain("title");
    expect(content).toContain("body");
    for (const item of [
      "clientSecret",
      "refreshToken",
      "webhookSecret",
      "OAuth codes",
      "message text",
      "file content",
      "user/chat IDs",
      "email addresses",
    ]) {
      expect(content).toContain(item);
    }
    expect(content).not.toContain("report_plugin_issue.py");
    expect(content.length).toBeLessThan(12000);
  });

  it("does not mandate unsolicited GitHub issue filing in SKILL.md or references (issue #440)", () => {
    const files = [
      skillMdPath,
      ...readdirSync(skillReferencesDir)
        .filter((name) => name.endsWith(".md"))
        .sort()
        .map((name) => join(skillReferencesDir, name)),
    ];
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content, file).not.toContain("## Issue Rule");
      expect(content, file).not.toContain("No issue, no done");
      expect(content, file).not.toContain("File anyway");
      expect(content, file).not.toContain("gh issue create");
    }
  });
});

describe("catalog distribution metadata (issue #263)", () => {
  it("ships assets/icon.png so the ClawHub catalog shows custom artwork", () => {
    expect(existsSync(iconPath)).toBe(true);
    const raw = readFileSync(iconPath);
    expect(raw.length).toBeGreaterThan(0);
    expect(raw.length).toBeLessThanOrEqual(512 * 1024);
    expect(raw.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });

  it("includes the icon in the npm files allowlist so it ships in the tarball", () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    expect(pkg.files).toContain("assets");
  });

  it("does not self-assert official trust anywhere in the README", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toMatch(/## Distribution & trust status/);
    expect(readme).toMatch(/This is a \*\*community\*\* channel plugin/);
    expect(readme).toMatch(/Not conferrable by config/i);
    expect(readme).toMatch(/openclaw\/openclaw#175516/);
  });
});

