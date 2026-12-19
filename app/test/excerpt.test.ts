import { describe, expect, it } from "vitest";
import { excerpt } from "../src/shared/excerpt.ts";

const lines = (count: number, make: (i: number) => string) => Array.from({ length: count }, (_, i) => make(i + 1)).join("\n");

describe("excerpt", () => {
  it("returns text that fits unchanged", () => {
    expect(excerpt("one\ntwo\n", 100)).toBe("one\ntwo");
  });

  it("keeps the start, problem lines from the middle with context, and the end", () => {
    const text = lines(5000, (i) => (i === 2500 ? "FAIL src/refund.test.ts > refunds the order" : `ok ${i}`));
    const out = excerpt(text, 2000);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2000);
    expect(out).toMatch(/^Start:\nok 1\nok 2\n/);
    expect(out).toContain("Lines that look like problems (1):\nok 2499\nFAIL src/refund.test.ts > refunds the order\nok 2501");
    expect(out).toMatch(/End \(\d+ lines before it not shown\):\n[\s\S]*ok 5000$/);
  });

  it("shows how many problem lines fit when there are too many", () => {
    const text = lines(5000, (i) => (i % 10 === 0 ? `error: case ${i} broke` : `step ${i}`));
    const out = excerpt(text, 1500);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(1500);
    expect(out).toMatch(/Lines that look like problems \(\d+ of \d+\):/);
  });

  it("shows only the start and the end when nothing looks like a problem", () => {
    const out = excerpt(lines(3000, (i) => `row ${i}`), 1000);
    expect(out).not.toContain("problems");
    expect(out).toMatch(/^Start:\nrow 1\n/);
    expect(out).toMatch(/row 3000$/);
  });

  it("looks for problems past a prefix every line has", () => {
    // npm puts "npm error " before every line of a failed script; turbo puts the task's name.
    const npm = lines(3000, (i) => (i === 1500 ? "npm error Error: libvips 8.17 is required" : i % 100 === 0 ? "npm error" : `npm error checking step ${i}`));
    const out = excerpt(npm, 1000);
    expect(out).toContain("Lines that look like problems (1):\nnpm error checking step 1499\nnpm error Error: libvips 8.17 is required\n");
    expect(excerpt(lines(3000, (i) => (i === 1500 ? "orders:test: FAIL src/a.test.ts" : `orders:test: ok ${i}`)), 1000)).toContain("orders:test: FAIL src/a.test.ts");
  });

  it("cuts lines that are too long to show", () => {
    const out = excerpt(`${"x".repeat(50_000)}\n${"y".repeat(50_000)}`, 2000);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2000);
    expect(out).toContain("…");
  });
});
