import { describe, expect, test } from "vitest";
import { spread, where } from "../src/compress/builder.ts";

const many = (count: number, folder: string) => Array.from({ length: count }, (_, i) => `${folder}/f${i}.ts`);

describe("where a problem is", () => {
  test("one file, however many places", () => {
    expect(spread(["src/a.ts", "src/a.ts", "src/a.ts"])).toBe("in src/a.ts");
  });

  test("one folder: the number of files in it", () => {
    expect(spread(many(60, "src/orders"))).toBe("all in src/orders/ (60 files)");
  });

  test("up to three folders, the largest first, counting places", () => {
    expect(spread([...many(4, "src/reports"), ...many(20, "src/orders"), "src/orders/f0.ts"])).toBe("in src/orders/ (21) and src/reports/ (4)");
    expect(spread(["a.ts", "b.ts", "src/c.ts"])).toBe("in ./ (2) and src/ (1)");
  });

  test("folders as deep as they can be with three at most", () => {
    expect(spread([...many(3, "src/orders/a"), ...many(2, "src/orders/b"), ...many(4, "src/orders/c"), ...many(1, "src/orders/d"), ...many(5, "src/lib/x")])).toBe(
      "in src/orders/ (10) and src/lib/ (5)",
    );
  });

  test("more than three folders under one: the three largest, and the rest counted", () => {
    expect(spread([...many(3, "src/a"), ...many(2, "src/b"), ...many(4, "src/c"), ...many(1, "src/d"), ...many(1, "src/e")])).toBe(
      "in src/c/ (4), src/a/ (3), src/b/ (2) and 2 more folders (2)",
    );
  });

  test("the short form names up to two files, then folders with counts", () => {
    expect(where(["src/a.ts", "src/a.ts"])).toBe("src/a.ts");
    expect(where(["src/a.ts", "src/b.ts", "src/a.ts"])).toBe("src/a.ts, src/b.ts");
    expect(where(many(16, "src/handlers"))).toBe("src/handlers/");
    expect(where([...many(64, "src/handlers"), "src/legacy/retry.js"])).toBe("src/handlers/ 64, src/legacy/ 1");
    expect(where([...many(3, "src/a"), ...many(2, "src/b"), ...many(4, "src/c"), ...many(1, "src/d"), ...many(1, "src/e")])).toBe(
      "src/c/ 4, src/a/ 3, src/b/ 2, 2 more folders 2",
    );
  });
});
