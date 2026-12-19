import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compressTsc } from "../src/compress/tsc.ts";
import { byteLength } from "../src/store/chunker.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));
const TSC = readdirSync(FIXTURES).filter((name) => name.startsWith("tsc-") && name.endsWith(".txt"));

const ERROR = /^(?:\S.*?(?:\(\d+,\d+\):|:\d+:\d+ -) )?error TS\d+: /;
const PLACE = /^\S.*?(?:\(\d+,\d+\):|:\d+:\d+ -) (?=error TS)/;
const errorLines = (text: string) => text.split("\n").filter((line) => ERROR.test(line));
/** Errors the view counts instead of showing: different ones, and the places an error shown repeats at. */
const counted = (view: string) =>
  [...view.matchAll(/^… (?:(\d+) more errors? not shown|\d+ places in all have this error(?:, [^;\n]*)?; (\d+) of them not shown)$/gm)].reduce(
    (sum, match) => sum + Number(match[1] ?? match[2]),
    0,
  );
/** How many places have each message. */
function places(text: string): Map<string, number> {
  const count = new Map<string, number>();
  for (const line of errorLines(text)) count.set(line.replace(PLACE, ""), (count.get(line.replace(PLACE, "")) ?? 0) + 1);
  return count;
}

/** Each different error once, where it first comes: its line, its reason, and what related places say. */
function firstOfEach(text: string): Array<{ header: string; words: string[] }> {
  const lines = text.split("\n");
  const seen = new Set<string>();
  const found: Array<{ header: string; words: string[] }> = [];
  lines.forEach((header, i) => {
    if (!ERROR.test(header)) return;
    let end = i + 1;
    while (end < lines.length && !ERROR.test(lines[end]!) && !/^(?:Found \d|Errors {2}Files)/.test(lines[end]!)) end++;
    const body = lines.slice(i + 1, end);
    const reason: string[] = [];
    for (const line of body) {
      if (!/^ {2}/.test(line)) break;
      reason.push(line);
    }
    // 7.0: "  src/types.ts:5:39 - 'id' is declared here."; 5.9: the place, then the words under its code.
    const related = body.slice(reason.length).filter((line) => /^ {2}\S.*:\d+:\d+(?: - |$)/.test(line) || /^ {4}[^\s\d~.]/.test(line));
    const key = [header.replace(PLACE, ""), ...reason, ...related].join("\n");
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ header, words: [...reason, ...related] });
  });
  return found;
}

describe("tsc compressor on real output", () => {
  test("the fixtures cover plain and --pretty output of TypeScript 5.9 and 7.0", () => {
    expect(TSC.length).toBeGreaterThanOrEqual(5);
  });

  describe.each([4096, 2300, 1024])("at %i bytes", (budget) => {
    test.each(TSC)("%s: fits, keeps the summary, and shows or counts every error", (file) => {
      const text = fixture(file);
      const view = compressTsc(text, budget)!;
      expect(view).not.toBeNull();
      expect(byteLength(view)).toBeLessThanOrEqual(budget);
      for (const line of text.split("\n").filter((line) => /^Found \d+ errors?\b/.test(line))) expect(view).toContain(line);

      const shown = errorLines(view);
      expect(shown.length + counted(view)).toBe(errorLines(text).length);
      // The errors shown are in tsc's order.
      expect(errorLines(text).filter((line) => shown.includes(line))).toEqual(shown);
      // An error's places are all shown or only the first, which says how many there are.
      const inView = places(view);
      for (const [message, total] of places(text)) {
        const n = inView.get(message) ?? 0;
        expect([0, 1, total]).toContain(n);
        if (n === 0 || total === 1) continue;
        const first = shown.find((line) => line.replace(PLACE, "") === message)!;
        const note = view.slice(view.indexOf(first)).split("\n").find((line) => line.startsWith("… "))!;
        expect(note).toMatch(new RegExp(`^… ${total} places in all have this error, (?:in|all in) \\S`));
        if (n === 1) expect(note.endsWith(`; ${total - 1} of them not shown`)).toBe(true);
        else expect(note).not.toContain("not shown");
      }
    });
  });

  test.each(TSC)("%s: at the reply size every different error is there with its reason and related places", (file) => {
    const text = fixture(file);
    const view = compressTsc(text, 4096)!;
    expect(view).not.toMatch(/more errors? not shown/);
    for (const { header, words } of firstOfEach(text)) {
      expect(view).toContain(header);
      const after = view.slice(view.indexOf(header));
      for (const line of words) expect(after).toContain(line);
    }
  });
});

describe("tsc compressor: what it shortens", () => {
  test("an error a change left at many places is shown once and says how many places have it; the others come all together or not at all", () => {
    const text = fixture("tsc-large.txt");
    expect(text.match(/error TS2339: Property 'total' does not exist on type 'Order'\./g)).toHaveLength(60);
    const view = compressTsc(text, 4096)!;
    expect(view).toContain("src/orders/order1.ts(4,74): error TS2339: Property 'total' does not exist on type 'Order'.\n… 60 places in all have this error, all in src/orders/ (60 files); 59 of them not shown\n");
    expect(view.match(/error TS2339/g)).toHaveLength(1);
    // The six places of a smaller one fit: all of them, in tsc's order.
    expect(view).toContain(
      "src/orders/order10.ts(4,22): error TS18048: 'order.customer' is possibly 'undefined'.\n… 6 places in all have this error, all in src/orders/ (6 files)\nsrc/orders/order20.ts(4,22): error TS18048: 'order.customer' is possibly 'undefined'.\n",
    );
    expect(view.match(/error TS18048/g)).toHaveLength(6);
    expect(compressTsc(text, 1024)).toContain("src/orders/order10.ts(4,22): error TS18048: 'order.customer' is possibly 'undefined'.\n… 6 places in all have this error, all in src/orders/ (6 files); 5 of them not shown\n");
  });

  test("with every different error shown and places left out, a last line says that is all there is", () => {
    const ALL = "… every different error is shown above; the places left out repeat one of them";
    for (const file of TSC) {
      const text = fixture(file);
      const view = compressTsc(text, 4096)!;
      // The small fixtures fit whole.
      expect(view.endsWith(`\n${ALL}`)).toBe(file.startsWith("tsc-large"));
      expect(byteLength(view)).toBeLessThanOrEqual(4096);
      // Errors left out, or nothing left out: no such line.
      expect(compressTsc(text, 1024)).not.toContain(ALL);
      expect(compressTsc(text, 100_000)).not.toContain(ALL);
    }
    // Every error is shown, but not every reason: no such line either.
    const reason = (i: number) => `  Type '{ id: number; note${i}: string; }' is not assignable to type 'Order'.`;
    const lines = Array.from({ length: 6 }, (_, i) => `src/a${i}.ts(1,7): error TS2322: Type 'X${i}' is not assignable to type 'Order'.\n${reason(i)}`);
    lines.push(...Array.from({ length: 5 }, (_, i) => `src/b${i}.ts(3,9): error TS2304: Cannot find name 'Order'.`));
    const view = compressTsc(lines.join("\n"), 700)!;
    expect(errorLines(view).length).toBeGreaterThanOrEqual(7);
    expect(view).not.toContain(reason(5));
    expect(view).not.toContain(ALL);
  });

  test("the code frames of the places an error repeats at come all together or not at all", () => {
    const view = compressTsc(fixture("tsc-large-pretty.txt"), 4096)!;
    expect(view).toContain(
      "… 6 places in all have this error, all in src/orders/ (6 files)\nsrc/orders/order20.ts:4:22 - error TS18048: 'order.customer' is possibly 'undefined'.\nsrc/orders/order30.ts:4:22 - error TS18048",
    );
  });

  test("the reason of an error that repeats goes in before the reasons of the others", () => {
    const reason = (i: number) => `  Type '{ id: number; note${i}: string; }' is not assignable to type 'Order'.\n    Object literal may only specify known properties, and 'note${i}' does not exist in type 'Order'.`;
    const single = Array.from({ length: 8 }, (_, i) => `src/a${i}.ts(1,7): error TS2322: Type 'X${i}' is not assignable to type 'Order'.\n${reason(i)}`);
    const shared = (i: number) => `src/b${i}.ts(3,9): error TS2345: Argument of type 'Draft' is not assignable to parameter of type 'Order'.\n  Property 'grandTotal' is missing in type 'Draft' but required in type 'Order'.`;
    const text = [...single, shared(1), shared(2), shared(3)].join("\n");
    const view = compressTsc(text, 1200)!;
    expect(view.endsWith(`${shared(1)}\n… 3 places in all have this error, all in src/ (3 files); 2 of them not shown\n… errors by code: TS2322 8 [src/], TS2345 3 [src/]\n… 11 errors in all, in 11 files`)).toBe(true);
    expect(view).toContain(reason(0));
    expect(view).not.toContain(reason(7));
  });

  test("code frames go in last; what a related place says goes in with the reason", () => {
    const text = fixture("tsc-large-pretty.txt");
    const view = compressTsc(text, 4096)!;
    expect(view).toContain("src/reports/report5.ts:2:22 - error TS2554: Expected 2 arguments, but got 1.\n\n  src/money.ts:5:31 - An argument for 'b' was not provided.");
    expect(view).not.toContain("5 export function add(a: Money, b: Money): Money {");
    const whole = compressTsc(text, 100_000)!;
    expect(whole).toContain("2 export const total = add({ amount: 1, currency: \"EUR\" });\n                       ~~~\n\n  src/money.ts:5:31 - An argument for 'b' was not provided.\n    5 export function add(a: Money, b: Money): Money {");
  });

  test("TypeScript 5.9 prints what a related place says under its code: it stays with the place", () => {
    const text = fixture("tsc-large-ts5-pretty.txt");
    expect(compressTsc(text, 3000)).toContain("  src/types.ts:5:39\n    'subject' is declared here.");
    // With room for code frames, the place's code comes between the place and its words.
    expect(compressTsc(text, 4500)).toContain(
      "  src/types.ts:5:39\n    5 export interface Ticket { id: string; subject: string }\n                                            ~~~~~~~\n    'subject' is declared here.",
    );
  });

  test("the count stays; the table of errors per file goes in last", () => {
    const text = fixture("tsc-large-pretty.txt");
    const view = compressTsc(text, 4096)!;
    expect(view).toMatch(/\nFound 102 errors in 70 files\.\n… errors by code: TS2339 60 \[src\/orders\/\], [^\n]+\n… every different error/);
    expect(view).not.toContain("Errors  Files");
    expect(compressTsc(text, 100_000)).toContain("Found 102 errors in 70 files.\n\nErrors  Files\n     2  src/orders/order1.ts:2\n");
  });

  test("repeats left out between other errors leave no lines of their own", () => {
    const lines = ["src/a.ts(1,1): error TS2304: Cannot find name 'Order'."];
    for (let i = 1; i <= 40; i++) {
      lines.push(`src/b${i}.ts(2,3): error TS2322: Type 'string${i}' is not assignable to type 'number'.`);
      lines.push(`src/c${i}.ts(1,1): error TS2304: Cannot find name 'Order'.`);
    }
    const view = compressTsc(lines.join("\n"), 600)!;
    expect(view).toMatch(/^src\/a\.ts\(1,1\): error TS2304: Cannot find name 'Order'\.\n… 41 places in all have this error, all in src\/ \(41 files\); 40 of them not shown\nsrc\/b1\.ts/);
    expect(view).toMatch(/\nsrc\/b\d+\.ts[^\n]*\n… \d+ more errors not shown\n… errors by code: TS2304 41 \[src\/\], TS2322 40 \[src\/\]\n… 81 errors in all, in 81 files$/);
    expect(errorLines(view).length + counted(view)).toBe(81);
  });

  test("with errors left out, a line counts them by code, with their folders", () => {
    const view = compressTsc(fixture("tsc-large.txt"), 4096)!;
    expect(view).toContain(
      "\n… errors by code: TS2339 60 [src/orders/], TS2305 24 [src/orders/], TS18048 6 [src/orders/], TS2322 3 [src/reports/], TS7006 3 [src/reports/report6.ts], " +
        "TS2741 2 [src/reports/report1.ts, src/reports/report3.ts], TS2769 1 [src/reports/report4.ts], TS2554 1 [src/reports/report5.ts], TS2307 1 [src/reports/report7.ts], TS2578 1 [src/reports/report9.ts]\n",
    );
    // Short of room, the codes with the fewest errors lose their folders, then their place in the line, and are counted.
    const line = (budget: number) => compressTsc(fixture("tsc-large.txt"), budget)!.split("\n").find((l) => l.startsWith("… errors by code"));
    expect(line(1000)).toMatch(/^… errors by code: TS2339 60 \[src\/orders\/\], .*TS2578 1$/);
    expect(line(400)).toMatch(/^… errors by code: TS2339 60, TS2305 24, .*, and \d+ more codes$/);
    // Nothing left out, or a single code: no such line.
    expect(compressTsc(fixture("tsc-large.txt"), 100_000)).not.toContain("errors by code");
    const one = Array.from({ length: 30 }, (_, i) => `src/a${i}.ts(1,1): error TS2304: Cannot find name 'Order${i}'.`).join("\n");
    expect(compressTsc(one, 600)).not.toContain("errors by code");
  });

  test("with errors left out, the view says how many there are, unless tsc did", () => {
    const view = compressTsc(fixture("tsc-large.txt"), 4096)!;
    expect(view.split("\n").slice(-2)).toEqual(["… 102 errors in all, in 70 files", "… every different error is shown above; the places left out repeat one of them"]);
    expect(compressTsc(fixture("tsc-large.txt"), 2300)!.split("\n").at(-1)).toBe("… 102 errors in all, in 70 files");
    expect(compressTsc(fixture("tsc-large-pretty.txt"), 2300)).not.toContain("errors in all");
    expect(compressTsc(fixture("tsc-errors.txt"), 64 * 1024)).not.toContain("in all,");
  });

  test("an error with no place, and other tools' lines, stay as they are", () => {
    const text = `> shop@1.0.0 typecheck\n> tsc --noEmit\n\nerror TS5083: Cannot read file '/home/dev/shop/tsconfig.base.json'.\nsrc/a.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.\n ELIFECYCLE  Command failed with exit code 1.\n`;
    expect(compressTsc(text, 4096)).toBe(text.trimEnd());
  });

  test("watch mode keeps its count", () => {
    const text = `[10:00:00 AM] Starting compilation in watch mode...\n\nsrc/a.ts:1:7 - error TS2322: Type 'number' is not assignable to type 'string'.\n\n1 const a: string = 1;\n        ~\n\n[10:00:01 AM] Found 1 error. Watching for file changes.\n`;
    const view = compressTsc(text, 4096)!;
    expect(view).toContain("src/a.ts:1:7 - error TS2322");
    expect(view).toContain("[10:00:01 AM] Found 1 error. Watching for file changes.");
  });

  test("text with no tsc errors is left to the caller", () => {
    expect(compressTsc("hello\nworld\n", 4096)).toBeNull();
  });

  test("a huge run is shortened quickly", () => {
    const one = fixture("tsc-large.txt");
    const text = Array.from({ length: 200 }, (_, i) => one.replaceAll("src/", `packages/p${i}/src/`)).join("\n"); // ~2.2 MB
    const started = performance.now();
    const view = compressTsc(text, 4096)!;
    expect(byteLength(view)).toBeLessThanOrEqual(4096);
    expect(errorLines(view).length + counted(view)).toBe(errorLines(text).length);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
