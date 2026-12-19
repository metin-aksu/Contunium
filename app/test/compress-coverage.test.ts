import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compress } from "../src/compress/index.ts";
import { coverageEnd, THRESHOLD } from "../src/compress/coverage.ts";
import { compressJest } from "../src/compress/jest.ts";
import { byteLength } from "../src/store/chunker.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));
const COVERAGE = readdirSync(FIXTURES).filter((name) => name.startsWith("coverage-") && name.endsWith(".txt"));
const command = (name: string) => (name.includes("jest") ? "npx jest --coverage" : "npx vitest run --coverage");

const ROW = /^( *)(\S.*?)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/;
const rows = (text: string) => text.split("\n").filter((line) => ROW.test(line));
const files = (text: string) => rows(text).filter((line) => /\.\w+$/.test(ROW.exec(line)![2]!));
/** A row as the view shows it: Istanbul's padding left out. */
const squeezed = (line: string) => line.replace(/\s*\|\s*/g, " | ").trimEnd();
const full = (line: string) => ROW.exec(line)!.slice(3, 7).every((value) => Number(value) === 100);
const covered = (line: string) => Number(ROW.exec(line)![6]);
const sum = (view: string, pattern: RegExp) => [...view.matchAll(pattern)].reduce((total, match) => total + Number(match[1]), 0);

describe("coverage tables", () => {
  test("there are coverage outputs to test", () => {
    expect(COVERAGE.length).toBeGreaterThanOrEqual(4);
  });

  for (const name of COVERAGE) {
    for (const budget of [4096, 2300, 1024]) {
      test(`${name} at ${budget}: fits, keeps the thresholds, and shows or counts every file`, () => {
        const text = fixture(name);
        const view = compress(text, command(name), budget)!;
        expect(byteLength(view)).toBeLessThanOrEqual(budget);
        for (const line of text.split("\n").filter((line) => THRESHOLD.test(line))) expect(view).toContain(line);

        const below = files(text).filter((line) => !full(line));
        const shown = below.filter((line) => view.split("\n").includes(squeezed(line)));
        expect(shown.length + sum(view, /^… (\d+) more files? below 100% not shown$/gm)).toBe(below.length);
        // The files at 100%: all of them, or a count.
        const atFull = files(text).filter(full);
        const fullShown = files(view).filter(full);
        if (fullShown.length) expect(fullShown).toEqual(atFull.map(squeezed));
        else if (atFull.length) expect(view).toContain(`… ${atFull.length} files at 100% not listed`);
      });
    }
  }

  test("the least covered files go in first", () => {
    for (const name of COVERAGE) {
      const text = fixture(name);
      const view = compress(text, command(name), 2300)!;
      const shown = new Set(files(view));
      const below = files(text)
        .filter((line) => !full(line))
        .map(squeezed);
      const lowestLeftOut = Math.min(...below.filter((line) => !shown.has(line)).map(covered));
      const highestShown = Math.max(...below.filter((line) => shown.has(line)).map(covered));
      expect(highestShown).toBeLessThanOrEqual(lowestLeftOut);
    }
  });

  test("with room, the whole table goes in, its rows in order and every value kept", () => {
    const text = fixture("coverage-jest.txt");
    const view = compress(text, "npx jest --coverage", 64 * 1024)!;
    expect(rows(view)).toEqual(rows(text).map(squeezed));
    expect(view).not.toContain("at 100% not listed");
    expect(view).not.toContain("not shown");
  });

  test("a row loses its padding and nothing else", () => {
    const view = compress(fixture("coverage-jest-agent.txt"), "npx jest --coverage", 4096)!;
    expect(view).toContain("---|---|---|---|---|---\nFile | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s\n---|---|---|---|---|---\nAll files | 68 | 61.66 | 73.33 | 70 |\n billing | 68 | 61.66 | 73.33 | 70 |\n  m5.js | 50 | 33.33 | 66.66 | 57.14 | 7-9\n");
  });

  test("a folder is shown only with a file of it", () => {
    const view = compress(fixture("coverage-jest.txt"), "npx jest --coverage", 2300)!;
    const lines = view.split("\n");
    lines.forEach((line, i) => {
      if (!ROW.test(line) || ROW.exec(line)![1] !== " ") return;
      const next = lines[i + 1] === undefined || /^… \d+ more files? below/.test(lines[i + 1]!) ? lines[i + 2] : lines[i + 1];
      expect(next).toMatch(/^ {2}\S+\.\w+\s*\|/);
    });
  });

  test("the head of the table, its first row and Vitest's summary stay", () => {
    const view = compress(fixture("coverage-vitest-agent.txt"), "npx vitest run --coverage", 2300)!;
    expect(view).toContain(" % Coverage report from v8\n---|---|---|---|---|---\nFile | % Stmts |");
    expect(view).toContain("All files | 65.55 | 61.66 | 73.33 | 66.66 |");
    expect(view).toContain("=============================== Coverage summary ===============================\nStatements   : 65.55% ( 590/900 )");
  });

  test("every threshold message Jest and Vitest print is kept", () => {
    const messages = [
      "ERROR: Coverage for lines (66.66%) does not meet global threshold (90%)",
      "ERROR: Uncovered lines (12) exceed global threshold (10)",
      'Jest: Coverage for lines (70%) does not meet "global" threshold (90%)',
      "Jest: Uncovered count for lines (12) exceeds global threshold (10)",
      'Jest: "global" coverage threshold for lines (90%) not met: 70%',
      "Jest: Coverage data for ./src/legacy/ was not found.",
    ];
    for (const message of messages) expect(THRESHOLD.test(message), message).toBe(true);
    const text = fixture("coverage-jest-agent.txt").replace(/^Jest: Coverage for lines .*$/m, messages[3]!);
    expect(compress(text, "npx jest --coverage", 1024)).toContain(messages[3]);
  });

  test("a table cut short, or with its file rows taken out, is still shortened", () => {
    const lines = fixture("coverage-jest-agent.txt").split("\n");
    const folders = lines.filter((line) => !/^ {2}\S+\.js\s/.test(line)).join("\n"); // grep -v on the file rows
    expect(compress(folders, "npx jest --coverage", 1024)).toContain("All files | 68 | 61.66 | 73.33 | 70 |");
    // head -12: the table alone has nothing of Jest's to tell it by, but its compressor still takes it.
    const cut = lines.slice(0, 12).join("\n");
    expect(compressJest(cut, 1024)).toContain(" billing | 68 | 61.66 | 73.33 | 70 |");
  });

  test("a compressor that fails gives no view, and the caller falls back to an excerpt", () => {
    const broken = new Proxy({}, { get: () => { throw new Error("boom"); } }) as unknown as string;
    expect(compress(broken, "npx jest", 1024)).toBeNull();
  });

  test("a rule alone is not a table", () => {
    expect(coverageEnd(["-----|-----", "hello"], 0)).toBe(0);
    expect(coverageEnd(["File | % Stmts |"], 0)).toBe(0);
  });
});
