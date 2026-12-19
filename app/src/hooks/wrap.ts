import { basename } from "node:path";
import { truncateBytes } from "../shared/format.ts";

// A failing Bash command reaches the agent through PostToolUseFailure, where
// a hook cannot replace the output (Claude Code 2.1.302). So known test,
// build, lint and install commands are rewritten before they run, to pipe
// their output into `contunium capture`:
//
//   set -o pipefail; pnpm test 2>&1 | '<node>' '<cli.mjs>' capture --project '<root>' --session '<id>' --label 'pnpm test'
//
// The command itself stays as the agent wrote it, so the shell runs it the
// same way and Claude Code's deny and ask rules still see it as a subcommand.
// pipefail hands its exit status on. A group such as `( cmd; echo $? ) | …`
// would let capture know the status too, but auto mode refused that form in
// tests ("Auto-Mode Bypass"), while it ran this one.
//
// An agent often cuts such a command's output itself, blind: `npx jest 2>&1 |
// tail -150` (Sonnet did so with 29 of 45 test, lint and type-check commands
// in the benchmark, and the failures it missed were in the part it cut). That
// cut goes too: capture keeps the whole output and shows its view, which is
// short and keeps every failure, in place of the last 150 lines; output short
// enough to pass through is cut as the agent asked. Without pipefail, as the
// agent's pipeline would have exited with the status of its last command:
//
//   npx jest 2>&1 | '<node>' '<cli.mjs>' capture --project '<root>' --session '<id>' --tail 150 --label 'npx jest 2>&1 | tail -150'

export interface WrapPlan {
  /** A `cd <dir> &&` the command started with, kept so the directory change sticks. */
  cd: string | null;
  /** The command whose output gets captured. */
  command: string;
  /** That command as the agent wrote it (a trailing `2>&1` and `| tail …` kept): what an allow rule must match. */
  written: string;
  /** Names the output in search results: the command as the agent wrote it. */
  label: string;
  /** The `| head` or `| tail` the agent cut the output with, if it did. */
  cut?: LineCut;
}

/** The first or last lines of an output, as `head -n` and `tail -n` keep them. */
export interface LineCut {
  end: "head" | "tail";
  lines: number;
}

export interface CaptureTarget {
  /** Absolute path of the Node binary. */
  node: string;
  /** Absolute path of the bundled CLI (dist/cli.mjs). */
  cli: string;
  projectRoot: string;
  sessionId?: string;
}

const PREFIX = "set -o pipefail; ";
const QUOTED = "'(?:[^']|'\\\\'')*'";
const WRAPPED = new RegExp(` 2>&1 \\| ${QUOTED} ${QUOTED} capture --project ${QUOTED}(?: --session ${QUOTED})?(?: --(head|tail) (\\d+))? --label `);
/** `| tail -150`, `| head -n 200`, `| tail --lines=80`: a line count and nothing else. */
const CUT = /\s*\|\s*(head|tail)\s+(?:-(\d+)|-n\s*(\d+)|--lines(?:=|\s+)(\d+))\s*$/;
/** A shorter cut asks for a part (the totals at the end, the first error), not for the output made shorter: left alone. */
export const MIN_CUT_LINES = 30;
/** A plain relative directory: no `..`, no home or root, nothing the shell expands. */
const CD_PREFIX = /^cd\s+([\w.@+][\w./@+-]*)\s*&&\s*/;
/** Outside quotes these make a command more than one simple command, or change how it runs. */
const SHELL_SYNTAX = new Set(["|", "&", ";", "<", ">", "(", ")", "{", "}", "$", "`", "\\", "#", "!", "\n", "\r"]);

/** True for a command this module already rewrote. */
export function isWrapped(command: string): boolean {
  const match = WRAPPED.exec(command);
  return match !== null && (command.startsWith(PREFIX) || match[1] !== undefined);
}

/** The agent's cut a wrapped command carries to capture, if any. */
export function lineCutOf(command: string): LineCut | undefined {
  const match = WRAPPED.exec(command);
  return match?.[1] ? { end: match[1] as LineCut["end"], lines: Number(match[2]) } : undefined;
}

/** What `head -n` or `tail -n` would have printed. */
export function applyCut(text: string, cut: LineCut): string {
  const ended = text.endsWith("\n");
  const lines = (ended ? text.slice(0, -1) : text).split("\n");
  if (lines.length <= cut.lines) return text;
  if (cut.end === "head") return `${lines.slice(0, cut.lines).join("\n")}\n`;
  return `${lines.slice(-cut.lines).join("\n")}${ended ? "\n" : ""}`;
}

/**
 * Decides whether a Bash command gets wrapped: one simple command (optionally
 * after `cd <dir> &&`, optionally ending in `2>&1`, optionally cut with
 * `| head` or `| tail` and a line count) that runs a known test, build, lint
 * or type-check tool, or installs packages. Anything else with pipes,
 * redirects, substitutions or several commands is left alone: the agent has
 * already shaped its output.
 */
export function planWrap(command: string): WrapPlan | null {
  const original = command.trim();
  if (!original || isWrapped(original)) return null;
  let rest = original;
  let cd: string | null = null;
  const prefix = CD_PREFIX.exec(rest);
  if (prefix) {
    cd = prefix[1]!;
    if (cd.split("/").includes("..")) return null;
    rest = rest.slice(prefix[0].length);
  }
  const written = rest;
  let cut: LineCut | undefined;
  const piped = CUT.exec(rest);
  if (piped) {
    const lines = Number(piped[2] ?? piped[3] ?? piped[4]);
    if (lines < MIN_CUT_LINES) return null;
    cut = { end: piped[1] as LineCut["end"], lines };
    rest = rest.slice(0, piped.index);
  }
  rest = rest.replace(/\s+2>&1$/, "");
  const words = shellWords(rest);
  if (!words || !isSummarizable(words)) return null;
  return { cd, command: rest, written, label: truncateBytes(original, 200), ...(cut ? { cut } : {}) };
}

export function wrapCommand(plan: WrapPlan, target: CaptureTarget): string {
  const capture = [shellQuote(target.node), shellQuote(target.cli), "capture", "--project", shellQuote(target.projectRoot)];
  if (target.sessionId) capture.push("--session", shellQuote(target.sessionId));
  if (plan.cut) capture.push(`--${plan.cut.end}`, String(plan.cut.lines));
  capture.push("--label", shellQuote(plan.label));
  // A cut pipeline exits as the agent's would have: with its last command's status, not the tool's.
  return `${plan.cut ? "" : PREFIX}${plan.cd ? `cd ${plan.cd} && ` : ""}${plan.command} 2>&1 | ${capture.join(" ")}`;
}

/** Single-quotes a word for POSIX shells. */
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * The words of one simple command, quotes removed; null when the text is
 * anything more (operators, redirects, substitutions, unbalanced quotes).
 * Strict on purpose: a command it rejects just runs unwrapped.
 */
export function shellWords(text: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return null;
      word += text.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (c === '"') {
      const end = text.indexOf('"', i + 1);
      if (end === -1) return null;
      const quoted = text.slice(i + 1, end);
      if (/[$`\\]/.test(quoted)) return null;
      word += quoted;
      inWord = true;
      i = end;
    } else if (c === " " || c === "\t") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else if (SHELL_SYNTAX.has(c)) {
      return null;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

// ---------------------------------------------------------------- known commands

/** Package managers that run a project script as `<pm> <script>` or `<pm> run <script>`. */
const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Script names whose output is a test, build, lint or type-check report; `test:unit` style variants count. */
const SCRIPT = /^(?:t|test|tests|build|lint|typecheck|type-check|types|tsc|check|verify|validate|ci|e2e|coverage)(?::[\w:.-]+)?$/;
/** A package manager's own commands that install: a dependency whose native build fails prints pages of output. */
const INSTALL = /^(?:install|i|ci|add|update|up|upgrade|rebuild)$/;

/**
 * Tools that print a report and exit. `true`: any use; a pattern: only when
 * the first argument that is not an option matches it (`cargo test`, not `cargo run`).
 */
const TOOLS = new Map<string, true | RegExp>([
  ["vitest", true],
  ["jest", true],
  ["mocha", true],
  ["ava", true],
  ["tsc", true],
  ["eslint", true],
  ["biome", /^(?:check|lint|ci)$/],
  ["playwright", /^test$/],
  ["cypress", /^run$/],
  ["turbo", /^(?:run|test|build|lint)$/],
  ["nx", /^(?:test|build|lint|run-many|affected)$/],
  ["pytest", true],
  ["py.test", true],
  ["tox", true],
  ["nox", true],
  ["mypy", true],
  ["pyright", true],
  ["ruff", /^check$/],
  ["flake8", true],
  ["pylint", true],
  ["cargo", /^(?:test|build|check|clippy|nextest|bench)$/],
  ["go", /^(?:test|build|vet)$/],
  ["golangci-lint", /^run$/],
  ["make", /^(?:all|test|tests|build|check|lint|ci|verify)$/],
  ["gradle", /^(?:test|build|check|assemble|lint)$/],
  ["gradlew", /^(?:test|build|check|assemble|lint)$/],
  ["mvn", /^(?:test|verify|package|install|compile)$/],
  ["mvnw", /^(?:test|verify|package|install|compile)$/],
  ["dotnet", /^(?:test|build)$/],
  ["swift", /^(?:test|build)$/],
  ["xcodebuild", true],
  ["bazel", /^(?:test|build)$/],
  ["ctest", true],
  ["rspec", true],
  ["rake", /^(?:test|spec)$/],
  ["mix", /^(?:test|compile)$/],
  ["phpunit", true],
  ["deno", /^(?:test|lint|check)$/],
]);
/** Tools that run another tool named by the next word. */
const EXEC_RUNNERS = new Map<string, string>([
  ["npx", ""],
  ["bunx", ""],
  ["pnpm", "exec"],
  ["yarn", "exec"],
  ["bun", "x"],
  ["uv", "run"],
  ["poetry", "run"],
  ["pipenv", "run"],
  ["bundle", "exec"],
]);
/** Python modules run with `python -m`. */
const PYTHON_MODULES = new Set(["pytest", "mypy", "unittest", "tox", "pylint", "flake8"]);
/** `python`, `python3`, `python3.12`: the interpreters that run them. */
const PYTHON = /^python(?:3(?:\.\d+)?)?$/;
/** Where a tool may be run from by path (`./gradlew`, `node_modules/.bin/vitest`); other paths are left alone. */
const TOOL_PATHS = ["./", "node_modules/", "vendor/bin/", "bin/"];
/** Commands that keep running (watch mode, servers) would hold their output back until they stop. */
const LONG_RUNNING = /^(?:--watch\w*|watch|--ui|serve|dev|start)$/;

/** True for a known test, build, lint, type-check or install command, given its words. */
export function isSummarizable(input: string[]): boolean {
  let words = input;
  while (words.length && /^[A-Za-z_]\w*=/.test(words[0]!)) words = words.slice(1); // CI=1 pnpm test
  if (!words.length || words.some((word) => LONG_RUNNING.test(word))) return false;
  const [first, second, third] = words as [string, string?, string?];

  if (SCRIPT_RUNNERS.has(first)) {
    if ((second === "run" || second === "run-script") && third !== undefined) return SCRIPT.test(third);
    if (second !== undefined && (SCRIPT.test(second) || INSTALL.test(second))) return true;
  }
  const via = EXEC_RUNNERS.get(first);
  if (via !== undefined) {
    if (via === "") return second !== undefined && isTool(words.slice(1));
    if (second === via) return isTool(words.slice(2));
  }
  if (SCRIPT_RUNNERS.has(first) && second !== undefined && TOOLS.has(second)) return isTool(words.slice(1)); // pnpm vitest
  if (PYTHON.test(first) && second === "-m") return third !== undefined && PYTHON_MODULES.has(third);
  return isTool(words);
}

function isTool(words: string[]): boolean {
  const [command, ...args] = words;
  if (!command) return false;
  if (command.includes("/") && !TOOL_PATHS.some((path) => command.startsWith(path))) return false;
  const rule = TOOLS.get(basename(command));
  if (rule === undefined) return false;
  if (rule === true) return !(basename(command) === "tsc" && args.includes("-w"));
  const action = args.find((arg) => !arg.startsWith("-"));
  return action !== undefined && rule.test(action);
}

// ---------------------------------------------------------------- when the hook runs

/**
 * Permission rules that between them match every command `planWrap`
 * accepts, keyed by its first word so that one command matches one rule.
 * The plugin runs the PreToolUse hook only when one matches (the handler's
 * `if`), so other Bash calls start no process. Claude Code matches them as
 * it matches permission rules: against each part of a compound command
 * (`cd app && pnpm test`), past `VAR=value` and wrappers such as `timeout`.
 */
export function wrapTriggers(): string[] {
  const words = new Set([...SCRIPT_RUNNERS, ...EXEC_RUNNERS.keys(), ...TOOLS.keys()]);
  return [
    ...[...words].map((word) => `Bash(${word} *)`),
    ...["python", "python3", "python3.*"].map((python) => `Bash(${python} -m *)`),
    ...TOOL_PATHS.map((path) => `Bash(${path}*)`),
  ];
}

