import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compress } from "../src/compress/index.ts";
import { compressLog, levelOf, type LogRecord, parseLog } from "../src/compress/log.ts";
import { byteLength } from "../src/store/chunker.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));
const LOGS = readdirSync(FIXTURES).filter((name) => name.startsWith("log-") && name.endsWith(".txt"));

const records = (text: string): LogRecord[] => parseLog(text).flatMap((item) => ("record" in item ? [item.record] : []));
const sum = (view: string, pattern: RegExp) => [...view.matchAll(pattern)].reduce((total, match) => total + Number(match[1]), 0);
/** A record's first line, as a later record of its kind shows it too. */
const firstLine = (line: string) => line.replace(/ … \[\d+ more lines?, the same as the first one's(?: apart from [^\]]+)?\]$/, "");

/**
 * Records whose first line is in the view, records counted after a kind's
 * first, records of kinds left out. A crash's first line ("Traceback (most
 * recent call last):") can be in another record too: the line after it tells.
 */
function accounted(text: string, view: string): { shown: number; folded: number; left: number } {
  const firsts = new Map<string, LogRecord[]>();
  for (const record of records(text)) firsts.set(record.lines[0]!, [...(firsts.get(record.lines[0]!) ?? []), record]);
  const lines = view.split("\n");
  let shown = 0;
  lines.forEach((line, i) => {
    const candidates = firsts.get(firstLine(line)) ?? [];
    const next = lines[i + 1] ?? "";
    const found = candidates.findIndex((record) => record.lines.length === 1 || line !== firstLine(line) || next === record.lines[1] || next.startsWith("… "));
    if (found < 0) return;
    shown++;
    candidates.splice(found, 1);
  });
  return {
    shown,
    folded: sum(view, /^… (\d+) more like it/gm),
    left: sum(view, /^… \d+ other kinds? of record not shown: (\d+) records?/gm),
  };
}

describe("compressLog on real logs", () => {
  test("there are logs to test", () => {
    expect(LOGS.length).toBeGreaterThanOrEqual(8);
  });

  for (const name of LOGS) {
    for (const budget of [4096, 2300, 1024]) {
      test(`${name} at ${budget}: fits, and every record is shown or counted`, () => {
        const text = fixture(name);
        const view = compressLog(text, budget)!;
        expect(byteLength(view)).toBeLessThanOrEqual(budget);

        const all = records(text);
        const [, from, counts, told = ""] = /^… (\d+) log records(?: from .+ to .+)?: (.+); records that differ only in numbers and ids are shown once, with a count(; one record of each kind is below(?:, and (?:the error|both errors|all \d+ errors))?|; (?:the error is|both errors are|all \d+ errors are) below)?$/.exec(view.split("\n")[0]!)!;
        expect(Number(from)).toBe(all.length);
        // "One record of each kind is below" only when no kind is left out; "all 7 errors" only when each error record's first line is in the view.
        expect(told.includes("one record of each kind")).toBe(!/^… \d+ other kinds? of record not shown/m.test(view));
        const errors = all.filter((record) => record.level === "error");
        const lines = new Set(view.split("\n").map(firstLine));
        const which = errors.length === 1 ? "the error" : errors.length === 2 ? "both errors" : `all ${errors.length} errors`;
        if (told.includes("error")) {
          expect(told).toMatch(new RegExp(`(, and ${which}|; ${which} (is|are) below)$`));
          for (const record of errors) expect(lines).toContain(record.lines[0]);
        } else if (errors.length) expect(errors.some((record) => !lines.has(record.lines[0]!))).toBe(true);
        // Each level as the log names it, counted exactly; errors first.
        const named = counts!.split(", ").map((part) => /^(\d+) (.+)$/.exec(part.replace("crashes printed", "crash printed"))!);
        for (const [, count, name] of named) expect(all.filter((record) => record.name === name).length).toBe(Number(count));
        expect(named.reduce((total, [, count]) => total + Number(count), 0)).toBe(all.length);
        const levels = named.map(([, , name]) => all.find((record) => record.name === name)!.level);
        expect(levels).toEqual([...levels].sort((a, b) => ["error", "warning", "other"].indexOf(a) - ["error", "warning", "other"].indexOf(b)));
        const { shown, folded, left } = accounted(text, view);
        expect(shown + folded + left).toBe(all.length);
      });
    }

    test(`${name} at 4096: no error is left out`, () => {
      const view = compressLog(fixture(name), 4096)!;
      expect(view).not.toMatch(/^… \d+ other kinds? of record not shown: .*\d+ errors?/m);
    });
  }

  test("a Python log keeps each traceback once, its library frames counted, and the crash at the end", () => {
    const view = compressLog(fixture("log-python.txt"), 4096)!;
    expect(view).toContain("2026-12-17 02:06:58,138 ERROR [orders] charge failed for order 4033\nTraceback (most recent call last):");
    expect(view).toContain("PaymentError: card_declined for order 4033");
    expect(view).toMatch(/^2026-12-17 02:06:58,380 ERROR \[orders\] charge failed for order 4070 … \[7 more lines, the same as the first one's apart from 4070\]$/m);
    // Frames of more than a line are named: a count alone sent agents to the lines.
    expect(view).toMatch(/^… 3 library frames not shown: json\/__init__\.py:\d+ in loads, json\/decoder\.py:\d+ in decode, json\/decoder\.py:\d+ in raw_decode\njson\.decoder\.JSONDecodeError: Expecting value/m);
    expect(view).toMatch(/^json\.decoder\.JSONDecodeError: Illegal trailing comma before end of object/m);
    expect(view).not.toContain("lib/python3");
    // The two at the end are shown, and counted with their kind.
    // The numbers that differ, spread: the orders that are not there are the five that failed.
    expect(view).toMatch(/^… 192 more like it \(195 in all; order 4000–4199 but not 4033, 4070, 4107, 4144, 4181; in 10–99ms\), the last at 2026-12-17 02:06:59,127$/m);
    expect(view).toMatch(/^… 22 more like it \(24 in all; took 1016–1895ms\), the last at 2026-12-17 02:06:59,127$/m);
    expect(view.split("\n")[0]).toMatch(/^… 258 log records from 2026-12-17 02:06:57,945 to 2026-12-17 02:06:59,127: 6 ERROR, 1 crash printed without a time, 24 WARNING, 209 INFO, 18 DEBUG;.*; one record of each kind is below, and all 7 errors$/);
  });

  test("for a file, each line starts with its line number in it", () => {
    const text = fixture("log-python.txt");
    const lines = text.split("\n");
    const view = compressLog(text, 4096, true)!;
    const numbered = view.split("\n").filter((line) => /^\d+: /.test(line));
    expect(numbered.length).toBeGreaterThan(40);
    for (const line of numbered) {
      const [, number, rest] = /^(\d+): (.*)$/.exec(line)!;
      expect(rest!.startsWith(firstLine(lines[Number(number) - 1]!)) || firstLine(rest!) === lines[Number(number) - 1]).toBe(true);
    }
    expect(view).toContain("45: 2026-12-17 02:06:58,138 ERROR [orders] charge failed for order 4033\n46: Traceback (most recent call last):");
    expect(view).toMatch(/^… 192 more like it \(195 in all; order 4000–4199 but not 4033, 4070, 4107, 4144, 4181; in 10–99ms\), the last on line 307 at 2026-12-17 02:06:59,127$/m);
    expect(view.split("\n").at(-1)).toMatch(/^331: json\.decoder\.JSONDecodeError: Illegal trailing comma/);
    // Given room for both, the view is the same without them.
    const roomy = (numbers: boolean) => compressLog(text, 100_000, numbers)!;
    expect(roomy(true).replace(/^\d+: /gm, "").replace(/the last on line \d+ at/g, "the last at")).toBe(roomy(false));
  });

  test("a Java log keeps the project's frames, the cause and the crash", () => {
    const view = compressLog(fixture("log-java.txt"), 4096)!;
    expect(view).toContain("Worker$PaymentException: could not read the gateway's answer for order 4033\n\tat Worker.charge(Worker.java:23)\n\tat Worker.main(Worker.java:41)\n… 5 library frames not shown\nCaused by:");
    expect(view).toContain("\tat Worker.charge(Worker.java:21)\n\t... 6 more");
    expect(view).toContain('Exception in thread "main" java.lang.NumberFormatException: For input string: "four"');
    expect(view).toContain("\tat Worker.main(Worker.java:51)");
  });

  test("a Go panic keeps the project's frames and counts the runtime's", () => {
    const view = compressLog(fixture("log-go.txt"), 4096)!;
    expect(view).toContain("panic: runtime error: index out of range [0] with length 0");
    expect(view).toContain("exit status 2");
    // The runtime's frames go in last; left out, they are named, at whatever budget that is.
    const named = "main.go:63 +0x74\n… 3 library frames not shown: sort.partialInsertionSort_func, sort.pdqsort_func, sort.Slice\nmain.main()";
    const views = [2000, 2400, 2800, 3200, 3500, 4096].map((budget) => compressLog(fixture("log-go.txt"), budget)!);
    expect(views.filter((each) => each.includes(named)).length).toBeGreaterThan(0);
    for (const each of views) expect(each.includes("zsortfunc.go") || each.includes(named)).toBe(true);
    // slog's errors carry no stack: every one is shown.
    expect(view.match(/level=ERROR msg="charge failed"/g)).toHaveLength(5);
  });

  test("a Node log keeps the crash with its error's fields", () => {
    const view = compressLog(fixture("log-node.txt"), 4096)!;
    expect(view).toContain("Error: ENOENT: no such file or directory, open '/home/dev/app/config.json'");
    expect(view).toContain("  code: 'ENOENT',");
    expect(view).toContain("PaymentError: card_declined for order 4033\n    at charge (file:///home/dev/app/server.mjs:19:31)");
  });

  test("docker compose logs: PostgreSQL's detail lines stay with their error, the most repeated kinds go in first", () => {
    const view = compressLog(fixture("log-compose-postgres.txt"), 4096)!;
    expect(view).toMatch(/ERROR: {2}relation "orders" does not exist at character 15\ndb-1 +\| .* STATEMENT: {2}SELECT \* FROM orders WHERE status = 'open'$/m);
    expect(view).toMatch(/FATAL: {2}password authentication failed for user "app"\ndb-1 +\| .* DETAIL: {2}Connection matched/m);
    // A unit after a space stays; the server's process id has no word before it and is not spread.
    expect(view).toMatch(/statement: BEGIN;\n… 19 more like it \(duration 0\.008–0\.072 ms\), the last at 2026-12-17 02:08:03\.153 UTC$/m);
    expect(view).not.toMatch(/RedisJSON_V \d/);
    expect(view).toContain("# WARNING: Redis does not require authentication");
  });

  test("an access log folds requests by method, path and status, whoever asked", () => {
    const view = compressLog(fixture("log-nginx-access.txt"), 4096)!;
    expect(view).toMatch(/"GET \/api\/orders HTTP\/1\.1" 200 3141 .*\n… 43 more like it, the last at 16\/Dec\/2026:13:48:04 \+0000$/m);
    expect(view).toMatch(/"GET \/api\/orders HTTP\/1\.1" 502 /);
  });

  test("pino's times are read as milliseconds", () => {
    expect(compressLog(fixture("log-compose.txt"), 4096)).toMatch(/^… 131 more like it \(134 in all; req 0–198; responseTime 0\.81–49\.67\), the last at 2026-12-16T13:44:49\.102Z$/m);
  });
});

describe("compressLog", () => {
  const lines = (count: number, make: (i: number) => string) => Array.from({ length: count }, (_, i) => make(i)).join("\n");

  test("records that differ in numbers, hex ids and uuids are one kind", () => {
    const text = lines(40, (i) => `2026-12-17T02:07:${String(i).padStart(2, "0")}.000Z INFO job ${i}0${i} done in ${i}ms by worker ${(0xabc123 + i).toString(16)} for ${crypto.randomUUID()}`);
    const view = compressLog(text, 4096)!;
    // Hex ids and uuids are not numbers to spread; the time is not either.
    expect(view).toMatch(/^… 36 more like it \(40 in all; job 000–39039; in 0–39ms\), the last at 2026-12-17T02:07:39\.000Z$/m);
  });

  test("a folded record says what its other lines have that the first one's do not, when that is short", () => {
    const record = (i: number, body: string) => `2026-12-17T02:07:${String(i).padStart(2, "0")}.000Z ERROR charge failed for order ${4000 + i}\n${body}`;
    const fold = (body: (i: number) => string) =>
      compressLog([...Array.from({ length: 3 }, (_, i) => record(i, body(i))), lines(5, (i) => `2026-12-17T02:08:0${i}.000Z INFO ok`)].join("\n"), 4096)!
        .split("\n")
        .find((line) => line.includes("order 4002"));
    expect(fold((i) => `PaymentError: card_declined for order ${4000 + i}\n    at charge (/app/pay.js:9:3)`)).toMatch(/order 4002 … \[2 more lines, the same as the first one's apart from 4002\]$/);
    expect(fold(() => "PaymentError: card_declined\n    at charge (/app/pay.js:9:3)")).toMatch(/order 4002 … \[2 more lines, the same as the first one's\]$/);
    expect(fold((i) => `PaymentError: card ${i}1 ${i}2 ${i}3 ${i}4 declined\n    at charge (/app/pay.js:9:3)`)).toMatch(/the same as the first one's apart from numbers and ids\]$/);
  });

  test("records with different stacks are different kinds", () => {
    const record = (i: number, place: string) => `2026-12-17T02:07:${String(i).padStart(2, "0")}.000Z ERROR request failed\nError: boom\n    at ${place} (/home/dev/app/src/${place}.js:1:1)`;
    const text = [...Array.from({ length: 10 }, (_, i) => record(i, i % 2 ? "orders" : "users")), lines(5, (i) => `2026-12-17T02:08:0${i}.000Z INFO ok`)].join("\n");
    const view = compressLog(text, 4096)!;
    expect(view).toContain("    at users (/home/dev/app/src/users.js:1:1)");
    expect(view).toContain("    at orders (/home/dev/app/src/orders.js:1:1)");
  });

  test("a crash after an info record is a record of its own; a traceback after an error belongs to it", () => {
    const text = [
      "2026-12-17 02:07:00,000 ERROR [orders] charge failed",
      "Traceback (most recent call last):",
      '  File "/home/dev/app/worker.py", line 4, in <module>',
      "PaymentError: declined",
      "2026-12-17 02:07:01,000 INFO [orders] processed",
      "Traceback (most recent call last):",
      '  File "/home/dev/app/worker.py", line 9, in <module>',
      "KeyError: 'workers'",
    ].join("\n");
    const parsed = records(text);
    expect(parsed.map((record) => [record.level, record.lines.length])).toEqual([
      ["error", 4],
      ["other", 1],
      ["error", 3],
    ]);
  });

  test("the first line counts records by the level the log names, crashes with them", () => {
    const crash = (i: number) => `Traceback (most recent call last):\n  File "/home/dev/app/worker.py", line ${i}, in <module>\nKeyError: 'w${i}'`;
    const text = [
      "2026-12-17 02:07:00,000 INFO [orders] started",
      crash(1),
      "2026-12-17 02:07:01,000 WARNING [db] slow",
      crash(2),
      "2026-12-17 02:07:02,000 INFO [orders] started again",
    ].join("\n");
    expect(compressLog(text, 4096)!.split("\n")[0]).toBe(
      "… 5 log records from 2026-12-17 02:07:00,000 to 2026-12-17 02:07:02,000: 2 crashes printed without a time, 1 WARNING, 2 INFO; records that differ only in numbers and ids are shown once, with a count; one record of each kind is below, and both errors",
    );
  });

  test("a line longer than an eighth of the budget is cut", () => {
    const text = lines(10, (i) => `2026-12-17T02:07:0${i}.000Z ERROR payload ${"x".repeat(2000)} ${"abcdefghij"[i]}`);
    const view = compressLog(text, 4096)!;
    expect(byteLength(view)).toBeLessThanOrEqual(4096);
    expect(view).toMatch(/^2026-12-17T02:07:00\.000Z ERROR payload x+ … \[\d+ more characters\]$/m);
  });

  test("lines before any record are other output", () => {
    const text = ["Attaching to api-1", ...lines(30, (i) => `api-1  | 2026-12-17T02:07:${String(i).padStart(2, "0")}.000Z INFO tick ${i}`).split("\n")].join("\n");
    const items = parseLog(text);
    expect(items[0]).toEqual({ line: "Attaching to api-1", number: 1 });
    expect(records(text)[0]!.service).toBe("api-1");
  });

  test("gives up on fewer than three records", () => {
    expect(compressLog("hello\nworld", 4096)).toBeNull();
    expect(compressLog("2026-12-17T02:07:00.000Z INFO one\n2026-12-17T02:07:01.000Z INFO two", 4096)).toBeNull();
  });

  test("a huge log is shortened quickly", () => {
    const words = ["alpha", "beta", "gamma", "delta", "omega", "sigma", "kappa", "lambda", "theta", "zeta"];
    const text = lines(20_000, (i) => `2026-12-17T02:07:${String(i % 60).padStart(2, "0")}.000Z ${i % 50 ? "INFO" : "ERROR"} ${words[i % 10]} ${words[(i * 7) % 10]} ${words[(i * 3) % 9]} ${words[(i * 13) % 7]}`);
    const started = performance.now();
    const view = compressLog(text, 4096)!;
    expect(byteLength(view)).toBeLessThanOrEqual(4096);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("is what compress uses for a log", () => {
    expect(compress(fixture("log-python.txt"), "python3 worker.py", 4096)).toMatch(/^… 258 log records from .* to .*: 6 ERROR, 1 crash printed without a time, 24 WARNING, 209 INFO, 18 DEBUG;/);
  });
});

describe("levelOf", () => {
  test.each([
    ["2026-12-17 02:07:00,000 ERROR [orders] failed", "error"],
    ["2026-12-17T02:07:00.281Z SEVERE [orders] failed", "error"],
    ["2026-12-17 02:08:05.103 UTC [99] FATAL:  password authentication failed", "error"],
    ["2026-12-17 02:07:50.433 UTC [36] WARNING:  no usable system locales were found", "warning"],
    ["2026-12-17 02:08:03.156 UTC [78] LOG:  duration: 0.550 ms", "other"],
    ["time=2026-12-17T02:07:08.707Z level=ERROR msg=\"charge failed\"", "error"],
    ["time=2026-12-17T02:07:08.707Z level=WARN msg=\"slow query\"", "warning"],
    ['{"level":50,"time":1797428505080,"msg":"request errored"}', "error"],
    ['{"level":40,"time":1797428505080,"msg":"slow"}', "warning"],
    ['{"level":30,"time":1797428505080,"msg":"ok"}', "other"],
    ['{"severity":"ERROR","message":"failed"}', "error"],
    ["E1217 02:07:00.281000       1 controller.go:114] sync failed", "error"],
    ["W1217 02:07:00.281000       1 controller.go:114] slow", "warning"],
    ["E, [2026-12-17T02:07:00.281 #1] ERROR -- : failed", "error"],
    ["1:M 17 Dec 2026 02:08:05.304 # Redis is now ready to exit, bye bye...", "warning"],
    ["1:M 17 Dec 2026 02:08:05.304 * Ready to accept connections tcp", "other"],
    ['172.18.0.1 - - [16/Dec/2026:13:44:59 +0000] "GET /api/orders HTTP/1.1" 502 3756 "-" "curl/8.7.1"', "error"],
    ['172.18.0.1 - - [16/Dec/2026:13:44:59 +0000] "GET /api/orders HTTP/1.1" 404 3756 "-" "curl/8.7.1"', "warning"],
    ['172.18.0.1 - - [16/Dec/2026:13:44:59 +0000] "GET /api/orders HTTP/1.1" 200 3756 "-" "curl/8.7.1"', "other"],
    ["2026-12-17T02:07:00.000Z INFO [orders] processed ERROR count 0", "other"],
  ])("%s", (head, level) => {
    expect(levelOf(head)).toBe(level);
  });
});
