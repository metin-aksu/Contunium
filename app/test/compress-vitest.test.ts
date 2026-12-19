import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compress } from "../src/compress/index.ts";
import { compressVitest } from "../src/compress/vitest.ts";
import { byteLength } from "../src/store/chunker.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));
const VITEST = readdirSync(FIXTURES).filter((name) => name.startsWith("vitest-") && name.endsWith(".txt"));

const lines = (text: string) => text.split("\n");
const failLines = (text: string) => lines(text).filter((line) => /^ FAIL {2}\S/.test(line));
const errorLines = (text: string) => lines(text).filter((line) => /^[A-Z]\w*(?:Error|Exception): /.test(line));
const summaryLines = (text: string) => lines(text).filter((line) => /^\s*(?:Test Files|Tests|Errors)\s{2,}\d/.test(line));
/** Failed tests the output counts instead of naming: "… 38 more tests failed the same way", "… 3 more failures not shown". */
const counted = (text: string) =>
  [...text.matchAll(/^… (\d+) more (?:tests? failed the same way|failures? not shown)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0);

describe("vitest compressor on real output", () => {
  test("the fixtures cover the default, verbose and agent reporters", () => {
    expect(VITEST.length).toBeGreaterThanOrEqual(10);
  });

  describe.each([4096, 2300, 1024])("at %i bytes", (budget) => {
    test.each(VITEST)("%s: fits, keeps the summary, and names or counts every failed test", (file) => {
      const text = fixture(file);
      const view = compressVitest(text, budget)!;
      expect(view).not.toBeNull();
      expect(byteLength(view)).toBeLessThanOrEqual(budget);
      for (const line of summaryLines(text)) expect(view).toContain(line);

      const shown = failLines(view);
      expect(shown.length + counted(view)).toBe(failLines(text).length);
      // The failures shown are the first ones, in the output's order.
      expect(failLines(text).filter((line) => shown.includes(line))).toEqual(shown);
      expect(view).not.toMatch(/node:internal|node_modules\//);
    });
  });

  test.each(VITEST)("%s: at the reply size every error line is there, with where it was thrown and the test's own line", (file) => {
    const text = fixture(file);
    const view = compressVitest(text, 4096)!;
    expect(view).not.toMatch(/more failures? not shown/);
    for (const line of errorLines(text)) expect(view).toContain(line);
    // The first and last places in the project after each error. The v0.3 trial missed the first
    // (" ❯ src/orders/refund.test.ts:42:31"); a v0.4 trial missed the last (" ❯ src/orders/pricing.test.ts:9:53").
    const all = lines(text);
    all.forEach((line, i) => {
      if (!/^[A-Z]\w*(?:Error|Exception): /.test(line)) return;
      const end = all.findIndex((next, j) => j > i && (/^⎯{2,}(?:\[\d+\/\d+\]⎯*| .+ ⎯{2,})$/.test(next) || /^\s*Test Files\s/.test(next)));
      const places = all.slice(i + 1, end === -1 ? undefined : end).filter((next) => /^ ❯ \S/.test(next) && !/node:|node_modules\//.test(next));
      if (places.length) {
        expect(view).toContain(places[0]);
        expect(view).toContain(places[places.length - 1]);
      }
    });
  });
});

describe("vitest compressor: what it shortens", () => {
  test("the list of passing files and tests becomes one line", () => {
    const view = compressVitest(fixture("vitest-large.txt"), 4096)!;
    expect(view).toContain("… not listed: 150 passed files, 4 passed tests, 1 skipped, 1 todo");
    expect(view).not.toMatch(/^ ✓ /m);
    const verbose = compressVitest(fixture("vitest-large-verbose.txt"), 4096)!;
    expect(verbose).toContain("… not listed: 907 passed tests, 1 skipped, 1 todo");
  });

  test("a run where everything passed is its header, the count and the summary", () => {
    const view = compressVitest(fixture("vitest-repo-passing.txt"), 4096)!;
    // The 16 tests are slow ones Vitest lists under their passing file.
    expect(view).toMatch(/^\$ vitest run\n RUN {2}v5\.1\.2 \/home\/dev\/contunium\/app\n… not listed: 19 passed files, 16 passed tests\n\n Test Files {2}19 passed \(19\)\n {6}Tests {2}340 passed \(340\)/);
  });

  test("the view ends by naming what it leaves out, and says when the output holds nothing else", () => {
    const view = compressVitest(fixture("vitest-large-agent.txt"), 4096)!;
    expect(view.split("\n").at(-1)).toBe(
      "… left out: the per-file results (their failed tests are above); start time and duration; library stack frames; the worker tip. Nothing else is in the output: no console output, warnings or other lines.",
    );
    // The lines npm prints around a script are no other output.
    const npm = compressVitest(`\n> store@1.0.0 test\n> vitest run\n\n${fixture("vitest-large-agent.txt")}`, 4096)!;
    expect(npm).toContain("Nothing else is in the output");
    // Console output, shown or counted, is.
    const printed = fixture("vitest-large-agent.txt").replace("⎯⎯⎯⎯⎯⎯ Failed Suites 1", "stdout | src/catalog/search.test.ts > catalog search > logs slow queries\nslow query: red\n\n⎯⎯⎯⎯⎯⎯ Failed Suites 1");
    expect(compressVitest(printed, 4096)).not.toContain("Nothing else");
  });

  test("tests that failed the same way are named twice and counted after", () => {
    const view = compressVitest(fixture("vitest-many-failures-agent.txt"), 4096)!;
    expect(view).toContain(" FAIL  src/routes.test.ts > routes > GET /orders/2 answers 200\n… 38 more tests failed the same way\nError: connect ECONNREFUSED");
  });

  test("when room is short the earliest failures keep their detail and the rest keep name, error and place", () => {
    const view = compressVitest(fixture("vitest-large.txt"), 2300)!;
    // Messages and diffs go in before code frames, the earliest failures first.
    expect(view).toContain(" FAIL  src/catalog/search.test.ts > catalog search > finds 3 items for \"red\"\nAssertionError: expected [ 'red shoe', 'red hat' ] to have a length of 3 but got 2\n\n- Expected\n+ Received\n\n- 3\n+ 2\n\n ❯ src/catalog/search.test.ts:6:65\n");
    expect(view).not.toContain("       | ^");
    expect(compressVitest(fixture("vitest-large.txt"), 4096)).toContain("       | ^");
    expect(view).toContain(" FAIL  src/orders/pricing.test.ts > pricing > tax uses the rate of the sku prefix\nTypeError: Cannot read properties of undefined (reading 'rate')\n ❯ src/orders/pricing.ts:11:102\n ❯ src/orders/pricing.test.ts:11:12\n⎯⎯⎯[8/8]⎯");
  });

  test("with less room still, every error goes in before any place", () => {
    const text = fixture("vitest-large-verbose.txt");
    const view = compressVitest(text, 2300 - 220)!; // the hook's room for output past 30,000 characters
    for (const line of errorLines(text)) expect(view).toContain(line);
    expect(view).not.toContain("shown without");
  });

  test("failures named without their error are counted in a last line", () => {
    const view = compressVitest(fixture("vitest-many-failures-agent.txt"), 1024)!;
    expect(byteLength(view)).toBeLessThanOrEqual(1024);
    const count = Number(/\n… (\d+) failures? named above (?:is|are) shown without (?:its|their) error$/.exec(view)![1]);
    const lines = view.split("\n");
    // A failure's last name, then its error, or "… N more tests failed the same way" and its error.
    const after = (i: number) => (/^… \d+ more tests? failed the same way$/.test(lines[i + 1] ?? "") ? lines[i + 2] : lines[i + 1]) ?? "";
    const unexplained = lines.filter((line, i) => /^ FAIL {2}/.test(line) && !/^ FAIL {2}/.test(lines[i + 1] ?? "") && !/^(?:[A-Z]\w*)?(?:Error|Exception): /.test(after(i))).length;
    expect(count).toBe(unexplained);
  });

  test("console output keeps its first lines", () => {
    const view = compressVitest(fixture("vitest-large.txt"), 16_000)!;
    expect(view).toContain("stdout | src/catalog/search.test.ts > catalog search > logs slow queries\n[search] query #0 took 200ms");
    expect(view).toContain("… 9 more lines");
    expect(view).not.toContain("query #11");
  });

  test("other tools' lines stay as they are", () => {
    const view = compressVitest(fixture("vitest-repo-check-agent.txt"), 4096)!;
    for (const line of ["$ pnpm typecheck && pnpm test && pnpm build", "$ tsc --noEmit", "$ node scripts/build.mjs", "⚡ Done in 88ms"]) {
      expect(view).toContain(line);
    }
    expect(view).not.toContain("Isolate"); // Vitest's tip about workers
  });

  test("a long diff is cut and says how much is left", () => {
    const diff = Array.from({ length: 60 }, (_, i) => `-   "line${i}": ${i},`).join("\n");
    const text = ` RUN  v5.1.2 /home/dev/app\n\n⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯\n\n FAIL  a.test.ts > big\nAssertionError: expected {…} to deeply equal {…}\n\n- Expected\n+ Received\n\n${diff}\n\n ❯ a.test.ts:3:9\n⎯⎯⎯⎯[1/1]⎯\n\n Test Files  1 failed (1)\n      Tests  1 failed (1)\n`;
    expect(compressVitest(text, 4096)).toContain(`"line59": 59,`); // room for all of it
    const view = compressVitest(text, 1000)!;
    expect(view).toContain(`"line19": 19,`);
    expect(view).toContain("… 39 more diff lines\n ❯ a.test.ts:3:9");
  });

  test("output cut off in the middle of a failure still shows what came", () => {
    const text = fixture("vitest-large-agent.txt");
    const cut = text.slice(0, text.indexOf("⎯[5/8]⎯"));
    const view = compressVitest(cut, 4096)!;
    expect(failLines(view)).toHaveLength(5); // four whole blocks and the one it stopped in
    expect(view).toContain("AssertionError: expected { id: 7, number: 'INV-7', …(3) } to deeply equal");
  });

  test("a run that only got as far as the results shows the failed tests from there", () => {
    const text = fixture("vitest-large.txt");
    const view = compressVitest(text.slice(0, text.indexOf("⎯⎯ Failed Suites")), 2300)!;
    expect(view).toContain("     × no coupon means full price");
    expect(view).toContain(" ❯ src/orders/invoice.test.ts (3 tests | 2 failed)");
  });

  test("text with nothing of Vitest's is left to the caller", () => {
    expect(compressVitest("hello\nworld\n", 4096)).toBeNull();
  });

  test("a huge run is shortened quickly", () => {
    const text = fixture("vitest-large-verbose.txt").repeat(20); // ~1.9 MB
    const started = performance.now();
    const view = compressVitest(text, 4096)!;
    expect(byteLength(view)).toBeLessThanOrEqual(4096);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("compress", () => {
  test("picks the compressor by the output's kind", () => {
    expect(compress(fixture("vitest-large.txt"), "pnpm test", 4096)).toContain("⎯⎯⎯ Failed Tests 7 ⎯⎯⎯");
    expect(compress(fixture("jest-large.txt"), "npm test", 4096)).toContain("… not listed: 146 passed files");
    expect(compress(fixture("tsc-large.txt"), "tsc --noEmit", 4096)).toMatch(/^… 60 places in all have this error, all in src\/orders\/ \(60 files\); 59 of them not shown$/m);
    expect(compress(fixture("eslint-large.txt"), "npx eslint src", 4096)).toMatch(/^… warnings by rule: prefer-const 160 \[src\/handlers\/\], curly 49 \[src\/handlers\/ 47, src\/legacy\/ 2\], no-console 28 \[src\/handlers\/ 26, src\/legacy\/ 2\]$/m);
    expect(compress(fixture("install-npm-gyp.txt"), "npm install ./native", 4096)).toMatch(/^… \d+ lines of build steps not shown$/m);
    expect(compress(fixture("log-app.txt"), "node server.js", 4096)).toMatch(/^… 300 log records from /);
  });

  test("leaves unknown output to the caller", () => {
    expect(compress(fixture("other-git-log.txt"), "git log --oneline", 4096)).toBeNull();
    expect(compress(fixture("other-find.txt"), "find src", 4096)).toBeNull();
  });
});
