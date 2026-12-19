import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const LANGUAGES = ["shell", "javascript", "typescript", "python"] as const;
export type Language = (typeof LANGUAGES)[number];

export interface RunOptions {
  language: Language;
  code: string;
  cwd: string;
  timeoutMs: number;
  /** Per stream; the process is stopped when it prints more. */
  maxCaptureBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** Output went over maxCaptureBytes and the process was stopped. */
  overflowed: boolean;
  /** The interpreter could not be started at all. */
  startError?: string;
}

const DEFAULT_MAX_CAPTURE = 64 * 1024 * 1024;
const KILL_GRACE_MS = 2000;

interface Command {
  file: string;
  args: string[];
  /** Fed to the interpreter's stdin, then closed. */
  input?: string;
}

/** Child processes still running, stopped if the server itself exits. */
const running = new Set<ChildProcess>();
let exitHookInstalled = false;

/**
 * Runs code in the project folder and returns everything it printed.
 *
 * JavaScript, TypeScript and Python read the code from stdin, so imports
 * resolve from the project folder as if the file lived there; nothing is
 * written into the project. Shell code goes through a temporary file, so a
 * command that reads stdin cannot swallow the rest of the script.
 */
export async function runCode(options: RunOptions): Promise<RunResult> {
  installExitHook();
  const scratch = mkdtempSync(join(tmpdir(), "contunium-exec-"));
  try {
    const candidates = commandsFor(options.language, options.code, scratch);
    let lastError = "";
    for (const command of candidates) {
      const result = await spawnAndCollect(command, options);
      if (result.startError && /ENOENT/.test(result.startError)) {
        lastError = result.startError;
        continue; // try the next interpreter (bash → sh, python3 → python)
      }
      return result;
    }
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      timedOut: false,
      overflowed: false,
      startError: `No interpreter found for ${options.language} (${candidates.map((c) => c.file).join(", ")}): ${lastError}`,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function commandsFor(language: Language, code: string, scratch: string): Command[] {
  const node = process.execPath;
  switch (language) {
    case "javascript":
      return [{ file: node, args: ["--input-type=module", "-"], input: code }];
    case "typescript":
      return [
        {
          file: node,
          args: ["--input-type=module-typescript", "--disable-warning=ExperimentalWarning", "-"],
          input: code,
        },
      ];
    case "python":
      return [
        { file: "python3", args: ["-"], input: code },
        { file: "python", args: ["-"], input: code },
      ];
    case "shell": {
      if (process.platform === "win32") {
        const ps1 = join(scratch, "script.ps1");
        writeFileSync(ps1, code);
        const sh = join(scratch, "script.sh");
        writeFileSync(sh, code);
        return [
          { file: "bash", args: [sh] },
          { file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1] },
        ];
      }
      const script = join(scratch, "script.sh");
      writeFileSync(script, code);
      return [
        { file: "bash", args: [script] },
        { file: "sh", args: [script] },
      ];
    }
  }
}

function spawnAndCollect(command: Command, options: RunOptions): Promise<RunResult> {
  const maxCapture = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE;
  const started = performance.now();

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command.file, command.args, {
        cwd: options.cwd,
        env: { ...(options.env ?? process.env), CONTUNIUM_EXEC: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
        stdio: ["pipe", "pipe", "pipe"],
        // Own process group on POSIX, so a timeout stops grandchildren too.
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve(failed(`${command.file}: ${(error as Error).message}`, started));
      return;
    }
    running.add(child);

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let overflowed = false;
    let settled = false;

    const collect = (target: Buffer[], add: (n: number) => number) => (chunk: Buffer) => {
      if (overflowed) return;
      if (add(chunk.length) > maxCapture) {
        overflowed = true;
        stop(child);
        return;
      }
      target.push(chunk);
    };
    child.stdout?.on("data", collect(out, (n) => (outBytes += n)));
    child.stderr?.on("data", collect(err, (n) => (errBytes += n)));

    const timer = setTimeout(() => {
      timedOut = true;
      stop(child);
    }, options.timeoutMs);

    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(child);
      resolve(result);
    };

    child.on("error", (error) => finish(failed(`${command.file}: ${error.message}`, started)));
    child.on("close", (exitCode, signal) => {
      finish({
        exitCode,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        durationMs: performance.now() - started,
        timedOut,
        overflowed,
      });
    });

    // A script that exits before reading all of stdin makes the write fail with EPIPE; that is fine.
    child.stdin?.on("error", () => {});
    child.stdin?.end(command.input ?? "");
  });
}

function failed(message: string, started: number): RunResult {
  return {
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    durationMs: performance.now() - started,
    timedOut: false,
    overflowed: false,
    startError: message,
  };
}

/** Stops a child and everything it started: TERM first, KILL after a grace period. */
function stop(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  const group = -child.pid;
  try {
    process.kill(group, "SIGTERM");
  } catch {
    return; // already gone
  }
  setTimeout(() => {
    try {
      process.kill(group, "SIGKILL");
    } catch {
      // already gone
    }
  }, KILL_GRACE_MS).unref();
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const child of running) {
      if (child.pid === undefined) continue;
      try {
        if (process.platform === "win32") child.kill();
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });
}
