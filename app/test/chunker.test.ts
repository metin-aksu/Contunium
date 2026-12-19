import { describe, expect, it } from "vitest";
import { byteLength, chunkText, cleanHeading } from "../src/store/chunker.ts";

const join = (chunks: { content: string }[]) => chunks.map((c) => c.content).join("");

describe("chunkText", () => {
  it("returns nothing for empty input", () => {
    expect(chunkText("")).toEqual([]);
  });

  it("is lossless: chunks join back to the exact input", () => {
    const inputs = [
      "line\n".repeat(5000),
      "no trailing newline\nsecond",
      "# A\n\npara\n\n## B\n\n```js\ncode\n```\n\ntail",
      "x".repeat(20_000),
      "ğüşıöç çok baytlı ".repeat(1000),
      "😀".repeat(3000),
    ];
    for (const input of inputs) {
      const chunks = chunkText(input, { maxBytes: 512 });
      expect(join(chunks)).toBe(input);
      for (const chunk of chunks) expect(byteLength(chunk.content)).toBeLessThanOrEqual(512);
    }
  });

  it("cuts plain text between lines", () => {
    const input = Array.from({ length: 200 }, (_, i) => `log line number ${i}\n`).join("");
    const chunks = chunkText(input, { maxBytes: 256, format: "text" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.content.endsWith("\n")).toBe(true);
  });

  it("starts a chunk at each markdown heading and records the heading path", () => {
    const md = "# Guide\n\nintro\n\n## Install\n\nrun it\n\n### macOS\n\nbrew\n\n## Usage\n\nuse it\n";
    const chunks = chunkText(md, { format: "markdown" });
    expect(chunks.map((c) => c.heading)).toEqual(["Guide", "Guide > Install", "Guide > Install > macOS", "Guide > Usage"]);
    expect(chunks[2]!.content.startsWith("### macOS")).toBe(true);
  });

  it("ignores heading-like lines inside code fences", () => {
    const md = "# Real\n\n```sh\n# just a comment\necho hi\n```\n\n## Next\n\ntext\n";
    const chunks = chunkText(md, { format: "markdown" });
    expect(chunks.map((c) => c.heading)).toEqual(["Real", "Real > Next"]);
  });

  it("keeps a code fence whole when it fits", () => {
    const fence = "```ts\n" + "const value = 1;\n".repeat(10) + "```\n";
    const md = "# Code\n\n" + "filler paragraph text\n".repeat(8) + "\n" + fence + "\nafter\n";
    const chunks = chunkText(md, { maxBytes: 300, format: "markdown" });
    expect(chunks.some((c) => c.content.includes(fence))).toBe(true);
    expect(join(chunks)).toBe(md);
  });

  it("detects markdown automatically, but not shell scripts", () => {
    const md = "# One\n\ntext\n\n## Two\n\nmore\n";
    expect(chunkText(md)[1]!.heading).toBe("One > Two");
    const script = "#!/bin/sh\n# One\necho a\n# Two\necho b\n";
    expect(chunkText(script).every((c) => c.heading === "")).toBe(true);
  });
});

describe("cleanHeading", () => {
  it("drops permalink anchors and link syntax from docs-site headings", () => {
    expect(cleanHeading("SQLite[#](#sqlite)")).toBe("SQLite");
    expect(cleanHeading("Class: `Database`[#](#class-database)")).toBe("Class: `Database`");
    expect(cleanHeading("See [the guide](https://x.dev/guide) ¶")).toBe("See the guide ¶");
    expect(cleanHeading("[#](#only-anchor)")).toBe("[#](#only-anchor)");
  });

  it("is used for heading paths", () => {
    const md = "# Docs[#](#docs)\n\ntext\n\n## Install[#](#install)\n\nmore\n";
    expect(chunkText(md)[1]!.heading).toBe("Docs > Install");
  });
});
