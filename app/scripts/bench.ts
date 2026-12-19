// Benchmark: the same tasks with Contunium on and off, in real `claude -p`
// sessions. For each run it records whether the answer holds every fact the
// task needs, the bytes of tool results the agent saw, the largest context,
// the input tokens of all requests, output tokens, turns and time; then
// writes a Markdown report and every run's numbers and answer as JSON.
//
//   pnpm bench [options]          (pnpm build, then node scripts/bench.ts [options])
//     --runs <n>            runs per scenario and mode (3)
//     --model <name>        model for claude -p (haiku)
//     --scenarios <a,b>     some of: vitest, jest, tsc, eslint, log, checkup (all)
//     --modes <on,off>      (both)
//     --parallel <n>        sessions at a time (2)
//     --dir <folder>        where the runs go (a new folder under the system temp folder);
//                           a folder of an earlier call keeps its finished runs and
//                           starts only the rest, so a run stopped at a usage limit
//                           goes on where it stopped
//     --config <json>       Contunium settings for the runs with it on, as in config.json:
//                           '{"replyBytes": 8192}' to compare a setting with the default
//
// Runs use the user's own Claude Code login. The plugin comes from app/plugin
// (built by `pnpm build`); the run's data goes to a CONTUNIUM_HOME of its own.
// Every plugin Claude Code has installed is off in the runs, so the only plugin
// that changes what the agent sees is the one under test.
// The tools are installed from npm once per set of versions, into a folder
// under the system temp folder that later calls use again.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/shared/config.ts";
import { SCENARIOS, type Scenario } from "./bench-scenarios.ts";

const app = resolve(import.meta.dirname, "..");
const fixtures = join(app, "test", "fixtures", "output");
const pluginDir = join(app, "plugin");
const toolCache = join(tmpdir(), "contunium-bench-tools");
const RUN_TIMEOUT_MS = 15 * 60 * 1000;


export interface Run {
  scenario: string;
  mode: "on" | "off";
  n: number;
  model?: string;
  ok: boolean;
  facts: { found: number; of: number; missing: string[] };
  toolCalls: number;
  /** Tool calls that went back for an output after seeing a shortened view of it (Contunium's, or Claude Code's own `<persisted-output>`). */
  wentBack: number;
  toolResultBytes: number;
  /** Largest context of one request, and the input tokens of all requests together (new, cache writes and reads). */
  peakContext: number;
  inputTokens: number;
  outputTokens: number;
  turns: number;
  seconds: number;
  error?: string;
  answer: string;
}

// ---------------------------------------------------------------- one run

/** Writes the projects the fixtures were recorded in (test/fixtures/output/projects.mjs). */
export function writeSources(folder: string): void {
  rmSync(folder, { recursive: true, force: true });
  const result = spawnSync(process.execPath, [join(fixtures, "projects.mjs"), folder], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`projects.mjs failed: ${result.stderr.trim()}`);
}

interface PackageJson {
  name?: string;
  type?: string;
  devDependencies?: Record<string, string>;
}

function packageOf(sources: string, from: string): PackageJson | null {
  const path = join(sources, from, "package.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as PackageJson) : null;
}

/** The tool versions a scenario's projects pin, together. */
export function dependenciesOf(scenario: Scenario, sources: string): Record<string, string> {
  const all: Record<string, string> = {};
  for (const from of scenario.projects) Object.assign(all, packageOf(sources, from)?.devDependencies);
  return Object.fromEntries(Object.entries(all).sort(([a], [b]) => a.localeCompare(b)));
}

/** Installs a set of versions once, and gives the folder's node_modules. */
export function install(dependencies: Record<string, string>, cache = toolCache): string {
  const dir = join(cache, createHash("sha256").update(JSON.stringify(dependencies)).digest("hex").slice(0, 12));
  const done = join(dir, "installed");
  if (!existsSync(done)) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "bench-tools", private: true, devDependencies: dependencies })}\n`);
    const result = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: dir, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`npm install failed in ${dir}: ${result.stderr.trim()}`);
    writeFileSync(done, "");
  }
  return join(dir, "node_modules");
}

/**
 * Makes the run's project: the scenario's projects merged, a package.json with their tool versions,
 * the recorded files it copies (their /home/dev/<name> made the project's folder), the installed
 * tools and a first commit.
 */
export function setUp(scenario: Scenario, project: string, sources: string, nodeModules: string | null): void {
  mkdirSync(project, { recursive: true });
  for (const from of scenario.projects) {
    const own = join(sources, from, "package.json");
    cpSync(join(sources, from), project, { recursive: true, filter: (path) => path !== own });
  }
  const packages = scenario.projects.flatMap((from) => packageOf(sources, from) ?? []);
  if (packages.length || scenario.scripts) {
    const json = {
      name: packages[0]?.name ?? "shop",
      version: "1.0.0",
      private: true,
      ...(packages.some((pkg) => pkg.type === "module") ? { type: "module" } : {}),
      scripts: scenario.scripts ?? {},
      devDependencies: dependenciesOf(scenario, sources),
    };
    writeFileSync(join(project, "package.json"), `${JSON.stringify(json, null, 2)}\n`);
  }
  for (const [path, text] of Object.entries(scenario.files ?? {})) writeFileSync(join(project, path), text);
  for (const [path, fixture] of Object.entries(scenario.copies ?? {})) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), readFileSync(join(fixtures, fixture), "utf8").replace(/\/home\/dev\/[a-z]+/g, project));
  }
  if (nodeModules) cloneTree(nodeModules, join(project, "node_modules"));
  writeFileSync(join(project, ".gitignore"), "node_modules/\nlogs/\n");
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=dev", "-c", "user.email=dev@example.com", ...args], { cwd: project });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "Initial commit");
}

/** A copy of a folder: on macOS and with reflinks a clone that takes no room. */
function cloneTree(from: string, to: string): void {
  const args = process.platform === "darwin" ? ["-cR", from, to] : ["-R", "--reflink=auto", from, to];
  if (spawnSync("cp", args).status !== 0) cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

interface Options {
  base: string;
  model: string;
  /** Where writeSources put the projects. */
  sources: string;
  /** Each scenario's installed tools. */
  tools: Map<string, string | null>;
  /** config.json for the runs with Contunium on. */
  config?: string;
  /** The ids of the plugins Claude Code has installed. */
  installed: string[];
}

/** The ids `claude plugin list --json` gives for the installed plugins. */
function installedPlugins(): string[] {
  const result = spawnSync("claude", ["plugin", "list", "--json"], { encoding: "utf8" });
  if (result.status !== 0) {
    console.error(`claude plugin list --json failed: ${(result.stderr || result.error?.message || "").trim()}`);
    process.exit(2);
  }
  const list = JSON.parse(result.stdout) as unknown;
  if (!Array.isArray(list)) return [];
  return [...new Set(list.flatMap((plugin: { id?: unknown }) => (typeof plugin?.id === "string" ? [plugin.id] : [])))];
}

async function runOnce(scenario: Scenario, mode: "on" | "off", n: number, { base, model, config, sources, tools, installed }: Options): Promise<Run> {
  const dir = join(base, `${scenario.name}-${mode}-${n}`);
  // What a run that ended with an error left behind (files the agent changed, its index) goes.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // The agent sees its folder's path: one that names the benchmark, the scenario and the mode tells it
  // more than a project's would. The run's folder links to it.
  const project = join(mkdtempSync(join(tmpdir(), "dev-")), scenario.projects[0]!.split("/").pop()!);
  symlinkSync(project, join(dir, "project"));
  setUp(scenario, project, sources, tools.get(scenario.name) ?? null);
  if (config && mode === "on") {
    mkdirSync(join(dir, "home"), { recursive: true });
    writeFileSync(join(dir, "home", "config.json"), config);
  }
  // Installed plugins are off; with Contunium on it comes from app/plugin (--plugin-dir), so an installed
  // copy of it is turned off only in the runs without it.
  const off = installed.filter((id) => mode === "off" || !id.startsWith("contunium@"));
  const plugins = Object.fromEntries([...off, ...(mode === "off" ? ["contunium@contunium"] : [])].map((id) => [id, false]));
  const args = [
    "-p",
    scenario.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "auto",
    "--model",
    model,
    "--settings",
    JSON.stringify({ enabledPlugins: plugins }),
    ...(mode === "on" ? ["--plugin-dir", pluginDir] : []),
  ];
  const streamPath = join(dir, "stream.jsonl");
  const started = Date.now();
  const exit = await new Promise<string | undefined>((done) => {
    const child = spawn("claude", args, { cwd: project, env: { ...process.env, CONTUNIUM_HOME: join(dir, "home") }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(createWriteStream(streamPath));
    child.stderr.pipe(createWriteStream(join(dir, "stderr.txt")));
    const timer = setTimeout(() => child.kill("SIGTERM"), RUN_TIMEOUT_MS);
    child.on("error", (error) => done(error.message));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      done(code === 0 ? undefined : `claude exited with ${signal ?? code}`);
    });
  });
  const run = measure(scenario, mode, n, readFileSync(streamPath, "utf8"));
  if (exit) run.error = exit;
  if (!run.seconds) run.seconds = (Date.now() - started) / 1000;
  writeFileSync(join(dir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  return run;
}

/** How a call names the scenario's outputs: its commands, tools and files. */
export function asksFor(scenario: Scenario): string[] {
  const scripts = Object.keys(scenario.scripts ?? {}).flatMap((name) => (name === "test" ? ["npm test", "npm run test"] : [`npm run ${name}`]));
  const files = Object.keys(scenario.copies ?? {}).map((path) => path.split("/").pop()!);
  return [...scripts, ...(scenario.tools ?? []), ...files];
}

/** The numbers of one run, from its stream-json output. */
export function measure(scenario: Scenario, mode: "on" | "off", n: number, stream: string): Run {
  const run: Run = {
    scenario: scenario.name,
    mode,
    n,
    ok: false,
    facts: { found: 0, of: scenario.facts.length, missing: [] },
    toolCalls: 0,
    wentBack: 0,
    toolResultBytes: 0,
    peakContext: 0,
    inputTokens: 0,
    outputTokens: 0,
    turns: 0,
    seconds: 0,
    answer: "",
  };
  const asks = asksFor(scenario);
  const calls = new Map<string, string>();
  const viewed = new Set<string>();
  for (const line of stream.split("\n")) {
    let event: Record<string, any>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "system" && event.subtype === "init") run.model = event.model;
    if (event.type === "assistant" && event.message) {
      const usage = event.message.usage ?? {};
      const context = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
      run.peakContext = Math.max(run.peakContext, context);
      for (const part of event.message.content ?? []) {
        if (part.type !== "tool_use") continue;
        run.toolCalls++;
        const input = JSON.stringify(part.input ?? {});
        calls.set(part.id, input);
        if (/contunium__(read|search)$/.test(part.name) || [...viewed].some((ask) => input.includes(ask))) run.wentBack++;
      }
    }
    if (event.type === "user" && Array.isArray(event.message?.content)) {
      for (const part of event.message.content) {
        if (part.type !== "tool_result") continue;
        const body = Array.isArray(part.content) ? part.content.map((block: { text?: string }) => block.text ?? "").join("") : String(part.content ?? "");
        run.toolResultBytes += Buffer.byteLength(body);
        const start = body.slice(0, 200);
        if (start.includes("[contunium]") || start.startsWith("<persisted-output>")) {
          const input = calls.get(part.tool_use_id) ?? "";
          for (const ask of asks) if (input.includes(ask)) viewed.add(ask);
          const saved = /saved to: (\S+)/.exec(start)?.[1];
          if (saved) viewed.add(saved);
        }
      }
    }
    if (event.type === "result") {
      const usage = event.usage ?? {};
      run.inputTokens = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
      run.outputTokens = usage.output_tokens ?? 0;
      run.turns = event.num_turns ?? 0;
      run.seconds = (event.duration_ms ?? 0) / 1000;
      run.answer = typeof event.result === "string" ? event.result : "";
      // A usage limit or an API error: the answer text says which.
      if (event.is_error || event.terminal_reason === "api_error") run.error = `the session ended with an error: ${(run.answer || event.subtype || "unknown").slice(0, 160)}`;
    }
  }
  run.facts.missing = scenario.facts.filter((fact) => !fact.pattern.test(run.answer)).map((fact) => fact.name);
  run.facts.found = run.facts.of - run.facts.missing.length;
  run.ok = !run.error && run.facts.missing.length === 0;
  return run;
}

// ---------------------------------------------------------------- report

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
const k = (tokens: number) => `${(tokens / 1000).toFixed(1)}k`;

export function report(all: Run[], options: { model: string; runs: number; config?: string }): string {
  const lines = [
    "# Contunium benchmark",
    "",
    `${new Date().toISOString().slice(0, 10)}; model ${all.find((run) => run.model)?.model ?? options.model}; ${options.runs} run(s) per scenario and mode; \`claude -p\`, auto mode.${options.config ? ` Contunium settings: \`${options.config}\`.` : ""}`,
    "",
    "Medians per scenario. *Answer*: runs whose final answer held every fact the task needs (and the facts found over all runs). *Went back*: runs that, after a shortened view of an output (Contunium's, or Claude Code's own for output over 30,000 characters), asked for that output again: the stored text, the same command or the same file. *Tool results*: what the agent read from its tools. *Peak context*: the largest request. *Input*: tokens of all requests together, most of them read from the cache.",
    "",
  ];
  for (const scenario of SCENARIOS.filter((s) => all.some((run) => run.scenario === s.name))) {
    lines.push(`## ${scenario.name}`, "", scenario.about, "", "| | Answer | Went back | Tool results | Peak context | Input | Output | Turns | Time |", "|---|---|---|---|---|---|---|---|---|");
    for (const mode of ["off", "on"] as const) {
      // A run that did not finish (a usage limit, an API error) is no measurement.
      const group = all.filter((run) => run.scenario === scenario.name && run.mode === mode && !run.error);
      if (!group.length) continue;
      const facts = group.reduce((sum, run) => sum + run.facts.found, 0);
      lines.push(
        `| Contunium ${mode} | ${group.filter((run) => run.ok).length}/${group.length} (${facts}/${group.length * scenario.facts.length} facts) | ${group.filter((run) => run.wentBack).length}/${group.length} | ${kb(median(group.map((run) => run.toolResultBytes)))} | ${k(median(group.map((run) => run.peakContext)))} | ${k(median(group.map((run) => run.inputTokens)))} | ${k(median(group.map((run) => run.outputTokens)))} | ${median(group.map((run) => run.turns))} | ${median(group.map((run) => run.seconds)).toFixed(0)} s |`,
      );
    }
    for (const run of all.filter((run) => run.scenario === scenario.name)) {
      if (run.error) lines.push(`- ${run.mode} #${run.n} did not finish and is not counted: ${run.error}`);
      else if (run.facts.missing.length) lines.push(`- ${run.mode} #${run.n} missed: ${run.facts.missing.join(", ")}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- main

export interface Job {
  scenario: Scenario;
  mode: "on" | "off";
  n: number;
}

/** Round by round, every scenario and mode in each: a usage limit midway leaves the same number of runs of each. */
export function plan(scenarios: Scenario[], modes: ("on" | "off")[], runs: number): Job[] {
  return Array.from({ length: runs }, (_, i) => scenarios.flatMap((scenario) => modes.map((mode) => ({ scenario, mode, n: i + 1 })))).flat();
}

/** A run an earlier call finished, to keep; one that ended with an error is run again. */
function finished(base: string, job: Job): Run | undefined {
  const path = join(base, `${job.scenario.name}-${job.mode}-${job.n}`, "run.json");
  if (!existsSync(path)) return undefined;
  const run = JSON.parse(readFileSync(path, "utf8")) as Run;
  return run.error ? undefined : run;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const usage = (): never => {
    console.error("usage: node scripts/bench.ts [--runs n] [--model name] [--scenarios a,b] [--modes on,off] [--parallel n] [--dir folder]");
    process.exit(2);
  };
  const parse = () => {
    try {
      return parseArgs({
        // `pnpm bench -- --runs 1` passes the `--` on.
        args: process.argv.slice(2).filter((arg, i) => !(i === 0 && arg === "--")),
        options: {
          runs: { type: "string", default: "3" },
          model: { type: "string", default: "haiku" },
          scenarios: { type: "string" },
          modes: { type: "string", default: "on,off" },
          parallel: { type: "string", default: "2" },
          dir: { type: "string" },
          config: { type: "string" },
        },
      });
    } catch {
      return usage();
    }
  };
  const { values } = parse();
  const runs = Number(values.runs);
  const parallel = Number(values.parallel);
  const modes = values.modes.split(",") as ("on" | "off")[];
  const chosen = values.scenarios ? SCENARIOS.filter((scenario) => values.scenarios!.split(",").includes(scenario.name)) : SCENARIOS;
  if (!Number.isInteger(runs) || runs < 1 || !Number.isInteger(parallel) || parallel < 1 || !chosen.length || modes.some((mode) => mode !== "on" && mode !== "off")) usage();
  if (modes.includes("on") && !existsSync(join(pluginDir, "dist", "hook.mjs"))) {
    console.error("app/plugin/dist is missing: run `pnpm build` first.");
    process.exit(2);
  }
  const base = values.dir ? resolve(values.dir) : mkdtempSync(join(tmpdir(), "contunium-bench-"));
  mkdirSync(base, { recursive: true });
  if (values.config !== undefined) {
    // Checked as Contunium will read it, before any session starts.
    const check = join(base, "config-check");
    mkdirSync(check, { recursive: true });
    writeFileSync(join(check, "config.json"), values.config);
    try {
      loadConfig(check);
    } catch (error) {
      console.error(`--config: ${(error as Error).message}`);
      process.exit(2);
    }
  }
  // A folder goes on only with the model and settings it started with.
  const settings = JSON.stringify({ model: values.model, config: values.config ?? null });
  const settingsPath = join(base, "bench.json");
  if (existsSync(settingsPath) && readFileSync(settingsPath, "utf8").trim() !== settings) {
    console.error(`${base} holds runs with other settings (${readFileSync(settingsPath, "utf8").trim()}); give another --dir.`);
    process.exit(2);
  }
  writeFileSync(settingsPath, `${settings}\n`);
  const sources = mkdtempSync(join(tmpdir(), "contunium-bench-sources-"));
  writeSources(sources);
  const tools = new Map<string, string | null>();
  for (const scenario of chosen) {
    const dependencies = dependenciesOf(scenario, sources);
    if (Object.keys(dependencies).length) console.log(`tools for ${scenario.name}: ${Object.entries(dependencies).map(([name, version]) => `${name}@${version}`).join(", ")}`);
    tools.set(scenario.name, Object.keys(dependencies).length ? install(dependencies) : null);
  }
  const options = { base, model: values.model, config: values.config, sources, tools, installed: installedPlugins() };
  const results: Run[] = [];
  const jobs = plan(chosen, modes, runs).flatMap((job) => {
    const run = finished(base, job);
    if (run) results.push(run);
    return run ? [] : [() => runOnce(job.scenario, job.mode, job.n, options)];
  });
  console.log(`${jobs.length} runs in ${base}${results.length ? ` (${results.length} finished earlier)` : ""}`);
  let next = 0;
  let limited = false;
  await Promise.all(
    Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
      while (next < jobs.length && !limited) {
        const run = await jobs[next++]!();
        results.push(run);
        // Past a usage limit every later session fails at once; stop starting them.
        if (run.error && /limit/i.test(run.error)) limited = true;
        console.log(`${run.scenario} ${run.mode} #${run.n}: ${run.ok ? "ok" : "missed"} ${run.facts.found}/${run.facts.of}, went back ${run.wentBack}, tool results ${kb(run.toolResultBytes)}, input ${k(run.inputTokens)}${run.error ? `, ${run.error}` : ""}`);
      }
    }),
  );
  if (limited) console.log(`Stopped at a usage limit: ${jobs.length - next} of ${jobs.length} runs not started.`);
  results.sort((a, b) => a.scenario.localeCompare(b.scenario) || a.mode.localeCompare(b.mode) || a.n - b.n);
  writeFileSync(join(base, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  const text = report(results, { model: values.model, runs, config: values.config });
  writeFileSync(join(base, "report.md"), text);
  console.log(`\nReport: ${join(base, "report.md")}`);
}
