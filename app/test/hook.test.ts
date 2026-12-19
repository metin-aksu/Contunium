import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleHook, type HookContext, type HookOutput, type HookPayload } from "../src/hooks/handlers.ts";
import type { PermissionRules } from "../src/permissions/settings.ts";
import { FAILED_OUTPUT_BYTES, PERSISTED_PREVIEW_BYTES } from "../src/shared/bash-output.ts";
import { DEFAULT_CONFIG } from "../src/shared/config.ts";
import { byteLength } from "../src/store/chunker.ts";
import { outputSummary } from "../src/shared/summary.ts";
import { ProjectStore } from "../src/store/store.ts";
import { sandbox } from "./helpers.ts";

// Payload shapes as Claude Code 2.1.302 sends them (recorded with a logging hook).
const bash = (command: string, stdout: string, extra: Record<string, unknown> = {}): HookPayload => ({
  hook_event_name: "PostToolUse",
  tool_name: "Bash",
  session_id: "s1",
  tool_input: { command, description: "test" },
  tool_response: { stdout, stderr: "", interrupted: false, isImage: false, noOutputExpected: false, ...extra },
});
const read = (filePath: string, content: string, input: Record<string, unknown> = {}, file: Record<string, unknown> = {}): HookPayload => ({
  hook_event_name: "PostToolUse",
  tool_name: "Read",
  session_id: "s1",
  tool_input: { file_path: filePath, ...input },
  tool_response: { type: "text", file: { filePath, content, numLines: 3, startLine: 1, totalLines: 3, ...file } },
});
const fake = (...parts: string[]) => parts.join("");
const pre = (command: string, mode: string | undefined = "auto", input: Record<string, unknown> = {}): HookPayload => ({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  session_id: "s1",
  permission_mode: mode,
  tool_input: { command, description: "Run the tests", ...input },
});
const postOutput = (out: HookOutput | null) => {
  if (out?.hookSpecificOutput.hookEventName !== "PostToolUse") throw new Error(`expected a PostToolUse reply, got ${JSON.stringify(out)}`);
  return out.hookSpecificOutput.updatedToolOutput;
};
const preInput = (out: HookOutput | null) => {
  if (out?.hookSpecificOutput.hookEventName !== "PreToolUse") throw new Error(`expected a PreToolUse reply, got ${JSON.stringify(out)}`);
  return out.hookSpecificOutput.updatedInput;
};
const testRun = Array.from({ length: 3000 }, (_, i) => (i === 1500 ? "FAIL src/refund.test.ts > refunds the order" : `ok test ${i}`)).join("\n");

describe("hook handlers", () => {
  let box: ReturnType<typeof sandbox>;
  let store: ProjectStore;
  let ctx: HookContext;

  beforeEach(() => {
    box = sandbox();
    store = ProjectStore.open({ projectRoot: box.project, home: box.home, config: DEFAULT_CONFIG });
    ctx = { config: DEFAULT_CONFIG, projectRoot: box.project, store: () => store };
  });
  afterEach(() => {
    store.close();
    box.cleanup();
  });

  const replaced = (payload: HookPayload) => postOutput(handleHook(payload, ctx));

  it("shortens Vitest output with the Vitest compressor", () => {
    const text = readFileSync(new URL("./fixtures/output/vitest-large-verbose.txt", import.meta.url), "utf8");
    const stdout = replaced(bash("pnpm test", text)).stdout as string;
    expect(stdout).toMatch(/^\[contunium\] Output was \d+ KB \(\d+ lines\); the full text is indexed as source #1\./);
    expect(stdout).toContain("… not listed: 907 passed tests, 1 skipped, 1 todo");
    expect(stdout).toContain(" FAIL  src/orders/pricing.test.ts > pricing > tax uses the rate of the sku prefix\nTypeError: Cannot read properties of undefined (reading 'rate')\n ❯ src/orders/pricing.ts:11:102");
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes);
  });

  it("shortens Jest output with the Jest compressor", () => {
    const text = readFileSync(new URL("./fixtures/output/jest-large.txt", import.meta.url), "utf8");
    const stdout = replaced(bash("npm test", text)).stdout as string;
    expect(stdout).toContain("… not listed: 146 passed files");
    expect(stdout).toContain("  ● pricing › tax uses the rate of the sku prefix\n\n    TypeError: Cannot read properties of undefined (reading 'rate')");
    expect(stdout).not.toContain("Summary of all failing tests");
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes);
  });

  it("leaves short Bash output alone", () => {
    expect(handleHook(bash("echo hi", "hi"), ctx)).toBeNull();
    expect(store.stats().sources).toBe(0);
  });

  it("indexes long Bash output and shows the agent the failure from the middle", () => {
    const out = replaced(bash("pnpm test", testRun));
    const stdout = out.stdout as string;
    expect(stdout).toMatch(/^\[contunium\] Output was \d+ KB \(3000 lines\); the full text is indexed as source #1\./);
    expect(stdout).toContain("FAIL src/refund.test.ts > refunds the order");
    expect(stdout).toMatch(/contunium search tool \(source: 1\)/);
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(DEFAULT_CONFIG.replyBytes);
    expect(out).toMatchObject({ stderr: "", interrupted: false, isImage: false, noOutputExpected: false });

    expect(store.readSource(1)!.text).toBe(testRun);
    expect(store.getSource(1)).toMatchObject({ kind: "output", label: "pnpm test", sessionId: "s1" });
    expect(store.stats("s1").sessionSavings!.events).toBe(1);
  });

  it("reads persisted output from its file and stays within the preview Claude Code would show", () => {
    const file = join(box.base, "persisted.txt");
    const full = `${testRun}\nTests: 1 failed, 2999 passed`;
    writeFileSync(file, full);
    const out = replaced(bash("pnpm test", full.slice(0, 30_000), { persistedOutputPath: file, persistedOutputSize: full.length }));
    expect(out).not.toHaveProperty("persistedOutputPath");
    expect(out).not.toHaveProperty("persistedOutputSize");
    expect(Buffer.byteLength(out.stdout as string)).toBeLessThanOrEqual(PERSISTED_PREVIEW_BYTES);
    expect(out.stdout).toContain("Tests: 1 failed, 2999 passed");
    expect(store.readSource(1)!.text).toBe(full);
    // Measured against Claude Code's own preview, not the full output.
    expect(store.stats().savings.rawBytes).toBe(PERSISTED_PREVIEW_BYTES);
  });

  it("falls back to the first part when the persisted file is gone", () => {
    const out = replaced(bash("pnpm test", testRun.slice(0, 30_000), { persistedOutputPath: join(box.base, "missing.txt") }));
    expect(out.stdout).toMatch(/lines, first part only\)/);
  });

  it("keeps patches whole", () => {
    expect(handleHook(bash("git diff", testRun), ctx)).toBeNull();
    expect(handleHook(bash("cd app && git --no-pager show HEAD", testRun), ctx)).toBeNull();
    expect(handleHook(bash("git log --stat -p", testRun), ctx)).toBeNull();
  });

  it("leaves output the agent shaped itself whole while Claude Code shows it whole", () => {
    expect(handleHook(bash("sed -n 1,3000p src/refund.ts", testRun), ctx)).toBeNull();
    expect(handleHook(bash("python3 - <<'EOF'\nprint(open('run.txt').read())\nEOF", testRun), ctx)).toBeNull();
    expect(store.stats().savings.events).toBe(0);
    // A whole log is what the summary is for.
    expect(replaced(bash("cat server.log", testRun)).stdout).toMatch(/^\[contunium\] Output was/);
  });

  it("summarizes a read of code past Claude Code's limit, in place of its preview", () => {
    const file = join(box.base, "persisted.txt");
    writeFileSync(file, testRun);
    const out = replaced(bash("cat src/refund.ts", testRun.slice(0, 30_000), { persistedOutputPath: file, persistedOutputSize: testRun.length }));
    expect(Buffer.byteLength(out.stdout as string)).toBeLessThanOrEqual(PERSISTED_PREVIEW_BYTES);
    expect(store.readSource(1)!.text).toBe(testRun);
  });

  it("masks secrets on disk and in what the agent sees", () => {
    const key = fake("gh", "p_0123456789abcdefghijABCDEFGHIJ012345");
    const out = replaced(bash("env", `${testRun}\nGITHUB_TOKEN=${key}`));
    expect(out.stdout).not.toContain(key);
    expect(out.stdout).toContain("1 secret masked");
    expect(store.readSource(1)!.text).not.toContain(key);
    for (const file of [store.dbPath, `${store.dbPath}-wal`]) {
      if (existsSync(file)) expect(readFileSync(file).includes(key)).toBe(false);
    }
  });

  it("leaves images and odd shapes alone", () => {
    expect(handleHook(bash("screenshot", testRun, { isImage: true }), ctx)).toBeNull();
    expect(handleHook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_response: "text" }, ctx)).toBeNull();
    expect(handleHook({ hook_event_name: "PreToolUse", tool_name: "Bash" }, ctx)).toBeNull();
    expect(handleHook({ hook_event_name: "PostToolUse", tool_name: "Grep" }, ctx)).toBeNull();
    expect(handleHook({}, ctx)).toBeNull();
  });

  it("summarizes a whole-file read of a big log and indexes the file", () => {
    const path = join(box.project, "server.log");
    writeFileSync(path, `${testRun}\n`);
    const shown = testRun.slice(0, 60_000);
    const out = replaced(read(path, shown, {}, { numLines: 1301, totalLines: 3001, truncatedByTokenCap: true }));
    const file = out.file as Record<string, unknown>;
    expect(out.type).toBe("text");
    expect(file).not.toHaveProperty("truncatedByTokenCap");
    expect(file).toMatchObject({ filePath: path, startLine: 1, totalLines: 3001 });
    const content = file.content as string;
    expect(content).toMatch(/^\[contunium\] A shorter view of the whole file: server\.log is \d+ KB \(3000 lines\), all indexed as source #1\. A partial-view note/);
    expect(content).toContain("FAIL src/refund.test.ts");
    expect(file.numLines).toBe(content.split("\n").length);
    expect(store.getSource(1)).toMatchObject({ kind: "file", label: "server.log", origin: path });
  });

  it("shortens a log file the way it shortens a log on stdout", () => {
    const path = join(box.project, "worker.log");
    const log = readFileSync(new URL("./fixtures/output/log-python.txt", import.meta.url), "utf8");
    writeFileSync(path, log);
    const content = (replaced(read(path, log)).file as Record<string, unknown>).content as string;
    expect(content).toMatch(/^\[contunium\] worker\.log is 20 KB \(331 lines\), all indexed as source #1\. The view below shows the file's own lines, each after its line number in the file \("45: "\)/);
    expect(content).toContain("\n\n… 258 log records from 2026-12-17 02:06:57,945 to 2026-12-17 02:06:59,127: 6 ERROR,");
    expect(content).toContain("\n45: 2026-12-17 02:06:58,138 ERROR [orders] charge failed for order 4033\n");
    expect(content).toContain("\n331: json.decoder.JSONDecodeError: Illegal trailing comma before end of object");
    expect(content).toMatch(/\nMore: Read with offset and limit for a range of the file, or the contunium search tool \(source: 1\) for any line\.$/);
    expect(byteLength(content)).toBeLessThanOrEqual(4096);
  });

  it("numbers the lines of a log printed with a plain cat, and only when the output is the file", () => {
    mkdirSync(join(box.project, "logs"));
    const path = join(box.project, "logs", "worker.log");
    const log = readFileSync(new URL("./fixtures/output/log-python.txt", import.meta.url), "utf8");
    writeFileSync(path, log);
    const stdout = (command: string, output = log, cwd = box.project) => (postOutput(handleHook({ ...bash(command, output), cwd }, ctx)) as Record<string, unknown>).stdout as string;
    const numbered = /^\[contunium\] Output was 20 KB \(331 lines\); the full text is indexed as source #\d+\. The view below shows the file's own lines, each after its line number in the file \("45: "\)/;
    expect(stdout("cat logs/worker.log")).toMatch(numbered);
    expect(stdout("cat logs/worker.log")).toContain("\n331: json.decoder.JSONDecodeError: Illegal trailing comma");
    expect(stdout("cat worker.log", log, join(box.project, "logs"))).toMatch(numbered);
    expect(stdout(`cat "${path}"`)).toMatch(numbered);
    // Claude Code drops blank lines at the ends of the output: the numbers still hold.
    expect(stdout("cat logs/worker.log", `${log.trimEnd()}\n`)).toMatch(numbered);
    // Anything else in the command, another text, or a file that is gone: no numbers.
    for (const view of [
      stdout("cat logs/worker.log 2>&1"),
      stdout("cat -A logs/worker.log"),
      stdout("cat logs/worker.log", log.replace("ERROR", "WARNING")),
      stdout("cat logs/other.log"),
    ]) {
      expect(view).toMatch(/\n… 25\d log records from/);
      expect(view).not.toMatch(/^\d+: /m);
    }
  });

  it("gives a log no line numbers when masking a secret moved its lines", () => {
    const path = join(box.project, "worker.log");
    const key = fake("-----BEGIN RSA PRIVATE ", "KEY-----\nMIIEowIBAAKCAQEA\nq8b3XyZ\n-----END RSA PRIVATE ", "KEY-----");
    const log = readFileSync(new URL("./fixtures/output/log-python.txt", import.meta.url), "utf8").replace("\n", `\n${key}\n`);
    writeFileSync(path, log);
    const content = (replaced(read(path, log)).file as Record<string, unknown>).content as string;
    expect(content).toMatch(/^\[contunium\] A shorter view of the whole file: worker\.log is 20 KB \(335 lines\), all indexed as source #1 \(1 secret masked\)\./);
    expect(content).toContain("\n\n… 258 log records from");
    expect(content).not.toMatch(/^\d+: /m);
  });

  it("leaves source code, ranged reads and small files alone", () => {
    const code = join(box.project, "big.ts");
    writeFileSync(code, testRun);
    expect(handleHook(read(code, testRun), ctx)).toBeNull();
    const log = join(box.project, "server.log");
    writeFileSync(log, testRun);
    expect(handleHook(read(log, testRun, { offset: 10, limit: 5 }), ctx)).toBeNull();
    expect(handleHook(read(log, "small\n"), ctx)).toBeNull();
    expect(store.stats().sources).toBe(0);
  });
});

describe("wrapping commands in capture", () => {
  let box: ReturnType<typeof sandbox>;
  let store: ProjectStore;
  let ctx: HookContext;
  const capture = { node: "/usr/bin/node", cli: "/plugin/dist/cli.mjs" };

  beforeEach(() => {
    box = sandbox();
    store = ProjectStore.open({ projectRoot: box.project, home: box.home, config: DEFAULT_CONFIG });
    ctx = { config: DEFAULT_CONFIG, projectRoot: box.project, store: () => store, capture };
  });
  afterEach(() => {
    store.close();
    box.cleanup();
  });

  /** What `contunium capture` leaves behind for a long output: a source and its summary. */
  const captured = (content: string) => {
    const indexed = store.index({ kind: "output", label: "pnpm test", origin: "bash: pnpm test", content, sessionId: "s1" });
    return outputSummary({ text: content, sourceId: indexed.sourceId, redactions: 0, budget: DEFAULT_CONFIG.replyBytes, config: DEFAULT_CONFIG });
  };
  const wrapped = (command = "pnpm test") => preInput(handleHook(pre(command), ctx)).command as string;
  const after = (stdout: string, command = "pnpm test"): HookPayload => ({
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    session_id: "s1",
    tool_input: { command: wrapped(command), description: "Run the tests" },
    tool_response: { stdout, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
  });
  const failed = (command: string, error: string): HookPayload => ({
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    session_id: "s1",
    tool_input: { command, description: "Run the tests" },
    error,
  });

  it("pipes a known command into capture in auto and bypassPermissions mode, asking nothing", () => {
    for (const mode of ["auto", "bypassPermissions"]) {
      const out = handleHook(pre("pnpm test", mode, { timeout: 60_000 }), ctx);
      expect(out).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: {
            command: `set -o pipefail; pnpm test 2>&1 | '/usr/bin/node' '/plugin/dist/cli.mjs' capture --project '${box.project}' --session 's1' --label 'pnpm test'`,
            description: "Run the tests",
            timeout: 60_000,
          },
        },
      });
    }
    expect(store.stats().sources).toBe(0);
  });

  it("keeps a cd into a folder below and a trailing 2>&1", () => {
    expect(wrapped("cd app && pnpm test 2>&1")).toMatch(/^set -o pipefail; cd app && pnpm test 2>&1 \| .* --label 'cd app && pnpm test 2>&1'$/);
  });

  it("leaves the command alone where the rewritten command would need a new approval", () => {
    for (const mode of ["default", "acceptEdits", "dontAsk", "plan"]) {
      expect(handleHook(pre("pnpm test", mode), ctx), mode).toBeNull();
    }
    const { permission_mode: _mode, ...unknownMode } = pre("pnpm test");
    expect(handleHook(unknownMode, ctx)).toBeNull();
  });

  describe("with the user's permission rules", () => {
    const withRules = (partial: Partial<PermissionRules>): HookContext => ({
      ...ctx,
      permissions: () => ({ allow: [], ask: [], deny: [], allowComplete: true, unread: [], ...partial }),
    });
    const decision = (out: HookOutput | null) => {
      if (out?.hookSpecificOutput.hookEventName !== "PreToolUse") throw new Error(`expected a PreToolUse reply, got ${JSON.stringify(out)}`);
      return out.hookSpecificOutput;
    };

    it("approves the wrapped command where an allow rule approves the command as written", () => {
      const ruled = withRules({ allow: ["Bash(pnpm test *)"] });
      for (const mode of ["default", "acceptEdits", "dontAsk"]) {
        const out = decision(handleHook(pre("pnpm test --run", mode), ruled));
        expect(out.updatedInput.command, mode).toMatch(/^set -o pipefail; pnpm test --run 2>&1 \| .* capture /);
        expect(out.permissionDecision).toBe("allow");
        expect(out.permissionDecisionReason).toContain("Bash(pnpm test *)");
      }
      // Claude Code approves `npm test 2>&1` under `Bash(npm test)`, so the hook does too.
      expect(decision(handleHook(pre("pnpm test 2>&1", "default"), withRules({ allow: ["Bash(pnpm test)"] }))).permissionDecision).toBe("allow");
    });

    it("asks nothing new in auto mode, where no approval is needed", () => {
      const out = decision(handleHook(pre("pnpm test"), withRules({ allow: ["Bash(pnpm test *)"] })));
      expect(out.permissionDecision).toBeUndefined();
    });

    it("approves nothing without a matching allow rule, in plan mode, or when a rule could be missing", () => {
      expect(handleHook(pre("pnpm test", "default"), withRules({ allow: ["Bash(pnpm lint)"] }))).toBeNull();
      expect(handleHook(pre("pnpm test", "default"), withRules({ allow: ["*"] }))).toBeNull();
      expect(handleHook(pre("pnpm test", "plan"), withRules({ allow: ["Bash"] }))).toBeNull();
      expect(handleHook(pre("pnpm test", "default"), withRules({ allow: ["Bash"], allowComplete: false }))).toBeNull();
    });

    it("leaves a command that a deny or ask rule covers to Claude Code, in every mode", () => {
      const cases: Array<Partial<PermissionRules>> = [
        { allow: ["Bash"], deny: ["Bash(pnpm test *)"] },
        { allow: ["Bash"], ask: ["Bash(pnpm *)"] },
        { allow: ["Bash"], ask: ["Bash(timeout:*)"] },
      ];
      for (const partial of cases) {
        for (const mode of ["auto", "bypassPermissions", "default"]) {
          expect(handleHook(pre("pnpm test", mode, { timeout: 60_000 }), withRules(partial)), `${mode} ${JSON.stringify(partial)}`).toBeNull();
        }
      }
    });

    it("approves a cd only into a folder inside the working one", () => {
      const ruled = withRules({ allow: ["Bash(pnpm test *)"] });
      const outside = join(box.base, "outside");
      mkdirSync(join(box.project, "app"));
      mkdirSync(outside);
      symlinkSync(outside, join(box.project, "linked"));
      const at = (command: string, cwd: unknown) => handleHook({ ...pre(command, "default"), cwd }, ruled);

      expect(decision(at("cd app && pnpm test", box.project)).permissionDecision).toBe("allow");
      expect(at("cd linked && pnpm test", box.project)).toBeNull();
      expect(at("cd missing && pnpm test", box.project)).toBeNull();
      expect(at("cd app && pnpm test", undefined)).toBeNull();
      // Auto mode approves nothing, so the cd needs no check there.
      expect(handleHook({ ...pre("cd linked && pnpm test"), cwd: box.project }, ruled)).not.toBeNull();
    });
  });

  it("leaves other commands alone", () => {
    for (const command of ["ls -la", "git status", "pnpm test | tail -20", "pnpm test | grep FAIL", "pnpm dev", "pnpm test --watch", "cd /tmp && pnpm test", "cd ../other && pnpm test"]) {
      expect(handleHook(pre(command), ctx), command).toBeNull();
    }
    expect(handleHook(pre("pnpm test", "auto", { run_in_background: true }), ctx)).toBeNull();
    expect(handleHook(pre(wrapped()), ctx)).toBeNull();
    expect(handleHook(pre("pnpm test"), { ...ctx, capture: undefined })).toBeNull();
  });

  it("measures a wrapped command that succeeded against its full output", () => {
    const content = testRun.split("\n").slice(0, 1000).join("\n");
    const summary = captured(content);
    expect(handleHook(after(summary), ctx)).toBeNull();
    const savings = store.stats("s1").sessionSavings!;
    expect(savings).toMatchObject({ events: 1, rawBytes: Buffer.byteLength(content), contextBytes: Buffer.byteLength(summary) });
  });

  it("trims a wrapped command's summary to Claude Code's preview when the output was long enough to get one", () => {
    const manyFailures = Array.from({ length: 3000 }, (_, i) => (i % 50 === 0 ? `FAIL src/case${i}.test.ts > case ${i}` : `ok test ${i}`)).join("\n");
    const summary = captured(manyFailures);
    expect(Buffer.byteLength(manyFailures)).toBeGreaterThan(30_000);
    expect(Buffer.byteLength(summary)).toBeGreaterThan(PERSISTED_PREVIEW_BYTES);
    const stdout = postOutput(handleHook(after(summary), ctx)).stdout as string;
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(PERSISTED_PREVIEW_BYTES);
    expect(stdout).toMatch(/indexed as source #1\./);
    expect(stdout).toContain("FAIL src/case");
    expect(store.stats("s1").sessionSavings).toMatchObject({ events: 1, rawBytes: PERSISTED_PREVIEW_BYTES });
  });

  it("in auto mode wraps only the last call of a Claude response: auto mode denies every call after a changed one", () => {
    const asked: unknown[] = [];
    const last = (answer: boolean): HookContext => ({
      ...ctx,
      lastCallOfResponse: (payload) => {
        asked.push(payload.tool_input);
        return answer;
      },
    });
    expect(handleHook(pre("pnpm test"), last(false))).toBeNull();
    expect(preInput(handleHook(pre("pnpm run lint"), last(true))).command).toMatch(/capture/);
    expect(asked).toHaveLength(2);
    // Commands it would not wrap wait for nothing; other modes do not ask.
    expect(handleHook(pre("ls -la"), last(true))).toBeNull();
    expect(handleHook(pre("pnpm test", "bypassPermissions"), last(false))).not.toBeNull();
    expect(asked).toHaveLength(2);
  });

  it("tells the agent how to see a failed output Claude Code cut, when the command could have been wrapped and was not", () => {
    const cut = "Exit code 1\n\n> lint\n> eslint src\n... [20012 characters truncated] ...\n✖ 341 problems";
    const auto = (command: string, error: string, mode = "auto") => ({ ...failed(command, error), permission_mode: mode });
    const out = handleHook(auto("npm run lint 2>&1", cut), ctx);
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUseFailure",
        additionalContext: expect.stringMatching(/^\[contunium\] Claude Code cut 20012 characters from the middle of this failed output.*last tool call of a message/),
      },
    });
    // Nothing cut, a command Contunium does not wrap, a mode in which it was not wrapped for another reason.
    expect(handleHook(auto("npm run lint 2>&1", "Exit code 1\n✖ 3 problems"), ctx)).toBeNull();
    expect(handleHook(auto("node build.js", cut), ctx)).toBeNull();
    expect(handleHook(auto("npm run lint 2>&1", cut, "default"), ctx)).toBeNull();
  });

  it("tells the agent what a blind cut dropped when the command ran as written", () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const tail = postOutput(handleHook(bash("npx jest 2>&1 | tail -150", lines(150)), ctx));
    expect(tail.stdout).toMatch(/^\[contunium\] `\| tail -150` left only its last 150 lines: the start, where failures can be listed, was dropped\..*without the cut\.\n\nline 1\n/);
    expect(String(tail.stdout).endsWith(lines(150))).toBe(true);
    const head = postOutput(handleHook(bash("cd web && pnpm test 2>&1 | head -n 40", lines(40)), ctx));
    expect(head.stdout).toMatch(/^\[contunium\] `\| head -40` left only its first 40 lines: the rest, with the totals and later failures, was dropped/);
    // Claude Code drops blank lines at the ends of what the cut printed.
    expect(postOutput(handleHook(bash("npx jest 2>&1 | tail -150", lines(148)), ctx)).stdout).toMatch(/^\[contunium\] `\| tail -150`/);
    // Nothing dropped, a short cut that asks for one part, a command that is not wrapped at all.
    expect(handleHook(bash("npx jest 2>&1 | tail -150", lines(146)), ctx)).toBeNull();
    expect(handleHook(bash("npx jest 2>&1 | tail -5", lines(5)), ctx)).toBeNull();
    expect(handleHook(bash("cat app.log | tail -150", lines(150)), ctx)).toBeNull();
    // Past the inline limit the note heads the summary.
    const long = Array.from({ length: 300 }, (_, i) => `PASS src/module${i}.test.ts (${i} ms) ${"x".repeat(40)}`).join("\n") + "\n";
    expect(postOutput(handleHook(bash("npx jest 2>&1 | tail -300", long), ctx)).stdout).toMatch(/^\[contunium\] `\| tail -300` left only its last 300 lines.*\n\n\[contunium\] Output was/s);
  });

  it("takes over the agent's blind tail: capture gets the cut, and the pipeline keeps its exit status", () => {
    const out = handleHook(pre("npx jest 2>&1 | tail -150"), ctx);
    expect(preInput(out).command).toBe(
      `npx jest 2>&1 | '/usr/bin/node' '/plugin/dist/cli.mjs' capture --project '${box.project}' --session 's1' --tail 150 --label 'npx jest 2>&1 | tail -150'`,
    );
  });

  it("measures a cut command against the lines the cut would have shown", () => {
    const content = testRun.split("\n").slice(0, 1000).join("\n");
    const summary = captured(content);
    expect(handleHook(after(summary, "pnpm test 2>&1 | tail -150"), ctx)).toBeNull();
    const shown = content.split("\n").slice(-150).join("\n");
    expect(store.stats("s1").sessionSavings).toMatchObject({ events: 1, rawBytes: Buffer.byteLength(shown), contextBytes: Buffer.byteLength(summary) });
  });

  it("leaves a wrapped command's short output alone", () => {
    expect(handleHook(after("✓ 12 tests passed\n"), ctx)).toBeNull();
    expect(store.stats().savings.events).toBe(0);
  });

  it("measures a wrapped command that failed against Claude Code's cut-down error text", () => {
    const error = `Exit code 1\n${captured(testRun)}`;
    expect(handleHook(failed(wrapped(), error), ctx)).toBeNull();
    expect(store.stats("s1").sessionSavings).toMatchObject({ events: 1, rawBytes: FAILED_OUTPUT_BYTES, contextBytes: Buffer.byteLength(error) });
  });

  it("ignores failures of commands it did not wrap", () => {
    captured(testRun);
    const error = `Exit code 1\n[contunium] Output was 37 KB (3000 lines); the full text is indexed as source #1.`;
    expect(handleHook(failed("cat notes.txt", error), ctx)).toBeNull();
    expect(store.stats().savings.events).toBe(0);
  });
});

describe("hook process", () => {
  let box: ReturnType<typeof sandbox>;
  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  const run = (input: string) =>
    spawnSync(process.execPath, ["src/hooks/main.ts"], {
      input,
      encoding: "utf8",
      env: { ...process.env, CONTUNIUM_HOME: box.home, CLAUDE_PROJECT_DIR: box.project },
    });

  it("prints the replacement for long output", () => {
    const result = run(JSON.stringify(bash("pnpm test", testRun)));
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string; updatedToolOutput: { stdout: string } } };
    expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(out.hookSpecificOutput.updatedToolOutput.stdout).toContain("indexed as source #1");
  }, 20_000);

  it("exits 0 with no output on bad input and logs the failure without the input", () => {
    const secret = fake("gh", "p_0123456789abcdefghijABCDEFGHIJ012345");
    const result = run(`not json ${secret}`);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    const log = join(box.home, "hook-errors.log");
    const text = readFileSync(log, "utf8");
    expect(text).toMatch(/Error: stdin is not valid JSON\n$/);
    expect(text).not.toContain(secret);
    if (process.platform !== "win32") expect(statSync(log).mode & 0o777).toBe(0o600);
  }, 20_000);

  it("exits 0 with no output when the config is broken", () => {
    mkdirSync(box.home, { recursive: true });
    writeFileSync(join(box.home, "config.json"), "{ broken");
    const result = run(JSON.stringify(bash("pnpm test", testRun)));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(readFileSync(join(box.home, "hook-errors.log"), "utf8")).toContain("PostToolUse Bash: ConfigError");
  }, 20_000);
});
