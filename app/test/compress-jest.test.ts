import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compressJest } from "../src/compress/jest.ts";
import { byteLength } from "../src/store/chunker.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));
const JEST = readdirSync(FIXTURES).filter((name) => name.startsWith("jest-") && name.endsWith(".txt"));

const FILE = /^ ?(?:PASS|FAIL) {1,2}\S/;
const TITLE = /^ {2}● (?!Console$)\S/;
/** What a failure says went wrong: the error, or the matcher with what it expected and got. */
const ERROR = /^ {4}(?:[A-Z]\w*(?:Error|Exception): |thrown: |expect[.(]|Cannot find module |(?:Expected|Received)[\w ]*: )/;
const PLACE = /^\s+at \S/;
const LIBRARY = /node:|node_modules\/|\(<anonymous>\)$/;

interface Failure {
  file: string;
  title: string;
  body: string[];
}

/** The failed tests, each once, in the order the output first shows them. */
function failures(text: string): Failure[] {
  const lines = text.split("\n");
  const found = new Map<string, Failure>();
  let file = "";
  lines.forEach((line, i) => {
    if (FILE.test(line)) file = line.trim();
    if (!TITLE.test(line) || found.has(`${file}\n${line}`)) return;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && (/^ {4}/.test(lines[j]!) || !lines[j]!.trim()); j++) body.push(lines[j]!);
    found.set(`${file}\n${line}`, { file, title: line, body });
  });
  return [...found.values()];
}

/** The lines the view shows for a failure (after the names of the tests that failed with it), or null when it is not named. */
function shownFor(view: string, failure: Failure): string[] | null {
  const lines = view.split("\n");
  let file = "";
  for (let i = 0; i < lines.length; i++) {
    if (FILE.test(lines[i]!)) file = lines[i]!.trim();
    if (file !== failure.file || lines[i] !== failure.title) continue;
    let start = i + 1;
    while (start < lines.length && (TITLE.test(lines[start]!) || /^… \d+ more tests? failed the same way$/.test(lines[start]!))) start++;
    let end = start;
    while (end < lines.length && !TITLE.test(lines[end]!) && !FILE.test(lines[end]!) && !/^(?:Summary of all failing tests|Snapshot Summary|Test Suites:)/.test(lines[end]!)) end++;
    return lines.slice(start, end);
  }
  return null;
}

/** The error lines of a failure and the first and last place in the project it went through. */
function essentials(failure: Failure): string[] {
  const places = failure.body.filter((line) => PLACE.test(line) && !LIBRARY.test(line));
  return [...failure.body.filter((line) => ERROR.test(line)), ...(places.length ? [places[0]!, places[places.length - 1]!] : [])];
}

/** Failed tests the view counts instead of naming. */
const counted = (view: string) =>
  [...view.matchAll(/^… (\d+) more (?:tests? failed the same way|failures? not shown)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0);
const summaryLines = (text: string) => text.split("\n").filter((line) => /^(?:Test Suites|Tests|Snapshots):\s/.test(line));

describe("jest compressor on real output", () => {
  test("the fixtures cover the default, verbose and agent reporters", () => {
    expect(JEST.length).toBeGreaterThanOrEqual(9);
  });

  describe.each([4096, 2300, 1024])("at %i bytes", (budget) => {
    test.each(JEST)("%s: fits, keeps the summary, and names or counts every failed test", (file) => {
      const text = fixture(file);
      const view = compressJest(text, budget)!;
      expect(view).not.toBeNull();
      expect(byteLength(view)).toBeLessThanOrEqual(budget);
      for (const line of summaryLines(text)) expect(view).toContain(line);

      const all = failures(text);
      const named = failures(view);
      expect(named.length + counted(view)).toBe(all.length);
      // The failures named are the first ones, in the output's order, each once.
      expect(all.filter((failure) => named.some((n) => n.file === failure.file && n.title === failure.title)).map((f) => f.title)).toEqual(named.map((f) => f.title));
      expect(view).not.toMatch(/node:internal|node_modules\//);
    });
  });

  test.each(JEST.filter((file) => !file.includes("many-failures")))(
    "%s: at the reply size every failure has its error, where it was thrown and the test's own line",
    (file) => {
      const text = fixture(file);
      const view = compressJest(text, 4096)!;
      expect(view).not.toMatch(/more failures? not shown/);
      for (const failure of failures(text)) {
        const shown = shownFor(view, failure)!;
        for (const line of essentials(failure)) expect(shown, failure.title).toContain(line);
      }
    },
  );
});

describe("jest compressor: what it shortens", () => {
  test("the list of passing files and tests becomes one line", () => {
    const view = compressJest(fixture("jest-large.txt"), 4096)!;
    // Three passing files printed something: they are not counted, their name goes with what they printed.
    expect(view).toMatch(/^… not listed: 146 passed files$/m);
    expect(view).not.toMatch(/^PASS /m);
    // Verbose: what the tests print comes as they print it, apart from the files.
    const verbose = compressJest(fixture("jest-large-verbose.txt"), 4096)!;
    expect(verbose).toMatch(/^… not listed: 149 passed files, 905 passed tests, 1 skipped, 1 todo$/m);
    expect(verbose).not.toMatch(/✓/);
  });

  test("a run where everything passed is the count, what the tests printed, and the summary", () => {
    const view = compressJest(fixture("jest-passing.txt"), 4096)!;
    expect(view).toMatch(/^… not listed: 146 passed files\n\nPASS src\/modules\/module150\.test\.js\n {2}● Console\n/);
    expect(view).toContain("      module 150 step 0 done\n\n      at Object.log (src/modules/module150.test.js:8:71)\n    … 12 more lines");
    expect(view).toMatch(/Test Suites: 149 passed, 149 total\nTests: {7}897 passed, 897 total\nSnapshots: {3}0 total\nTime: {8}\S+ s\nRan all test suites matching src\/modules\.$/);
  });

  test("the summary of failing tests does not repeat what was shown", () => {
    for (const file of ["jest-large-agent.txt", "jest-large.txt", "jest-large-verbose.txt"]) {
      const text = fixture(file);
      expect(text).toContain("Summary of all failing tests");
      const view = compressJest(text, 100_000)!;
      expect(view).not.toContain("Summary of all failing tests");
      expect(view.match(/^ {2}● Test suite failed to run$/gm)).toHaveLength(1);
    }
  });

  test("a failure whose first printing was cut off is shown from the summary", () => {
    const text = fixture("jest-large-agent.txt");
    const view = compressJest(text.slice(text.indexOf("FAIL src/catalog/import.test.js")), 4096)!;
    expect(view).toContain("Summary of all failing tests\nFAIL src/orders/invoice.test.js\n  ● invoice › is created open with totals\n\n    expect(received).toEqual(expected) // deep equality");
    expect(view.match(/^ {2}● Test suite failed to run$/gm)).toHaveLength(1);
  });

  test("tests that failed with one error are named twice and counted, and that error goes in before single ones", () => {
    const text = fixture("jest-many-failures-agent.txt");
    for (const budget of [4096, 2300]) {
      const view = compressJest(text, budget)!;
      expect(view).toContain(
        "FAIL src/routes.test.js\n  ● routes › GET /orders/1 answers 200\n  ● routes › GET /orders/2 answers 200\n… 38 more tests failed the same way\n\n    connect ECONNREFUSED 127.0.0.1:8080 (GET orders)\n\n      at get (src/client.js:2:9)\n      at Object.get (src/routes.test.js:5:21)",
      );
    }
    // The single errors that fit are the first ones.
    const view = compressJest(text, 4096)!;
    const complete = failures(text)
      .filter((failure) => failure.file === "FAIL src/rules.test.js")
      .map((failure) => essentials(failure).every((line) => shownFor(view, failure)!.includes(line)));
    expect(complete[0]).toBe(true);
    expect(complete).toEqual([...complete].sort().reverse()); // trues, then falses
  });

  test("the view names what it leaves out; with console output in it, it does not say the output holds nothing else", () => {
    const view = compressJest(fixture("jest-large-agent.txt"), 4096)!;
    expect(view).toContain("console.log");
    expect(view).not.toContain("Nothing else");
    expect(view.split("\n").at(-1)).toBe("… left out: library stack frames.");
  });

  test("names whose details are left out read as a list", () => {
    const view = compressJest(fixture("jest-many-failures-agent.txt"), 1024)!;
    expect(view).toContain("  ● rate limit rules › tier 1 gets 10 requests\n  ● rate limit rules › tier 2 gets 20 requests\n");
  });

  test("when room is short every error goes in before any places, and places before diffs and code frames", () => {
    const view = compressJest(fixture("jest-large.txt"), 2300)!;
    expect(view).toContain("  ● pricing › no coupon means full price\n\n    TypeError: Cannot read properties of undefined (reading 'percent')");
    expect(view).toContain("  ● pricing › tax uses the rate of the sku prefix\n\n    TypeError: Cannot read properties of undefined (reading 'rate')");
    expect(view).toContain('  ● invoice › sends the email in time\n\n    thrown: "Exceeded timeout of 100 ms for a test.');
    expect(view).toContain("    Cannot find module './csv' from 'src/catalog/import.test.js'\n\n      at Object.require (src/catalog/import.test.js:1:22)");
    expect(view).not.toContain("    > 6 |");
    expect(view).not.toContain("shown without");
  });

  test("failures named without their error are counted in a last line", () => {
    const view = compressJest(fixture("jest-many-failures-agent.txt"), 1024)!;
    expect(byteLength(view)).toBeLessThanOrEqual(1024);
    const count = Number(/\n… (\d+) failures named above are shown without their error$/.exec(view)![1]);
    const named = view.split("\n").filter((line) => /^ {2}● rate limit rules/.test(line)).length;
    const explained = view.split("\n").filter((line) => /^ {4}expect\(received\)/.test(line)).length;
    expect(count).toBe(named - explained);
  });

  test("console output keeps its first lines", () => {
    const view = compressJest(fixture("jest-large-agent.txt"), 16_000)!;
    expect(view).toContain("FAIL src/catalog/search.test.js\n  ● Console\n\n    console.log\n      [search] query #0 took 200ms: SELECT * FROM items WHERE title LIKE '%red%'\n\n      at Object.log (src/catalog/search.test.js:8:42)\n    … 43 more lines\n");
    expect(view).not.toContain("query #11");
    // Left out, it is counted with the file it came from.
    expect(compressJest(fixture("jest-large-agent.txt"), 2300)).toMatch(/^FAIL src\/catalog\/search\.test\.js\n… \d+ more lines of other output not shown\n/m);
  });

  test("verbose: what the tests print as they run keeps its first lines and counts the rest", () => {
    const view = compressJest(fixture("jest-large-verbose.txt"), 16_000)!;
    expect(view).toContain("\n  console.log\n    [search] query #0 took 200ms: SELECT * FROM items WHERE title LIKE '%red%'\n\n      at Object.log (src/catalog/search.test.js:8:42)\n    … 15 more lines\n");
    expect(compressJest(fixture("jest-large-verbose.txt"), 4096)).toMatch(/^… \d+ more lines of other output not shown$/m);
  });

  test("a verbose run keeps the failed tests of a file's list and drops the passing ones", () => {
    const view = compressJest(fixture("jest-large-verbose.txt"), 16_000)!;
    expect(view).toContain("FAIL src/orders/pricing.test.js\n  pricing\n    ✕ coupon takes its percent off (3 ms)\n    ✕ no coupon means full price\n    ✕ tax uses the rate of the sku prefix\n");
    expect(view).not.toContain("○ skipped multi-currency orders");
  });

  test("a run that only got as far as the list of tests shows the failed ones from there", () => {
    const text = fixture("jest-large-verbose.txt");
    const cut = text.slice(0, text.indexOf("  ● pricing › coupon takes its percent off"));
    const view = compressJest(cut.slice(cut.indexOf("FAIL src/orders/pricing.test.js")), 1024)!;
    expect(view).toContain("FAIL src/orders/pricing.test.js\n  pricing\n    ✕ coupon takes its percent off (3 ms)");
  });

  test("output cut off in the middle of a failure still shows what came", () => {
    const text = fixture("jest-large-agent.txt");
    const view = compressJest(text.slice(0, text.indexOf("    Expected: 33.4")), 4096)!;
    // The last lines of the output, then only the view's closing line.
    expect(view).toMatch(/ {2}● pricing › coupon takes its percent off\n\n {4}expect\(received\)\.toBe\(expected\) \/\/ Object\.is equality\n… left out: [^\n]*$/);
  });

  test("output that starts inside a failure (a tail cut its start) shows the error it starts with", () => {
    const lines = fixture("jest-large-agent.txt").replace(/\n+$/, "").split("\n");
    const tail = lines.slice(-400).join("\n");
    expect(tail.replace(/^\n+/, "").startsWith("    TypeError: Cannot read properties of undefined (reading 'rate')")).toBe(true);
    const view = compressJest(tail, 4096)!;
    // Not "… 14 more lines of other output not shown" at the top: agents read that as the view cutting the output.
    expect(view.startsWith("    TypeError: Cannot read properties of undefined (reading 'rate')\n")).toBe(true);
    expect(view).toContain("\n\n(the output starts inside a failure whose name came before it; the stored text starts here too)\n");
    expect(view).not.toContain("other output");
    // With room, its code and frames come too, in their order.
    expect(compressJest(tail, 100_000)).toContain(
      "    >  9 |   return order.lines.reduce((sum, line) => sum + line.price * line.qty * rates[line.sku.slice(0, 2)].rate, 0);\n" +
        "         |                                                                                                      ^\n" +
        "      10 | }\n      11 | module.exports = { subtotal, applyCoupon, taxFor };\n      12 |\n\n      at rate (src/orders/pricing.js:9:102)\n",
    );
  });

  test("a long diff is cut and says how much is left", () => {
    const diff = Array.from({ length: 60 }, (_, i) => `    -   "line${i}": ${i},`).join("\n");
    const text = `FAIL a.test.js\n  ● big\n\n    expect(received).toEqual(expected) // deep equality\n\n    - Expected  - 60\n    + Received  + 0\n\n      Object {\n${diff}\n      }\n\n      at Object.toEqual (a.test.js:3:9)\n\nTest Suites: 1 failed, 1 total\nTests:       1 failed, 1 total\n`;
    expect(compressJest(text, 4096)).toContain(`"line59": 59,`);
    const view = compressJest(text, 1000)!;
    expect(view).toContain(`"line19": 19,`);
    expect(view).toContain("… 41 more diff lines\n      at Object.toEqual (a.test.js:3:9)");
  });

  test("stack frames of dependencies and Node go, the project's stay, even in a folder named internal", () => {
    const text = `FAIL a.test.js\n  ● boom\n\n    Error: boom\n\n      at fail (src/internal/fail.js:2:9)\n      at Module._compile (internal/modules/cjs/loader.js:1063:30)\n      at run (node_modules/lib/index.js:5:3)\n      at process.processTicksAndRejections (node:internal/process/task_queues:95:5)\n      at Object.<anonymous> (a.test.js:4:3)\n\nTests:       1 failed, 1 total\n`;
    expect(compressJest(text, 4096)).toContain("    Error: boom\n\n      at fail (src/internal/fail.js:2:9)\n      at Object.<anonymous> (a.test.js:4:3)\n");
  });

  test("text with nothing of Jest's is left to the caller", () => {
    expect(compressJest("hello\nworld\n", 4096)).toBeNull();
  });

  test("a huge run is shortened quickly", () => {
    const text = fixture("jest-large-verbose.txt").repeat(25); // ~1.9 MB
    const started = performance.now();
    const view = compressJest(text, 4096)!;
    expect(byteLength(view)).toBeLessThanOrEqual(4096);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
