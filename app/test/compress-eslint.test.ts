import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compressEslint } from "../src/compress/eslint.ts";
import { byteLength } from "../src/store/chunker.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));
const WITH_PROBLEMS = ["eslint-problems.txt", "eslint-large.txt"];

const PROBLEM = /^\s+\d+:\d+\s+(error|warning)\s+(.*?)(?:\s{2,}(\S+))?$/;
const MARKER = /^… (\d+) more (error|warning)s? not shown$/;
const ALL = "… every rule broken is shown above; the problems left out break one of them";

/** Each problem with the name of its file: the nearest line above it that is not indented. */
function problems(text: string): Array<{ file: string; line: string; severity: string; rule: string }> {
  const found: Array<{ file: string; line: string; severity: string; rule: string }> = [];
  let file = "";
  for (const line of text.split("\n")) {
    const problem = PROBLEM.exec(line);
    if (problem) found.push({ file, line, severity: problem[1]!, rule: problem[3] ?? problem[2]! });
    else if (line.trim() && !/^\s|^…/.test(line)) file = line;
  }
  return found;
}

const counted = (view: string, severity: string) =>
  view
    .split("\n")
    .map((line) => MARKER.exec(line))
    .filter((match) => match?.[2] === severity)
    .reduce((sum, match) => sum + Number(match![1]), 0);

const key = (problem: { file: string; line: string }) => `${problem.file}\n${problem.line}`;

describe("eslint compressor on real output", () => {
  describe.each([4096, 2300, 1024])("at %i bytes", (budget) => {
    test.each(WITH_PROBLEMS)("%s: fits, keeps the summary, and shows or counts every problem under its own file", (file) => {
      const text = fixture(file);
      const view = compressEslint(text, budget)!;
      expect(byteLength(view)).toBeLessThanOrEqual(budget);
      for (const line of text.split("\n").filter((line) => /^✖ |potentially fixable/.test(line))) expect(view).toContain(line);

      const all = problems(text);
      const shown = problems(view);
      for (const severity of ["error", "warning"]) {
        const total = all.filter((problem) => problem.severity === severity).length;
        expect(shown.filter((problem) => problem.severity === severity).length + counted(view, severity), severity).toBe(total);
      }
      // In ESLint's order, each under the name of its own file.
      const order = all.map(key);
      let at = -1;
      for (const problem of shown) {
        const next = order.indexOf(key(problem), at + 1);
        expect(next, key(problem)).toBeGreaterThan(at);
        at = next;
      }
    });
  });

  test("at the reply size every rule broken is shown at its first place, and the last lines count problems by rule", () => {
    const text = fixture("eslint-large.txt");
    const view = compressEslint(text, 4096)!;
    const shown = new Set(problems(view).map(key));
    const firsts = new Map<string, string>();
    for (const problem of problems(text)) if (!firsts.has(`${problem.severity} ${problem.rule}`)) firsts.set(`${problem.severity} ${problem.rule}`, key(problem));
    for (const first of firsts.values()) expect(shown, first).toContain(first);
    expect(view.endsWith(
      [
        "✖ 341 problems (104 errors, 237 warnings)",
        "  11 errors and 209 warnings potentially fixable with the `--fix` option.",
        "… errors by rule: no-unused-vars 65 [src/handlers/ 64, src/legacy/ 1], eqeqeq 16 [src/handlers/], no-var 11 [src/handlers/], no-cond-assign 2 [src/legacy/audit.js, src/legacy/cache.js], no-constant-condition 2 [src/legacy/audit.js, src/legacy/cache.js], (no rule) 2 [src/legacy/broken.js, src/legacy/export.js], no-undef 2 [src/legacy/session.js], no-dupe-keys 1 [src/legacy/config.js], no-prototype-builtins 1 [src/legacy/owners.js], no-unreachable 1 [src/legacy/report.js], no-empty 1 [src/legacy/retry.js]",
        "… warnings by rule: prefer-const 160 [src/handlers/], curly 49 [src/handlers/ 47, src/legacy/ 2], no-console 28 [src/handlers/ 26, src/legacy/ 2]",
        ALL,
      ].join("\n"),
    )).toBe(true);
  });

  test("output that fits stays as it is, with no counts by rule", () => {
    const text = fixture("eslint-problems.txt"); // stylish starts with a blank line
    expect(compressEslint(text, 4096)).toBe(text.trim());
  });
});

describe("eslint compressor: what it shortens", () => {
  test("problems left out of a file that is shown are counted at its end, not between its lines", () => {
    for (const budget of [4096, 2300, 1024]) {
      const lines = compressEslint(fixture("eslint-large.txt"), budget)!.split("\n");
      lines.forEach((line, i) => {
        if (MARKER.test(line)) expect(PROBLEM.test(lines[i + 1] ?? ""), `${budget}: ${lines[i + 1]}`).toBe(false);
      });
    }
  });

  test("a file whose problems are all left out leaves no name behind", () => {
    const lines = compressEslint(fixture("eslint-large.txt"), 1024)!.split("\n");
    lines.forEach((line, i) => {
      if (line.startsWith("/home/dev/shop/")) expect(lines[i + 1]).toMatch(PROBLEM);
    });
  });

  test("the counts say where each rule's problems are, from the folder all files are in; short of room, the folders go first", () => {
    const tally = (budget: number) => compressEslint(fixture("eslint-large.txt"), budget)!.split("\n").filter((line) => line.includes(" by rule: "));
    expect(tally(4096)[1]).toBe("… warnings by rule: prefer-const 160 [src/handlers/], curly 49 [src/handlers/ 47, src/legacy/ 2], no-console 28 [src/handlers/ 26, src/legacy/ 2]");
    // Less room: the rules with the fewest problems lose their folders before any rule is dropped.
    const shorter = tally(2000);
    expect(shorter.join("\n")).toContain("no-unused-vars 65 [src/handlers/ 64, src/legacy/ 1]");
    expect(shorter[0]).toMatch(/, no-empty 1$/);
    expect(tally(1024).join("\n")).not.toContain("[");
  });

  test("short of room, the rules with the fewest problems give way in the counts, and no line says every rule is shown", () => {
    const view = compressEslint(fixture("eslint-large.txt"), 1024)!;
    expect(byteLength(view)).toBeLessThanOrEqual(1024);
    expect(view).toMatch(/^… errors by rule: no-unused-vars 65, eqeqeq 16, no-var 11, .*, and \d+ more rules$/m);
    expect(view).toContain("… warnings by rule: prefer-const 160, curly 49, no-console 28");
    expect(view).not.toContain(ALL);
  });

  test("parsing errors have no rule: each one is shown, and they are counted together", () => {
    const view = compressEslint(fixture("eslint-large.txt"), 4096)!;
    expect(view).toContain("/home/dev/shop/src/legacy/broken.js\n  2:40  error  Parsing error: Unexpected token )");
    expect(view).toContain("/home/dev/shop/src/legacy/export.js\n  3:9  error  Parsing error: Identifier 'header' has already been declared");
    expect(view).toContain(", (no rule) 2 [src/legacy/broken.js, src/legacy/export.js], ");
  });

  test("a rule with a plugin's name, and one broken as an error and as a warning, are counted apart by severity", () => {
    const file = (n: number) =>
      [
        `/home/dev/app/src/f${n}.ts`,
        `  1:7   error    'a${n}' is assigned a value but never used  @typescript-eslint/no-unused-vars`,
        `  2:1   ${n % 2 ? "error  " : "warning"}  Unexpected console statement             no-console`,
        `  3:1   warning  Unexpected any. Specify a different type    @typescript-eslint/no-explicit-any`,
      ].join("\n");
    const text = `${Array.from({ length: 40 }, (_, i) => file(i + 1)).join("\n\n")}\n\n✖ 120 problems (60 errors, 60 warnings)\n`;
    const view = compressEslint(text, 1500)!;
    expect(view).toContain("… errors by rule: @typescript-eslint/no-unused-vars 40 [src/], no-console 20 [src/]");
    expect(view).toContain("… warnings by rule: @typescript-eslint/no-explicit-any 40 [src/], no-console 20 [src/]");
    expect(view).toContain("  2:1   warning  Unexpected console statement             no-console");
    expect(view.endsWith(ALL)).toBe(true);
  });

  test("the lines of a package script and ESLint's own limit stay", () => {
    const text = `> shop@1.0.0 lint\n> eslint src --max-warnings 0\n\n/home/dev/shop/src/a.js\n  1:7  warning  'a' is never reassigned. Use 'const' instead  prefer-const\n\n✖ 1 problem (0 errors, 1 warning)\n  0 errors and 1 warning potentially fixable with the \`--fix\` option.\n\nESLint found too many warnings (maximum: 0).\n`;
    expect(compressEslint(text, 4096)).toBe(text.trimEnd());
    const many = text.replace(/\/home[^\n]*\n[^\n]*\n/, Array.from({ length: 80 }, (_, i) => `/home/dev/shop/src/a${i}.js\n  1:7  warning  'a' is never reassigned. Use 'const' instead  prefer-const\n`).join("\n"));
    const view = compressEslint(many, 1024)!;
    expect(view).toContain("> eslint src --max-warnings 0");
    expect(view).toContain("ESLint found too many warnings (maximum: 0).");
  });

  test("output with no problems is left to the caller", () => {
    expect(compressEslint(fixture("eslint-noconfig.txt"), 4096)).toBeNull();
    expect(compressEslint("hello\nworld\n", 4096)).toBeNull();
  });

  test("a huge run is shortened quickly", () => {
    const one = fixture("eslint-large.txt").split("\n✖")[0]!;
    const text = `${Array.from({ length: 70 }, (_, i) => one.replaceAll("/home/dev/shop/", `/home/dev/p${i}/`)).join("\n\n")}\n\n✖ 23870 problems (7280 errors, 16590 warnings)\n`; // ~2.2 MB
    const started = performance.now();
    const view = compressEslint(text, 4096)!;
    expect(performance.now() - started).toBeLessThan(2000);
    expect(byteLength(view)).toBeLessThanOrEqual(4096);
    expect(problems(view).length + counted(view, "error") + counted(view, "warning")).toBe(problems(text).length);
    expect(view).toContain("… errors by rule: no-unused-vars 4550 [dev/p0/ 65, dev/p1/ 65, dev/p2/ 65, 67 more folders 4355], eqeqeq 1120 [");
  });
});
