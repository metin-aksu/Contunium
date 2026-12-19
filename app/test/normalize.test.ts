import { describe, expect, it } from "vitest";
import { normalizeOutput } from "../src/store/normalize.ts";

describe("normalizeOutput", () => {
  it("removes color codes and hyperlinks", () => {
    const raw = "\u001b[32m✓\u001b[39m passed \u001b]8;;https://x.dev\u0007link\u001b]8;;\u0007";
    expect(normalizeOutput(raw)).toBe("✓ passed link");
  });

  it("keeps only the final frame of a redrawn progress line", () => {
    expect(normalizeOutput("10%\r50%\r100%\ndone")).toBe("100%\ndone");
    expect(normalizeOutput("building...\r\nok")).toBe("building...\nok");
  });

  it("drops stray control characters but keeps tabs", () => {
    expect(normalizeOutput("a\tb\u0000c\u0008d")).toBe("a\tbcd");
  });
});
