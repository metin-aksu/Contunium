import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCode } from "../src/exec/runner.ts";
import { sandbox } from "./helpers.ts";

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const posix = process.platform !== "win32";

describe("runCode", () => {
  let box: ReturnType<typeof sandbox>;
  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());
  const run = (language: "shell" | "javascript" | "typescript" | "python", code: string, timeoutMs = 10_000, maxCaptureBytes?: number) =>
    runCode({ language, code, cwd: box.project, timeoutMs, maxCaptureBytes });

  it("runs shell in the project folder", async () => {
    const result = await run("shell", "pwd; echo hi >&2; exit 3");
    expect(result.stdout.trim().endsWith("project")).toBe(true);
    expect(result.stderr.trim()).toBe("hi");
    expect(result.exitCode).toBe(3);
  });

  it("runs JavaScript with imports resolved from the project folder", async () => {
    writeFileSync(join(box.project, "data.mjs"), "export const answer = 42;");
    const result = await run("javascript", 'const { answer } = await import("./data.mjs"); console.log(answer);');
    expect(result.stdout.trim()).toBe("42");
  });

  it("runs TypeScript", async () => {
    const result = await run("typescript", "const n: number = 2; console.log(n * 21);");
    expect(result.stdout.trim()).toBe("42");
    expect(result.stderr).toBe("");
  });

  it.skipIf(!hasPython)("runs Python", async () => {
    const result = await run("python", "import os\nprint(os.path.basename(os.getcwd()))");
    expect(result.stdout.trim()).toBe("project");
  });

  it("gives the code an empty stdin, so reading it never hangs", async () => {
    const result = await run("shell", "cat; echo done");
    expect(result.stdout.trim()).toBe("done");
  });

  it.skipIf(!posix)("stops the whole process group at the time limit", async () => {
    const pidFile = join(box.base, "child.pid");
    const result = await run("shell", `sleep 30 & echo $! > "${pidFile}"; wait`, 500);
    expect(result.timedOut).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 2500)); // TERM, then KILL after the grace period
    expect(isAlive(pid)).toBe(false);
  }, 10_000);

  it("stops a process that prints more than the capture limit", async () => {
    const result = await run("javascript", 'for (;;) process.stdout.write("x".repeat(1024));', 10_000, 64 * 1024);
    expect(result.overflowed).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(64 * 1024);
  });

  it("does not leave files in the project", async () => {
    await run("shell", "echo ok");
    await run("javascript", "console.log(1)");
    expect(existsSync(join(box.project, "script.sh"))).toBe(false);
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
