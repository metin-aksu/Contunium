import { describe, expect, it } from "vitest";
import { buildFtsQueries, buildSnippet, gramTerms, reciprocalRankFusion, wordTerms } from "../src/store/search.ts";

describe("query building", () => {
  it("quotes every term, so FTS5 operators are plain text", () => {
    const q = buildFtsQueries('refund AND "NEAR" -x:y');
    expect(q.wordsAny).toBe('"refund" OR "and" OR "near" OR "x" OR "y"');
    expect(q.wordsAll).toBe('"refund" "and" "near" "x" "y"');
  });

  it("keeps paths and identifiers whole for the substring index", () => {
    expect(gramTerms("error in src/auth.ts: ERR_MODULE_NOT_FOUND")).toEqual(["error", "src/auth.ts", "err_module_not_found"]);
  });

  it("returns empty queries for empty input", () => {
    expect(buildFtsQueries("  ?! ")).toEqual({ wordsAll: null, wordsAny: null, grams: [] });
  });

  it("turns pieces into LIKE patterns", () => {
    expect(buildFtsQueries("src/auth.ts 100%").grams).toEqual(["%src/auth.ts%", "%100_%"]);
  });

  it("handles Turkish text", () => {
    expect(wordTerms("Ödeme İADE testi")).toEqual(["odeme", "iade", "testi"]);
  });
});

describe("reciprocalRankFusion", () => {
  it("ranks ids found in several lists first", () => {
    const scores = reciprocalRankFusion([[1, 2, 3], [3, 1], [3]]);
    const order = [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    expect(order).toEqual([3, 1, 2]);
  });
});

describe("buildSnippet", () => {
  it("returns short content unchanged", () => {
    expect(buildSnippet("a\nb\n", "a", 100)).toBe("a\nb");
  });

  it("shows the matching lines with context and marks gaps", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `ok line ${i}`);
    lines[50] = "FAIL src/payment-refund.test.ts";
    const snippet = buildSnippet(lines.join("\n"), "payment-refund", 120);
    expect(snippet).toContain("FAIL src/payment-refund.test.ts");
    expect(snippet).toContain("ok line 49");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
  });

  it("shortens a single matching line that is over budget", () => {
    const content = `${"x".repeat(50)}\n${"needle ".repeat(100)}\n${"y".repeat(50)}`;
    const snippet = buildSnippet(content, "needle", 80);
    expect(snippet).toContain("needle");
    expect(Buffer.byteLength(snippet)).toBeLessThan(120);
  });
});
