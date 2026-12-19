import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/cli/run.ts";
import type { StdinText } from "../src/cli/stdin.ts";
import { DEFAULT_CONFIG } from "../src/shared/config.ts";
import { ProjectStore } from "../src/store/store.ts";
import { VERSION } from "../src/version.ts";
import { sandbox } from "./helpers.ts";

describe("contunium CLI", () => {
  let box: ReturnType<typeof sandbox>;
  let out: string;
  let err: string;
  let stdin: string;
  let cut: StdinText["cut"];
  let stdinOptions: unknown;
  let env: Record<string, string>;

  const run = (...argv: string[]) => {
    out = "";
    err = "";
    const io: CliIO = {
      stdout: (t) => {
        out += t;
      },
      stderr: (t) => {
        err += t;
      },
      readStdin: async (options) => {
        stdinOptions = options;
        return cut ? { text: stdin, cut } : { text: stdin };
      },
      cwd: box.project,
      env: { CONTUNIUM_HOME: box.home, ...env },
    };
    return runCli(argv, io);
  };

  beforeEach(() => {
    box = sandbox();
    stdin = "";
    cut = undefined;
    env = {};
  });
  afterEach(() => box.cleanup());

  it("prints help and version", async () => {
    expect(await run()).toBe(0);
    expect(out).toContain("Usage: contunium");
    expect(await run("--version")).toBe(0);
    expect(out.trim()).toBe(VERSION);
  });

  it("indexes files, then searches, lists and shows them", async () => {
    const file = join(box.project, "notes.md");
    writeFileSync(file, "# Deploy\n\nRun the migration before the release.\n\n## Rollback\n\nRestore the snapshot.\n");
    expect(await run("index", "notes.md")).toBe(0);
    expect(out).toMatch(/^#1 notes\.md: 2 chunks/);

    expect(await run("search", "snapshot")).toBe(0);
    expect(out).toContain("notes.md › Deploy > Rollback");
    expect(out).toContain("Restore the snapshot.");

    expect(await run("sources")).toBe(0);
    expect(out).toContain("notes.md");

    expect(await run("show", "1")).toBe(0);
    expect(out).toContain("Run the migration");
  });

  it("indexes stdin as command output", async () => {
    stdin = "FAIL src/a.test.ts\nExpected: 1\nReceived: 2\n";
    expect(await run("index", "-", "--kind", "output", "--label", "pnpm test")).toBe(0);
    expect(await run("search", "Received", "--json")).toBe(0);
    const hits = JSON.parse(out) as Array<{ label: string; kind: string }>;
    expect(hits[0]).toMatchObject({ label: "pnpm test", kind: "output" });
  });

  it("refuses binary files and folders", async () => {
    writeFileSync(join(box.project, "bin.dat"), Buffer.from([1, 2, 0, 3]));
    expect(await run("index", "bin.dat")).toBe(1);
    expect(err).toContain("binary");
    expect(await run("index", ".")).toBe(1);
    expect(err).toContain("folder");
  });

  it("needs --yes to purge everything", async () => {
    stdin = "some output";
    await run("index", "-");
    expect(await run("purge", "--all")).toBe(2);
    expect(await run("purge", "--all", "--yes")).toBe(0);
    expect(out).toContain("Deleted 1 source.");
  });

  it("reports usage errors with exit code 2", async () => {
    expect(await run("frobnicate")).toBe(2);
    expect(err).toContain('unknown command "frobnicate"');
    expect(await run("search")).toBe(2);
    expect(await run("search", "x", "--limit", "0")).toBe(2);
    expect(await run("--bogus")).toBe(2);
  });

  it("shows where data lives", async () => {
    expect(await run("where", "--json")).toBe(0);
    const info = JSON.parse(out) as { projectRoot: string; dataDir: string };
    expect(info.dataDir.startsWith(box.home)).toBe(true);
    expect(info.projectRoot).toBe(box.project);
  });

  it("prints stats", async () => {
    stdin = "hello";
    await run("index", "-");
    expect(await run("stats")).toBe(0);
    expect(out).toContain("indexed   1 sources");
    expect(out).not.toContain("session");
  });

  it("prints a session's savings, and its tokens when Claude Code's record of it is found", async () => {
    const id = "0b1f2c3d-4e5f-6789-abcd-ef0123456789";
    const config = join(box.base, "claude");
    mkdirSync(join(config, "projects", "-home-dev-shop"), { recursive: true });
    const request = (message: string, second: number, context: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(Date.UTC(2026, 11, 18, 10, 0, second)).toISOString(),
        message: { id: message, usage: { input_tokens: context, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 } },
      });
    writeFileSync(join(config, "projects", "-home-dev-shop", `${id}.jsonl`), [request("a", 1, 12_000), request("b", 2, 14_000)].join("\n"));
    const store = ProjectStore.open({ projectRoot: box.project, home: box.home, config: DEFAULT_CONFIG });
    store.recordSaving({ tool: "bash", rawBytes: 20_000, contextBytes: 4000, sessionId: id });
    store.close();

    // From Claude Code's Bash tool: the session that runs the command.
    env = { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: id };
    expect(await run("stats")).toBe(0);
    expect(out).toContain(`session   ${id}: 80% of 20 KB kept out over 1 tool call`);
    expect(out).toContain("          Tokens, from Claude Code's record of this session (2 API calls): the context is 14k now, 14k at most.");
    expect(await run("stats", "--json")).toBe(0);
    const json = JSON.parse(out) as { session: { id: string; savings: { events: number }; tokens: { calls: number } } };
    expect(json.session).toMatchObject({ id, savings: { events: 1 }, tokens: { calls: 2 } });

    env = { CLAUDE_CONFIG_DIR: config };
    expect(await run("stats", "--session", "1b1f2c3d-4e5f-6789-abcd-ef0123456789")).toBe(0);
    expect(out).toContain("nothing measured yet\n          Claude Code's record of this session was not found, so no token counts.");
  });

  describe("capture", () => {
    const testRun = Array.from({ length: 3000 }, (_, i) => (i === 1500 ? "FAIL src/refund.test.ts > refunds the order" : `ok test ${i}`)).join("\n");
    const sources = () => {
      const store = ProjectStore.open({ projectRoot: box.project, home: box.home, config: DEFAULT_CONFIG });
      try {
        return store.listSources();
      } finally {
        store.close();
      }
    };

    it("passes short output through unchanged and indexes nothing", async () => {
      stdin = "\u001b[32m✓ 12 tests passed\u001b[0m\n";
      expect(await run("capture", "--label", "pnpm test")).toBe(0);
      expect(out).toBe(stdin);
      expect(stdinOptions).toEqual({ maxBytes: 64 * 1024 * 1024, stopOnSignal: true });
      expect(sources()).toEqual([]);
    });

    it("indexes long output under the session and prints a summary with the failure", async () => {
      stdin = `${testRun}\n`;
      expect(await run("capture", "--project", ".", "--session", "s1", "--label", "pnpm test")).toBe(0);
      expect(out).toMatch(/^\[contunium\] Output was \d+ KB \(3000 lines\); the full text is indexed as source #1\./);
      expect(out).toContain("FAIL src/refund.test.ts > refunds the order");
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes + 1);
      expect(sources()[0]).toMatchObject({ id: 1, kind: "output", label: "pnpm test", origin: "bash: pnpm test", sessionId: "s1" });
    });

    it("shortens Vitest output with the Vitest compressor", async () => {
      stdin = readFileSync(new URL("./fixtures/output/vitest-large.txt", import.meta.url), "utf8");
      expect(await run("capture", "--label", "pnpm test")).toBe(0);
      expect(out).toContain("⎯⎯⎯ Failed Tests 7 ⎯⎯⎯");
      expect(out).toContain(" FAIL  src/orders/invoice.test.ts > invoice > sends the email in time\nTestTimeoutError: Test timed out in 100ms.");
      expect(out).toContain(" ❯ src/orders/invoice.test.ts:9:3");
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes + 1);
    });

    it("shortens Jest output with the Jest compressor", async () => {
      stdin = readFileSync(new URL("./fixtures/output/jest-many-failures-agent.txt", import.meta.url), "utf8");
      expect(await run("capture", "--label", "npm test")).toBe(0);
      expect(out).toContain("  ● routes › GET /orders/2 answers 200\n… 38 more tests failed the same way\n\n    connect ECONNREFUSED 127.0.0.1:8080 (GET orders)");
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes + 1);
    });

    it("shortens a failed install with the install compressor", async () => {
      stdin = readFileSync(new URL("./fixtures/output/install-npm-gyp.txt", import.meta.url), "utf8");
      expect(await run("capture", "--label", "npm install ./native")).toBe(0);
      expect(out).toContain("npm error ../src/hash.cc:40:10: error: no viable conversion from returned value");
      expect(out).toContain("npm error 1 warning and 13 errors generated.");
      expect(out).not.toContain("gyp info spawn args");
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes + 1);
    });

    it("shortens eslint output with the eslint compressor", async () => {
      stdin = readFileSync(new URL("./fixtures/output/eslint-large.txt", import.meta.url), "utf8");
      expect(await run("capture", "--label", "npx eslint src")).toBe(0);
      expect(out).toContain("  2:40  error  Parsing error: Unexpected token )");
      expect(out).toContain("✖ 341 problems (104 errors, 237 warnings)");
      expect(out).toMatch(/^… errors by rule: no-unused-vars 65 \[src\/handlers\/ 64, src\/legacy\/ 1\], eqeqeq 16 \[src\/handlers\/\], /m);
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes + 1);
    });

    it("shortens tsc output with the tsc compressor", async () => {
      stdin = readFileSync(new URL("./fixtures/output/tsc-large-pretty.txt", import.meta.url), "utf8");
      expect(await run("capture", "--label", "npx tsc --noEmit")).toBe(0);
      expect(out).toMatch(/^… 60 places in all have this error, all in src\/orders\/ \(60 files\); 59 of them not shown$/m);
      expect(out).toContain("src/reports/report5.ts:2:22 - error TS2554: Expected 2 arguments, but got 1.");
      expect(out).toContain("Found 102 errors in 70 files.");
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes + 1);
    });

    it("says when the output was cut short by a signal", async () => {
      stdin = testRun;
      cut = "signal";
      expect(await run("capture", "--label", "pnpm test")).toBe(0);
      expect(out).toMatch(/\(3000 lines, until it was stopped\)/);
    });

    it("with the agent's cut, cuts short output as asked and puts the summary in place of the cut", async () => {
      stdin = "one\ntwo\nthree\nfour\n";
      expect(await run("capture", "--tail", "2", "--label", "pnpm test | tail -2")).toBe(0);
      expect(out).toBe("three\nfour\n");
      out = "";
      expect(await run("capture", "--head", "3", "--label", "pnpm test | head -3")).toBe(0);
      expect(out).toBe("one\ntwo\nthree\n");
      out = "";
      stdin = `${testRun}\n`;
      expect(await run("capture", "--tail", "150", "--label", "pnpm test 2>&1 | tail -150")).toBe(0);
      expect(out).toMatch(/^\[contunium\] Output was \d+ KB \(3000 lines, in place of its last 150\); the full text is indexed as source #1\./);
      expect(out).toContain("FAIL src/refund.test.ts > refunds the order");
    });

    it("passes the output through whole when the cut makes no sense", async () => {
      stdin = "one\ntwo\n";
      for (const args of [["--tail", "x"], ["--head", "0"], ["--head", "2", "--tail", "2"]]) {
        out = "";
        expect(await run("capture", ...args)).toBe(0);
        expect(out).toBe("one\ntwo\n");
      }
    });

    it("passes the output through when anything goes wrong, and logs why", async () => {
      stdin = testRun;
      expect(await run("capture", "--bogus")).toBe(0);
      expect(out).toBe(testRun);
      expect(err).toBe("");
      const log = readFileSync(join(box.home, "hook-errors.log"), "utf8");
      expect(log).toMatch(/ capture: TypeError.*--bogus/);
      expect(log).not.toContain("FAIL");
    });
  });
});
