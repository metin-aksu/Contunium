import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, type Stats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPermissionRules } from "../permissions/settings.ts";
import { configPath, loadConfig } from "../shared/config.ts";
import { humanBytes, plural } from "../shared/format.ts";
import { byteLength } from "../store/chunker.ts";
import { MIN_NODE, nodeSupported } from "../store/sqlite.ts";
import { MIN_CLAUDE_CODE, VERSION } from "../version.ts";

// `contunium doctor`: checks what Contunium needs, one line per check, and
// gives a command for each problem. It changes nothing. The hook and the MCP
// server are tried for real, with a made-up tool call, in a folder of their
// own: nothing reaches the user's data. Run inside Claude Code
// (/contunium:doctor) it sees the PATH, and so the Node.js, the hooks get.

export type Status = "ok" | "warn" | "fail" | "skip";

export interface Check {
  name: string;
  status: Status;
  detail: string;
  /** A command or step that fixes it. */
  fix?: string;
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs: number;
  /** Keep stdin open until stdout passes this test (a server that stops when stdin closes). */
  until?: (stdout: string) => boolean;
}

/** Runs a program; null when it is not there to run. */
export type RunProcess = (program: string, args: string[], options: RunOptions) => Promise<ProcessResult | null>;

export interface DoctorOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Contunium's data folder. */
  home: string;
  /** The user's home folder: Claude Code's settings, and `~` in what is shown. */
  userHome?: string;
  now?: number;
  run?: RunProcess;
  /** The Node.js running this; it also runs the hook and server tried here. */
  node?: { version: string; path: string; supported: boolean };
  /** Where hook.mjs, server.mjs and cli.mjs are when Claude Code's plugin list names no plugin folder: next to this file. */
  ownDist?: string;
}

const CLAUDE_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 20_000;
const ERROR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const PROBE_OUTPUT_BYTES = 12 * 1024;

export async function doctor(options: DoctorOptions): Promise<Check[]> {
  const run = options.run ?? runProcess;
  const userHome = options.userHome ?? homedir();
  const node = options.node ?? { version: process.versions.node, path: process.execPath, supported: nodeSupported() };
  const show = (path: string) => (path === userHome || path.startsWith(userHome + sep) ? `~${path.slice(userHome.length)}` : path);

  const [claude, plugins] = await Promise.all([
    run("claude", ["--version"], { cwd: options.cwd, env: options.env, timeoutMs: CLAUDE_TIMEOUT_MS }),
    run("claude", ["plugin", "list", "--json"], { cwd: options.cwd, env: options.env, timeoutMs: CLAUDE_TIMEOUT_MS }),
  ]);
  const listed = readPluginList(plugins);
  const ours = Array.isArray(listed) ? listed.filter((plugin) => plugin.id.startsWith("contunium@")) : [];
  const active = ours.find((plugin) => plugin.enabled);
  const folder = active?.readFromFolder ?? active?.installPath;
  const dist = folder ? join(folder, "dist") : (options.ownDist ?? fileURLToPath(new URL(".", import.meta.url)));

  const checks: Check[] = [nodeCheck(node, show)];
  checks.push(claudeCheck(claude));
  checks.push(pluginCheck(listed, ours, active, options.cwd, show));
  const probes = node.supported
    ? await Promise.all([hookCheck(run, node.path, dist, options.env, show), serverCheck(run, node.path, dist, options.env, show)])
    : [skipped("Hook", "not tried: it needs a newer Node.js"), skipped("MCP server", "not tried: it needs a newer Node.js")];
  checks.push(...probes);
  checks.push(dataCheck(options.home, show));
  checks.push(configCheck(options.home, show));
  checks.push(permissionsCheck(options, userHome, show));
  checks.push(errorsCheck(options.home, options.now ?? Date.now(), userHome, show));
  return checks;
}

/** The report as text: a line per check, its fix under it, then a count. */
export function formatChecks(checks: Check[]): string {
  const marks: Record<Status, string> = { ok: "✓", warn: "!", fail: "✗", skip: "-" };
  const width = Math.max(...checks.map((check) => check.name.length));
  const lines = [`contunium doctor ${VERSION}`, ""];
  for (const check of checks) {
    lines.push(`${marks[check.status]} ${check.name.padEnd(width)}  ${check.detail}`);
    if (check.fix) lines.push(`  ${" ".repeat(width)}  fix: ${check.fix}`);
  }
  const failed = checks.filter((check) => check.status === "fail").length;
  const warned = checks.filter((check) => check.status === "warn").length;
  lines.push("", failed || warned ? [failed ? plural(failed, "problem") : "", warned ? plural(warned, "warning") : ""].filter(Boolean).join(", ") + "." : "No problems found.");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- the checks

function nodeCheck(node: { version: string; path: string; supported: boolean }, show: (path: string) => string): Check {
  if (node.supported) return { name: "Node.js", status: "ok", detail: `${node.version} (${show(node.path)})` };
  return {
    name: "Node.js",
    status: "fail",
    detail: `${node.version} (${show(node.path)}) has no node:sqlite; Contunium needs ${MIN_NODE} or later and does nothing without it`,
    fix: `install Node.js ${MIN_NODE} or later (https://nodejs.org) and make it the first \`node\` on the PATH Claude Code starts with`,
  };
}

function claudeCheck(result: ProcessResult | null): Check {
  if (!result) return { name: "Claude Code", status: "warn", detail: "`claude` is not on the PATH here, so the plugin was not checked", fix: "run this where `claude` works, or /contunium:doctor in Claude Code" };
  const version = /\b(\d+\.\d+\.\d+)\b/.exec(result.stdout)?.[1];
  if (result.code !== 0 || !version) return { name: "Claude Code", status: "warn", detail: `\`claude --version\` did not give a version${firstLine(result.stderr)}` };
  if (compareVersions(version, MIN_CLAUDE_CODE) < 0) return { name: "Claude Code", status: "fail", detail: `${version}; the plugin needs ${MIN_CLAUDE_CODE} or later`, fix: "claude update" };
  return { name: "Claude Code", status: "ok", detail: version };
}

function pluginCheck(listed: InstalledPlugin[] | string | null, ours: InstalledPlugin[], active: InstalledPlugin | undefined, cwd: string, show: (path: string) => string): Check {
  if (listed === null) return skipped("Plugin", "not checked without `claude`");
  if (typeof listed === "string") return { name: "Plugin", status: "warn", detail: `could not read Claude Code's plugin list: ${listed}` };
  if (ours.length === 0) {
    return { name: "Plugin", status: "fail", detail: "Contunium is not installed for this folder", fix: "claude plugin marketplace add metin-aksu/Contunium, then claude plugin install contunium@contunium" };
  }
  if (!active) {
    // A local or project install belongs to one project; elsewhere it is not off but absent.
    const elsewhere = ours.filter((plugin) => plugin.projectPath !== undefined && !inside(cwd, plugin.projectPath));
    if (elsewhere.length === ours.length) {
      return {
        name: "Plugin",
        status: "fail",
        detail: `Contunium is installed only for ${elsewhere.map((plugin) => `${show(plugin.projectPath!)} (${plugin.scope} scope)`).join(", ")}`,
        fix: `claude plugin install ${ours[0]!.id} --scope user (everywhere) or --scope local (this project)`,
      };
    }
    const off = ours.find((plugin) => !elsewhere.includes(plugin))!;
    return { name: "Plugin", status: "fail", detail: `${off.id} (${off.scope} scope) is installed but off here`, fix: `claude plugin enable ${off.id} --scope ${off.scope}` };
  }
  const where = `${active.id} ${active.version}, ${active.scope} scope, on here; loads from ${show(active.readFromFolder ?? active.installPath)}`;
  if (active.errors.length) return { name: "Plugin", status: "fail", detail: `${where}; Claude Code could not load it: ${active.errors.join("; ")}`, fix: `claude plugin update ${active.id}` };
  return { name: "Plugin", status: "ok", detail: where };
}

/** Feeds the hook one long Bash output and one test command, as Claude Code would. */
async function hookCheck(run: RunProcess, node: string, dist: string, env: NodeJS.ProcessEnv, show: (path: string) => string): Promise<Check> {
  const hook = join(dist, "hook.mjs");
  if (!existsSync(hook)) return { name: "Hook", status: "fail", detail: `${show(hook)} is missing`, fix: "reinstall the plugin" };
  return withScratch(async (scratch) => {
    const output = probeOutput();
    const call = async (payload: Record<string, unknown>) => {
      const result = await run(node, [hook], { cwd: scratch.work, env: scratch.env(env), input: JSON.stringify({ session_id: "contunium-doctor", cwd: scratch.work, ...payload }), timeoutMs: PROBE_TIMEOUT_MS });
      return { result, reply: parseJson(result?.stdout) };
    };
    const after = await call({ hook_event_name: "PostToolUse", tool_name: "Bash", permission_mode: "default", tool_input: { command: "npm run build" }, tool_response: { stdout: output, stderr: "", interrupted: false, isImage: false } });
    const summary = textAt(after.reply, ["hookSpecificOutput", "updatedToolOutput", "stdout"]);
    if (!summary?.startsWith("[contunium]")) {
      return { name: "Hook", status: "fail", detail: `a ${humanBytes(byteLength(output))} Bash output came back unchanged${why(after.result, scratch)}` };
    }
    const before = await call({ hook_event_name: "PreToolUse", tool_name: "Bash", permission_mode: "bypassPermissions", tool_input: { command: "npm test" } });
    const wrapped = textAt(before.reply, ["hookSpecificOutput", "updatedInput", "command"]);
    if (!wrapped?.includes(" capture ")) {
      return { name: "Hook", status: "fail", detail: `\`npm test\` was not wrapped for capture${existsSync(join(dist, "cli.mjs")) ? why(before.result, scratch) : `: ${show(join(dist, "cli.mjs"))} is missing`}` };
    }
    return { name: "Hook", status: "ok", detail: `shortened a ${humanBytes(byteLength(output))} Bash output to ${humanBytes(byteLength(summary))}; wrapped \`npm test\`` };
  });
}

/** Starts the MCP server and asks for its tools, as Claude Code does at the start of a session. */
async function serverCheck(run: RunProcess, node: string, dist: string, env: NodeJS.ProcessEnv, show: (path: string) => string): Promise<Check> {
  const server = join(dist, "server.mjs");
  if (!existsSync(server)) return { name: "MCP server", status: "fail", detail: `${show(server)} is missing`, fix: "reinstall the plugin" };
  return withScratch(async (scratch) => {
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "contunium-doctor", version: VERSION } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ];
    const result = await run(node, [server], {
      cwd: scratch.work,
      env: { ...scratch.env(env), CONTUNIUM_PROJECT_DIR: scratch.work },
      input: messages.map((message) => JSON.stringify(message)).join("\n") + "\n",
      timeoutMs: PROBE_TIMEOUT_MS,
      until: (stdout) => stdout.split("\n").some((line) => parseJson(line)?.id === 2),
    });
    const reply = result?.stdout.split("\n").map(parseJson).find((message) => message?.id === 2);
    const tools = Array.isArray(reply?.result?.tools) ? (reply.result.tools as { name?: unknown }[]).map((tool) => String(tool.name)) : [];
    if (!tools.includes("search")) return { name: "MCP server", status: "fail", detail: `it did not list its tools${why(result, scratch)}` };
    return { name: "MCP server", status: "ok", detail: `started; ${plural(tools.length, "tool")} (${tools.join(", ")})` };
  });
}

function dataCheck(home: string, show: (path: string) => string): Check {
  if (!existsSync(home)) return { name: "Data folder", status: "ok", detail: `${show(home)} is not there yet; it is made, private, on first use` };
  const open: string[] = [];
  let bytes = 0;
  const walk = (path: string, stats: Stats, depth: number) => {
    if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) open.push(path);
    if (stats.isFile()) bytes += stats.size;
    if (!stats.isDirectory() || depth > 3) return;
    for (const name of readdirSync(path)) walk(join(path, name), lstatSync(join(path, name)), depth + 1);
  };
  try {
    walk(home, lstatSync(home), 0);
  } catch (error) {
    return { name: "Data folder", status: "fail", detail: `${show(home)} could not be read: ${(error as Error).message}`, fix: `check who owns ${show(home)}` };
  }
  const projects = existsSync(join(home, "projects")) ? readdirSync(join(home, "projects")).length : 0;
  const size = `${plural(projects, "project")}, ${humanBytes(bytes)}`;
  if (open.length) {
    const within = open.filter((path) => path !== home);
    const what = [open.includes(home) ? "the folder itself" : "", within.length ? `${within.length === 1 ? "1 file or folder" : `${within.length} files or folders`} in it, such as ${show(within[0]!)}` : ""];
    return {
      name: "Data folder",
      status: "fail",
      detail: `${show(home)}: other users can open ${what.filter(Boolean).join(" and ")} (${size})`,
      fix: `chmod -R go-rwx ${show(home)}`,
    };
  }
  return { name: "Data folder", status: "ok", detail: `${show(home)}, readable by you only; ${size}` };
}

function configCheck(home: string, show: (path: string) => string): Check {
  const file = configPath(home);
  try {
    loadConfig(home);
  } catch (error) {
    return { name: "Config", status: "fail", detail: (error as Error).message.replaceAll(file, show(file)), fix: `fix or delete ${show(file)} (the README lists the settings)` };
  }
  return { name: "Config", status: "ok", detail: existsSync(file) ? `${show(file)} is valid` : "defaults (no config.json)" };
}

function permissionsCheck(options: DoctorOptions, userHome: string, show: (path: string) => string): Check {
  const rules = loadPermissionRules({ env: options.env, projectDir: options.env.CLAUDE_PROJECT_DIR || options.cwd, home: userHome });
  if (rules.allowComplete) return { name: "Permissions", status: "ok", detail: "Claude Code's settings files are readable" };
  const unread = rules.unread.length ? `cannot read ${rules.unread.map(show).join(", ")}` : "cannot read managed policy on Windows";
  return {
    name: "Permissions",
    status: "warn",
    detail: `${unread}, so in default, acceptEdits and dontAsk modes it leaves test, build, lint and install commands unwrapped (their output is still shortened when they pass)`,
    fix: rules.unread.some((file) => file.endsWith(".json")) ? "fix the JSON in that file" : undefined,
  };
}

/** The hook and `capture` stay silent towards the agent; their failures are only in this log. */
function errorsCheck(home: string, now: number, userHome: string, show: (path: string) => string): Check {
  const file = join(home, "hook-errors.log");
  const lines = [`${file}.1`, file].flatMap((path) => {
    try {
      return readFileSync(path, "utf8").split("\n");
    } catch {
      return [];
    }
  });
  const recent = lines.map(parseErrorLine).filter((entry): entry is ErrorEntry => entry !== null && now - entry.time <= ERROR_WINDOW_MS);
  if (recent.length === 0) return { name: "Hook errors", status: "ok", detail: "none in the last 7 days" };
  const oldNode = recent.filter((entry) => entry.message.startsWith("OldNodeError: ")).at(-1);
  if (oldNode) {
    return {
      name: "Hook errors",
      status: "warn",
      detail: `on ${when(oldNode.time)} Claude Code ran the hook with an older Node.js and it did nothing: ${oldNode.message.slice("OldNodeError: ".length).replaceAll(userHome + sep, `~${sep}`)}`,
      fix: `make Node.js ${MIN_NODE} or later the first \`node\` on the PATH Claude Code starts with; then start a new session`,
    };
  }
  const where = new Map<string, number>();
  for (const entry of recent) where.set(entry.where, (where.get(entry.where) ?? 0) + 1);
  const latest = recent.at(-1)!;
  return {
    name: "Hook errors",
    status: "warn",
    detail: `${plural(recent.length, "error")} in the last 7 days (${[...where].map(([name, count]) => `${name} ${count}`).join(", ")}); the latest on ${when(latest.time)}: ${latest.message}. The log, ${show(file)}, holds no command output and can go in a bug report`,
  };
}

// ---------------------------------------------------------------- helpers

interface InstalledPlugin {
  id: string;
  version: string;
  scope: string;
  enabled: boolean;
  installPath: string;
  readFromFolder?: string;
  /** The project a local or project install belongs to. */
  projectPath?: string;
  errors: string[];
}

/** `claude plugin list --json` (documented: id, version, scope, enabled and installPath are always there); a reason when it cannot be read; null without `claude`. */
function readPluginList(result: ProcessResult | null): InstalledPlugin[] | string | null {
  if (!result) return null;
  if (result.timedOut) return "`claude plugin list` did not finish";
  if (result.code !== 0) return `\`claude plugin list\` failed${firstLine(result.stderr)}`;
  const value = parseJson(result.stdout);
  const list: unknown = Array.isArray(value) ? value : value?.installed;
  if (!Array.isArray(list)) return "it is not a list";
  return list.flatMap((item: unknown): InstalledPlugin[] => {
    if (typeof item !== "object" || item === null) return [];
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || typeof entry.enabled !== "boolean" || typeof entry.installPath !== "string") return [];
    return [
      {
        id: entry.id,
        version: typeof entry.version === "string" ? entry.version : "unknown",
        scope: typeof entry.scope === "string" ? entry.scope : "unknown",
        enabled: entry.enabled,
        installPath: entry.installPath,
        readFromFolder: typeof entry.readFromFolder === "string" ? entry.readFromFolder : undefined,
        projectPath: typeof entry.projectPath === "string" ? entry.projectPath : undefined,
        errors: Array.isArray(entry.errors) ? entry.errors.filter((error): error is string => typeof error === "string") : [],
      },
    ];
  });
}

interface Scratch {
  work: string;
  home: string;
  env: (base: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

/** A folder of its own for a trial run: its own data folder, project and Claude Code settings, removed afterwards. */
async function withScratch<T>(work: (scratch: Scratch) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "contunium-doctor-"));
  const scratch: Scratch = {
    work: join(root, "project"),
    home: join(root, "home"),
    env: (base) => ({ ...base, CONTUNIUM_HOME: join(root, "home"), CLAUDE_PROJECT_DIR: join(root, "project"), CLAUDE_CONFIG_DIR: join(root, "claude") }),
  };
  mkdirSync(scratch.work);
  try {
    return await work(scratch);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Why a trial run gave nothing: its own error log, or what it printed. */
function why(result: ProcessResult | null, scratch: Scratch): string {
  if (!result) return ": node did not start";
  if (result.timedOut) return `: no answer in ${PROBE_TIMEOUT_MS / 1000} s`;
  try {
    const logged = readFileSync(join(scratch.home, "hook-errors.log"), "utf8").trim().split("\n").at(-1);
    const entry = logged ? parseErrorLine(logged) : null;
    if (entry) return `: ${entry.message}`;
  } catch {
    // Nothing logged.
  }
  return firstLine(result.stderr) || (result.code ? `: it exited with ${result.code}` : "");
}

/** About 12 KB of build output no tool's view knows: the plain summary. */
function probeOutput(): string {
  const lines: string[] = [];
  for (let n = 1; byteLength(lines.join("\n")) < PROBE_OUTPUT_BYTES; n++) lines.push(`  compiled src/module-${n}.ts in ${(n * 37) % 400} ms`);
  return `${lines.join("\n")}\nbuild finished\n`;
}

interface ErrorEntry {
  time: number;
  where: string;
  message: string;
}

/** `2026-12-19T10:37:34.259Z PostToolUse Bash: OldNodeError: …`, as `logFailure` writes it. */
function parseErrorLine(line: string): ErrorEntry | null {
  const match = /^(\S+) ([^:]+): (.*)$/.exec(line);
  const time = match ? Date.parse(match[1]!) : Number.NaN;
  return match && !Number.isNaN(time) ? { time, where: match[2]!, message: match[3]! } : null;
}

/** Whether `path` is `folder` or inside it, symbolic links followed (macOS's /tmp is /private/tmp). */
function inside(path: string, folder: string): boolean {
  const real = (at: string) => {
    try {
      return realpathSync.native(at);
    } catch {
      return resolve(at);
    }
  };
  const rest = relative(real(folder), real(path));
  return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
}

function skipped(name: string, detail: string): Check {
  return { name, status: "skip", detail };
}

function firstLine(text: string): string {
  const line = text.split("\n").find((part) => part.trim())?.trim();
  return line ? `: ${line.slice(0, 200)}` : "";
}

function when(time: number): string {
  return new Date(time).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function textAt(value: unknown, path: string[]): string | undefined {
  let at: unknown = value;
  for (const key of path) at = typeof at === "object" && at !== null ? (at as Record<string, unknown>)[key] : undefined;
  return typeof at === "string" ? at : undefined;
}

/** JSON of unknown shape, read field by field by the caller. */
function parseJson(text: string | undefined): any {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
  return 0;
}

/** Runs a program with a time limit, without a shell. */
export const runProcess: RunProcess = (program, args, options) =>
  new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(program, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    const finish = (result: ProcessResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.on("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" ? null : { code: null, stdout, stderr: stderr || error.message, timedOut }));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (options.until?.(stdout)) child.stdin.end();
    });
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("close", (code) => finish({ code, stdout, stderr, timedOut }));
    child.stdin.on("error", () => {
      // The program left before reading everything.
    });
    if (options.input !== undefined) child.stdin.write(options.input);
    if (!options.until) child.stdin.end();
  });
