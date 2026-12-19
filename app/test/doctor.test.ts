import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Check, doctor, type DoctorOptions, formatChecks, type ProcessResult, type RunProcess, runProcess } from "../src/cli/doctor.ts";
import { runCli } from "../src/cli/run.ts";
import { VERSION } from "../src/version.ts";

const src = join(import.meta.dirname, "..", "src");
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-19T12:00:00Z");

let base: string;
let home: string;
let userHome: string;
let project: string;
/** A dist folder whose entries start the TypeScript sources. */
let dist: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "contunium-doctor-test-"));
  home = join(base, "contunium");
  userHome = join(base, "user");
  project = join(base, "project");
  dist = join(base, "plugin", "dist");
  for (const dir of [userHome, project, dist]) mkdirSync(dir, { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(dist, "hook.mjs"), `import ${JSON.stringify(join(src, "hooks", "main.ts"))};\n`);
  writeFileSync(join(dist, "server.mjs"), `import ${JSON.stringify(join(src, "mcp", "main.ts"))};\n`);
  writeFileSync(join(dist, "cli.mjs"), "");
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

const ok = (stdout: string): ProcessResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const installed = (entries: Record<string, unknown>[]) => ok(JSON.stringify(entries));
const ours = (extra: Record<string, unknown> = {}) => ({ id: "contunium@contunium", version: "0.1.0", scope: "user", enabled: true, installPath: join(base, "plugin"), ...extra });

/** `claude` answers as given; node runs for real. */
function claude(version: ProcessResult | null, list: ProcessResult | null): RunProcess {
  return async (program, args, options) => {
    if (program !== "claude") return runProcess(program, args, options);
    return args[0] === "--version" ? version : list;
  };
}

/** The Node.js running the tests; without `probe` it counts as too old, so the hook and server are not started. */
const node = (probe: boolean) => ({ version: process.versions.node, path: process.execPath, supported: probe });

async function check(name: string, options: Partial<DoctorOptions> = {}, probe = false): Promise<Check> {
  const checks = await doctor({ cwd: project, env: {}, home, userHome, now: NOW, node: node(probe), run: claude(ok("2.1.348 (Claude Code)\n"), installed([ours()])), ...options });
  const found = checks.find((c) => c.name === name);
  if (!found) throw new Error(`no ${name} check in ${checks.map((c) => c.name).join(", ")}`);
  return found;
}

describe("doctor: Node.js and Claude Code", () => {
  it("fails on a Node.js without node:sqlite, and does not try the hook or the server with it", async () => {
    const checks = await doctor({ cwd: project, env: {}, home, userHome, now: NOW, node: { version: "20.20.2", path: "/usr/bin/node", supported: false }, run: claude(ok("2.1.348"), installed([ours()])) });
    expect(checks[0]).toMatchObject({ name: "Node.js", status: "fail" });
    expect(checks[0]!.detail).toContain("20.20.2 (/usr/bin/node) has no node:sqlite; Contunium needs 22.13 or later");
    expect(checks[0]!.fix).toContain("first `node` on the PATH Claude Code starts with");
    expect(checks.filter((c) => c.name === "Hook" || c.name === "MCP server").map((c) => c.status)).toEqual(["skip", "skip"]);
  });

  it("checks the Claude Code version against plugin.json's engines", async () => {
    expect(await check("Claude Code")).toMatchObject({ status: "ok", detail: "2.1.348" });
    expect(await check("Claude Code", { run: claude(ok("2.1.100 (Claude Code)"), installed([ours()])) })).toMatchObject({ status: "fail", detail: "2.1.100; the plugin needs 2.1.121 or later", fix: "claude update" });
  });

  it("without claude on the PATH, warns and leaves the plugin unchecked", async () => {
    expect(await check("Claude Code", { run: claude(null, null) })).toMatchObject({ status: "warn" });
    expect(await check("Plugin", { run: claude(null, null) })).toMatchObject({ status: "skip" });
  });
});

describe("doctor: the plugin", () => {
  const plugin = (entries: Record<string, unknown>[]) => check("Plugin", { run: claude(ok("2.1.348"), installed(entries)) });

  it("finds it on, and says where it loads from", async () => {
    const found = await plugin([ours({ scope: "local", projectPath: project, readFromFolder: join(base, "plugin") })]);
    expect(found).toMatchObject({ status: "ok", detail: `contunium@contunium 0.1.0, local scope, on here; loads from ${join(base, "plugin")}` });
  });

  it("gives the install command when it is not there", async () => {
    const found = await plugin([{ id: "firebase@firebase", version: "1.1.0", scope: "user", enabled: true, installPath: "/x" }]);
    expect(found).toMatchObject({ status: "fail", detail: "Contunium is not installed for this folder" });
    expect(found.fix).toContain("claude plugin install contunium@contunium");
  });

  it("tells an install for another project from one turned off here", async () => {
    const other = join(base, "other");
    const elsewhere = await plugin([ours({ scope: "local", enabled: false, projectPath: other })]);
    expect(elsewhere).toMatchObject({ status: "fail", detail: `Contunium is installed only for ${other} (local scope)` });
    expect(elsewhere.fix).toContain("--scope user");
    const off = await plugin([ours({ scope: "project", enabled: false, projectPath: project })]);
    expect(off).toMatchObject({ status: "fail", detail: "contunium@contunium (project scope) is installed but off here", fix: "claude plugin enable contunium@contunium --scope project" });
    expect(await plugin([ours({ enabled: false })])).toMatchObject({ fix: "claude plugin enable contunium@contunium --scope user" });
  });

  it("reports Claude Code's load errors", async () => {
    const found = await plugin([ours({ errors: ["hooks/hooks.json: Unexpected token"] })]);
    expect(found.status).toBe("fail");
    expect(found.detail).toContain("Claude Code could not load it: hooks/hooks.json: Unexpected token");
  });

  it("warns when the list cannot be read", async () => {
    expect(await check("Plugin", { run: claude(ok("2.1.348"), ok("not json")) })).toMatchObject({ status: "warn", detail: "could not read Claude Code's plugin list: it is not a list" });
    expect(await check("Plugin", { run: claude(ok("2.1.348"), { code: 1, stdout: "", stderr: "unknown option '--json'\n", timedOut: false }) })).toMatchObject({ status: "warn", detail: "could not read Claude Code's plugin list: `claude plugin list` failed: unknown option '--json'" });
  });
});

describe("doctor: the hook and the MCP server, run for real", () => {
  it("starts the server and lists its tools", async () => {
    const found = await check("MCP server", {}, true);
    expect(found.status).toBe("ok");
    expect(found.detail).toMatch(/^started; 7 tools \(.*search.*\)$/);
  }, 30_000);

  it("feeds the hook a long Bash output; from the sources it cannot wrap, as no cli.mjs is beside them", async () => {
    const found = await check("Hook", {}, true);
    expect(found).toMatchObject({ status: "fail" });
    expect(found.detail).toMatch(/^`npm test` was not wrapped for capture/);
  }, 30_000);

  it("says what came back when the hook gives nothing", async () => {
    writeFileSync(join(dist, "hook.mjs"), "process.exitCode = 0;\n");
    expect(await check("Hook", {}, true)).toMatchObject({ status: "fail", detail: "a 12 KB Bash output came back unchanged" });
    writeFileSync(join(dist, "hook.mjs"), "console.error('boom'); process.exit(3);\n");
    expect((await check("Hook", {}, true)).detail).toBe("a 12 KB Bash output came back unchanged: boom");
    rmSync(join(dist, "server.mjs"));
    expect(await check("MCP server", {}, true)).toMatchObject({ status: "fail", detail: `${join(dist, "server.mjs")} is missing` });
  }, 30_000);

  it("passes with a hook that summarizes and wraps", async () => {
    writeFileSync(
      join(dist, "hook.mjs"),
      `let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
        const e = JSON.parse(s);
        const out = e.hook_event_name === "PostToolUse" ? { updatedToolOutput: { stdout: "[contunium] Output was 12 KB" } } : { updatedInput: { command: "set -o pipefail; npm test 2>&1 | node cli.mjs capture --label x" } };
        process.stdout.write(JSON.stringify({ hookSpecificOutput: out }));
      });\n`,
    );
    expect(await check("Hook", {}, true)).toMatchObject({ status: "ok", detail: "shortened a 12 KB Bash output to 28 B; wrapped `npm test`" });
  }, 30_000);
});

describe("doctor: data, config, permissions, errors", () => {
  it("fails on a data folder other users can open", async () => {
    expect(await check("Data folder")).toMatchObject({ status: "ok" });
    mkdirSync(join(home, "projects", "shop-1"), { recursive: true, mode: 0o700 });
    chmodSync(join(home, "projects"), 0o700);
    writeFileSync(join(home, "projects", "shop-1", "contunium.db"), "x", { mode: 0o644 });
    const found = await check("Data folder");
    expect(found).toMatchObject({ status: "fail", fix: `chmod -R go-rwx ${home}` });
    expect(found.detail).toContain(`other users can open 1 file or folder in it, such as ${join(home, "projects", "shop-1", "contunium.db")} (1 project, 1 B)`);
    chmodSync(home, 0o755);
    expect((await check("Data folder")).detail).toContain("other users can open the folder itself and 1 file or folder in it");
  });

  it("is fine before the data folder exists", async () => {
    rmSync(home, { recursive: true });
    expect(await check("Data folder")).toMatchObject({ status: "ok", detail: `${home} is not there yet; it is made, private, on first use` });
  });

  it("fails on a config.json Contunium cannot use", async () => {
    expect(await check("Config")).toMatchObject({ status: "ok", detail: "defaults (no config.json)" });
    writeFileSync(join(home, "config.json"), '{ "replyBytes": 10 }');
    expect(await check("Config")).toMatchObject({ status: "fail", detail: `${join(home, "config.json")}: replyBytes must be a whole number from 512 to 65536` });
  });

  it("warns when a Claude Code settings file cannot be read", async () => {
    expect(await check("Permissions")).toMatchObject({ status: "ok" });
    mkdirSync(join(userHome, ".claude"));
    writeFileSync(join(userHome, ".claude", "settings.json"), "{ not json");
    const found = await check("Permissions");
    expect(found).toMatchObject({ status: "warn", fix: "fix the JSON in that file" });
    expect(found.detail).toMatch(/^cannot read ~\/\.claude\/settings\.json, so in default, acceptEdits and dontAsk modes it leaves test, build, lint and install commands unwrapped/);
  });

  it("reads the hook error log of the last 7 days, and names the Node.js the hook found", async () => {
    expect(await check("Hook errors")).toMatchObject({ status: "ok", detail: "none in the last 7 days" });
    const at = (ms: number) => new Date(NOW - ms).toISOString();
    writeFileSync(
      join(home, "hook-errors.log"),
      [
        `${at(9 * DAY)} PostToolUse Bash: Error: too old to count`,
        `${at(2 * DAY)} capture: Error: disk full`,
        `${at(DAY)} PostToolUse Read: SqliteError: database is locked`,
        "",
      ].join("\n"),
    );
    const found = await check("Hook errors");
    expect(found).toMatchObject({ status: "warn" });
    expect(found.detail).toMatch(/^2 errors in the last 7 days \(capture 1, PostToolUse Read 1\); the latest on 2026-12-18 12:00 UTC: SqliteError: database is locked\. The log, .*hook-errors\.log, holds no command output/);
    writeFileSync(join(home, "hook-errors.log.1"), `${at(3 * DAY)} PostToolUse Bash: OldNodeError: Contunium needs Node.js 22.13 or later; ${userHome}/.nvm/versions/node/v20.20.2/bin/node is Node.js 20.20.2\n`);
    const old = await check("Hook errors");
    expect(old.detail).toBe("on 2026-12-16 12:00 UTC Claude Code ran the hook with an older Node.js and it did nothing: Contunium needs Node.js 22.13 or later; ~/.nvm/versions/node/v20.20.2/bin/node is Node.js 20.20.2");
  });
});

describe("doctor: the report", () => {
  it("puts each fix under its check and counts what is wrong", () => {
    const text = formatChecks([
      { name: "Node.js", status: "ok", detail: "24.22.0" },
      { name: "Plugin", status: "fail", detail: "off here", fix: "claude plugin enable contunium@contunium" },
      { name: "Hook errors", status: "warn", detail: "3 errors" },
      { name: "Hook", status: "skip", detail: "not tried" },
    ]);
    expect(text).toBe(
      [
        `contunium doctor ${VERSION}`,
        "",
        "✓ Node.js      24.22.0",
        "✗ Plugin       off here",
        "               fix: claude plugin enable contunium@contunium",
        "! Hook errors  3 errors",
        "- Hook         not tried",
        "",
        "1 problem, 1 warning.",
        "",
      ].join("\n"),
    );
    expect(formatChecks([{ name: "Node.js", status: "ok", detail: "24" }])).toContain("\nNo problems found.\n");
  });

  it("exits 1 on a problem, 0 with --exit-zero, and prints JSON with --json", async () => {
    writeFileSync(join(home, "config.json"), "{");
    const io = (out: string[]) => ({ stdout: (t: string) => out.push(t), stderr: () => {}, readStdin: async () => ({ text: "" }), cwd: project, env: { CONTUNIUM_HOME: home, PATH: "" } });
    const out: string[] = [];
    expect(await runCli(["doctor"], io(out))).toBe(1);
    expect(out.join("")).toContain("✗ Config");
    expect(await runCli(["doctor", "--exit-zero"], io([]))).toBe(0);
    const json: string[] = [];
    await runCli(["doctor", "--json", "--exit-zero"], io(json));
    const report = JSON.parse(json.join(""));
    expect(report).toMatchObject({ version: VERSION, ok: false });
    expect(report.checks.find((c: Check) => c.name === "Config").status).toBe("fail");
  }, 30_000);
});

describe("without node:sqlite (as on Node.js before 22.13)", () => {
  // The flag switches node:sqlite off in this Node.js, as if it were older.
  const old = (entry: string, args: string[], input = "") =>
    spawnSync(process.execPath, ["--no-experimental-sqlite", join(src, entry), ...args], { input, encoding: "utf8", env: { CONTUNIUM_HOME: home, PATH: "" }, cwd: project });

  it("the hook stays silent and wraps nothing; the error log says which Node.js ran it", () => {
    const run = old("hooks/main.ts", [], JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", permission_mode: "bypassPermissions", cwd: project, tool_input: { command: "npm test" } }));
    expect({ status: run.status, stdout: run.stdout, stderr: run.stderr }).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(readFileSync(join(home, "hook-errors.log"), "utf8")).toMatch(/ PreToolUse Bash: OldNodeError: Contunium needs Node\.js 22\.13 or later; .+ is Node\.js \d+/);
  });

  it("the CLI still starts, so doctor can say what is wrong; the MCP server says why it stops", () => {
    expect(old("cli/main.ts", ["version"]).stdout).toBe(`${VERSION}\n`);
    const report = old("cli/main.ts", ["doctor", "--exit-zero"]);
    expect(report.status).toBe(0);
    expect(report.stdout).toMatch(/✗ Node\.js +\S+ \(.+\) has no node:sqlite; Contunium needs 22\.13 or later/);
    expect(report.stdout).toContain("- Hook         not tried: it needs a newer Node.js");
    const server = old("mcp/main.ts", []);
    expect(server.status).toBe(1);
    expect(server.stderr).toMatch(/^contunium: could not start the MCP server: Contunium needs Node\.js 22\.13 or later/);
  }, 30_000);
});
