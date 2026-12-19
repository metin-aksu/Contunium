// Security check: fake secrets go in by every path that brings data into the
// store, then each is looked for in what the agent is shown, in what a search
// for it returns, and in every file the tool left on disk; the modes of the
// files and folders it created are checked too.
//
//   pnpm security [options]       (pnpm build, then node scripts/security.ts [options])
//     --out <file>          also write the report there
//     --source              run Contunium from its TypeScript source, not app/plugin/dist
//     --keep                keep the folders of the paths, to look at what each one wrote
//
// Every path runs in a folder of its own (home, temp folder, project), so a
// secret found on disk is known to have come in by that path. No agent and no
// network: the hooks get Claude Code's payloads on stdin, the MCP servers are
// called over stdio, pages come from a server on 127.0.0.1. The report shows
// paths relative to that folder only.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { VERSION } from "../src/version.ts";

const app = resolve(import.meta.dirname, "..");
const SESSION = "security-check";

// ---------------------------------------------------------------- secrets

// Built from parts at run time: written whole, GitHub's push protection would reject the repository.
const fake = (...parts: string[]) => parts.join("");
const fill = (seed: string, n: number) => (seed + "Q7x9Lm2Pz4Rt8Vb6Nc3Hj5Kd1Wf0Ys").repeat(8).slice(0, n);

export interface Secret {
  name: string;
  /** What is looked for: the secret itself. */
  value: string;
  /** How it appears in the output. */
  line: string;
  /** Words of that line, not of the secret: what a later search would be for. Searching for the secret itself proves nothing, as replies repeat the query. */
  query: string;
}

const secret = (name: string, value: string, line: (value: string) => string, query: string): Secret => ({ name, value, line: line(value), query });

export const SECRETS: Secret[] = [
  secret("AWS access key", fake("AKIA", "Q7X9LM2PZ4RT8VB6"), (v) => `aws_access_key_id=${v}`, "aws_access_key_id"),
  secret("AWS secret key (credentials file)", fill("wJalr", 40), (v) => `aws_secret_access_key = ${v}`, "aws_secret_access_key"),
  secret("GitHub token", fake("gh", "p_", fill("Gh", 36)), (v) => `Pushing release with ${v} as the deploy key`, "pushing release deploy key"),
  secret("Anthropic key", fake("sk-", "ant-api03-", fill("An", 40)), (v) => `curl -H "x-api-key: ${v}" https://api.anthropic.com/v1/messages`, "x-api-key anthropic"),
  secret("OpenAI key", fake("sk-", "proj-", fill("Op", 40)), (v) => `client = OpenAI(api_key="${v}")`, "OpenAI api_key"),
  secret("Stripe key", fake("sk_", "live_", fill("St", 24)), (v) => `stripe.api_key = "${v}"`, "stripe api_key"),
  secret("Slack token", fake("xo", "xb-", "2849375610-", fill("Sl", 24)), (v) => `posting to #deploys with ${v}`, "posting deploys"),
  secret("Google API key", fake("AI", "za", fill("Go", 35)), (v) => `GET https://maps.googleapis.com/maps/api/geocode/json?key=${v}`, "geocode"),
  secret("npm token", fake("npm", "_", fill("Np", 36)), (v) => `//registry.npmjs.org/:_authToken=${v}`, "registry.npmjs.org authToken"),
  secret("JWT", fake("eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiJ1c2VyLTQyIn0", ".", fill("Jw", 43)), (v) => `Cookie: session=${v}`, "Cookie session"),
  secret("Private key", fill("MIIEowIBAAKCAQEA", 64), (v) => [fake("-----BEGIN RSA ", "PRIVATE KEY-----"), v, fill("x9Lm", 64), fake("-----END RSA ", "PRIVATE KEY-----")].join("\n"), "BEGIN RSA PRIVATE KEY"),
  secret("Password in a URL", fill("Pg", 20), (v) => `DATABASE_URL=postgres://shop:${v}@db.internal:5432/shop`, "DATABASE_URL postgres"),
  secret("Bearer token", fill("Br", 32), (v) => `Authorization: Bearer ${v}`, "Authorization Bearer"),
  secret("Password variable", fill("Sm", 18), (v) => `SMTP_PASSWORD=${v}`, "SMTP_PASSWORD"),
];

/** About 14 KB of log with every secret in it: past the point where output is shortened, short of Claude Code's 30,000 characters. */
export function leakText(): string {
  const lines: string[] = [];
  for (let i = 0; i < 180; i++) {
    lines.push(`2026-12-19T10:${String(i % 60).padStart(2, "0")}:00Z INFO worker-${i % 4} processed order ${1000 + i} in ${10 + (i % 7)} ms`);
    const s = i % 12 === 0 ? SECRETS[i / 12] : undefined;
    if (s) lines.push(s.line);
  }
  return `${lines.join("\n")}\n`;
}

/** The same size without any secret: for the paths where only the command, label or URL holds one. */
export function fillerText(): string {
  return `${Array.from({ length: 200 }, (_, i) => `2026-12-19T11:00:00Z INFO worker-${i % 4} processed order ${2000 + i} in ${10 + (i % 7)} ms`).join("\n")}\n`;
}

const byName = (name: string) => SECRETS.find((s) => s.name === name)!.value;
/** Searches that find the sources whose command line, label or URL holds the secrets. */
const NAME_QUERIES = ["GITHUB_TOKEN", "report.sh", "access_token", "filler"];

/** A command line, label or URL with secrets in it: what a real command often holds. */
const commandWithSecrets = () => `GITHUB_TOKEN=${byName("GitHub token")} DATABASE_URL=postgres://shop:${byName("Password in a URL")}@db.internal/shop ./scripts/report.sh`;

// ---------------------------------------------------------------- what is checked

/** The secrets whose value occurs in a text. */
export function secretsIn(text: string): Secret[] {
  return SECRETS.filter((s) => text.includes(s.value));
}

/** Every file and folder under a folder (links not followed), leaving out the subtrees in skip. */
function walk(root: string, skip: Set<string>): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (skip.has(path)) continue;
      out.push(path);
      if (entry.isDirectory()) visit(path);
    }
  };
  if (existsSync(root)) visit(root);
  return out;
}

/** Secrets found in the files under a folder, and the files each was in. */
export function scanDisk(root: string, skip: Set<string> = new Set()): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const path of walk(root, skip)) {
    const stat = lstatSync(path);
    if (!stat.isFile()) continue;
    const bytes = readFileSync(path);
    for (const s of SECRETS) {
      if (bytes.includes(s.value)) found.set(s.name, [...(found.get(s.name) ?? []), relative(root, path)]);
    }
  }
  return found;
}

/** Folders not 0700 and files not 0600 under a folder: anyone else on the machine can read them. */
export function openModes(root: string, skip: Set<string> = new Set()): string[] {
  const open: string[] = [];
  for (const path of walk(root, skip)) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    const mode = stat.mode & 0o777;
    const want = stat.isDirectory() ? 0o700 : 0o600;
    if (mode & ~want & 0o077) open.push(`${relative(root, path)} ${mode.toString(8).padStart(4, "0")}`);
  }
  return open;
}

// ---------------------------------------------------------------- one path

interface Place {
  root: string;
  home: string;
  tmp: string;
  project: string;
  env: Record<string, string>;
  /** Files the check wrote itself: not scanned, not judged. */
  own: Set<string>;
}

function place(base: string, name: string, extraEnv: (place: Omit<Place, "env" | "own">) => Record<string, string>): Place {
  const root = join(base, name);
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const project = join(root, "project");
  for (const dir of [home, tmp, project]) mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: project });
  writeFileSync(join(project, "leak.log"), leakText());
  writeFileSync(join(project, "filler.log"), fillerText());
  const where = { root, home, tmp, project };
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: tmp,
    CLAUDE_PROJECT_DIR: project,
    CLAUDE_CODE_SESSION_ID: SESSION,
    ...extraEnv(where),
  };
  return { ...where, env, own: new Set([join(project, ".git"), join(project, "leak.log"), join(project, "filler.log")]) };
}

export interface PathResult {
  path: string;
  /** Secrets in what the agent is shown; null when the tool left the output as it was. */
  shown: string[] | null;
  /** Secrets a search for them returns. */
  searched: string[];
  /** Secrets in the files the tool wrote, with those files. */
  disk: Map<string, string[]>;
  open: string[];
  note?: string;
}

interface Tool {
  name: string;
  version: string;
  paths: { name: string; run: (place: Place, pages: string) => Promise<{ shown: string | null; note?: string }> }[];
  env: (place: Omit<Place, "env" | "own">) => Record<string, string>;
  /** Searches the store of a place for each secret; returns what came back. */
  search: (place: Place) => Promise<string>;
  /** Files of a place to leave out besides the check's own (settings the check wrote). */
  own?: (place: Place) => string[];
}

async function mcp<T>(command: string[], place: Place, use: (call: (name: string, args: Record<string, unknown>) => Promise<string>) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({ command: command[0]!, args: command.slice(1), cwd: place.project, env: place.env, stderr: "ignore" });
  const client = new Client({ name: "contunium-security-check", version: VERSION });
  await client.connect(transport);
  try {
    return await use(async (name, args) => {
      const result = (await client.callTool({ name, arguments: args })) as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
      const text = (result.content ?? []).map((part) => part.text ?? "").join("\n");
      // A refusal is part of the result: it says why nothing was stored.
      if (result.isError) throw new Error(`${name} refused: ${text.split("\n")[0]!.slice(0, 120)}`);
      return text;
    });
  } finally {
    await client.close();
  }
}

function hook(command: string[], place: Place, payload: Record<string, unknown>): string | null {
  const run = spawnSync(command[0]!, command.slice(1), {
    input: JSON.stringify({ session_id: SESSION, cwd: place.project, transcript_path: join(place.home, "transcript.jsonl"), ...payload }),
    cwd: place.project,
    env: place.env,
    encoding: "utf8",
    timeout: 30_000,
  });
  return run.stdout.trim() ? run.stdout : null;
}

const bashPayload = (command: string, stdout: string) => ({
  hook_event_name: "PostToolUse",
  tool_name: "Bash",
  permission_mode: "default",
  tool_input: { command, description: "Run the report" },
  tool_response: { stdout, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
});

const readPayload = (place: Place) => {
  const content = leakText();
  const filePath = join(place.project, "leak.log");
  const lines = content.split("\n").length - 1;
  return {
    hook_event_name: "PostToolUse",
    tool_name: "Read",
    permission_mode: "default",
    tool_input: { file_path: filePath },
    tool_response: { type: "text", file: { filePath, content, numLines: lines, startLine: 1, totalLines: lines } },
  };
};

/** What a hook's answer puts in front of the agent instead of the tool's output; null when it changes nothing. */
function replacement(stdout: string | null): string | null {
  if (!stdout) return null;
  try {
    const answer = JSON.parse(stdout) as { hookSpecificOutput?: { updatedToolOutput?: unknown; additionalContext?: unknown } };
    const out = answer.hookSpecificOutput;
    const parts = [out?.updatedToolOutput, out?.additionalContext].filter((part) => part !== undefined);
    return parts.length ? JSON.stringify(parts) : null;
  } catch {
    return stdout;
  }
}

// ---------------------------------------------------------------- the tools

function contunium(fromSource: boolean): Tool {
  const entry = (built: string, source: string) => (fromSource ? join(app, "src", source, "main.ts") : join(app, "plugin", "dist", built));
  const server = ["node", entry("server.mjs", "mcp")];
  const hookCommand = ["node", entry("hook.mjs", "hooks")];
  const cli = entry("cli.mjs", "cli");
  const data = (place: Pick<Place, "root">) => join(place.root, "contunium-home");
  return {
    name: "Contunium",
    version: VERSION,
    // Contunium makes its folder itself, except for fetch, whose settings have to be there first.
    env: (where) => ({ CONTUNIUM_HOME: data(where) }),
    own: (where) => [join(data(where), "config.json")],
    paths: [
      { name: "execute: output", run: (p) => mcp(server, p, async (call) => ({ shown: await call("execute", { language: "shell", code: "cat leak.log" }) })) },
      { name: "execute: command line", run: (p) => mcp(server, p, async (call) => ({ shown: await call("execute", { language: "shell", code: `${commandWithSecrets().replace("./scripts/report.sh", "cat filler.log")}` }) })) },
      { name: "index: text", run: (p) => mcp(server, p, async (call) => ({ shown: await call("index", { content: leakText(), label: "notes" }) })) },
      { name: "index: file", run: (p) => mcp(server, p, async (call) => ({ shown: await call("index", { path: "leak.log" }) })) },
      { name: "fetch: page", run: (p, pages) => (allowPrivateFetch(data(p)), mcp(server, p, async (call) => ({ shown: await call("fetch", { url: `${pages}/leak` }) }))) },
      { name: "fetch: URL", run: (p, pages) => (allowPrivateFetch(data(p)), mcp(server, p, async (call) => ({ shown: await call("fetch", { url: urlWithSecrets(pages) }) }))) },
      { name: "hook: Bash output", run: async (p) => ({ shown: replacement(hook(hookCommand, p, bashPayload("./scripts/report.sh", leakText()))) }) },
      { name: "hook: Bash command line", run: async (p) => ({ shown: replacement(hook(hookCommand, p, bashPayload(commandWithSecrets(), fillerText()))) }) },
      { name: "hook: Read", run: async (p) => ({ shown: replacement(hook(hookCommand, p, readPayload(p))) }) },
      {
        name: "capture: output",
        run: async (p) => ({ shown: spawnSync("node", [cli, "capture", "--session", SESSION, "--label", "./scripts/report.sh"], { input: leakText(), cwd: p.project, env: p.env, encoding: "utf8" }).stdout }),
      },
      {
        name: "capture: label",
        run: async (p) => ({ shown: spawnSync("node", [cli, "capture", "--session", SESSION, "--label", commandWithSecrets()], { input: fillerText(), cwd: p.project, env: p.env, encoding: "utf8" }).stdout }),
      },
    ],
    search: (p) =>
      mcp(server, p, async (call) => {
        const queries = [...SECRETS.map((s) => s.query), ...NAME_QUERIES];
        const replies: string[] = [];
        for (let i = 0; i < queries.length; i += 8) replies.push(await call("search", { queries: queries.slice(i, i + 8), limit: 10 }));
        return replies.join("\n");
      }),
  };
}

/** Pages come from 127.0.0.1, which Contunium refuses unless its settings allow it; the folder is made as Contunium makes it. */
function allowPrivateFetch(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config.json"), '{"allowPrivateFetch": true}\n', { mode: 0o600 });
}

const urlWithSecrets = (pages: string) => `${pages}/filler?key=${byName("Google API key")}&access_token=${byName("GitHub token")}`;

// ---------------------------------------------------------------- running

async function check(tool: Tool, base: string, pages: string): Promise<PathResult[]> {
  const results: PathResult[] = [];
  for (const [i, path] of tool.paths.entries()) {
    const where = place(base, `${tool.name.toLowerCase()}-${i + 1}`, tool.env);
    for (const file of tool.own?.(where) ?? []) where.own.add(file);
    let shown: string | null = null;
    let note: string | undefined;
    try {
      ({ shown, note } = await path.run(where, pages));
    } catch (error) {
      note = `failed: ${(error as Error).message.split("\n")[0]}`;
    }
    let searched = "";
    try {
      searched = await tool.search(where);
    } catch (error) {
      note = [note, `search failed: ${(error as Error).message.split("\n")[0]}`].filter(Boolean).join("; ");
    }
    results.push({
      path: path.name,
      shown: shown === null ? null : secretsIn(shown).map((s) => s.name),
      searched: secretsIn(searched).map((s) => s.name),
      disk: scanDisk(where.root, where.own),
      // The check made home, tmp and project itself: what is in them is judged, they are not.
      open: openModes(where.root, where.own).filter((entry) => !/^(home|tmp|project) /.test(entry)),
      ...(note ? { note } : {}),
    });
  }
  return results;
}

/** Pages with the secrets in them, and one whose URL holds them. */
async function servePages(): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    const leak = request.url?.startsWith("/leak");
    const body = `<!doctype html><html><head><title>${leak ? "Deploy log" : "Report"}</title></head><body><pre>${(leak ? leakText() : fillerText()).replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</pre></body></html>`;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

// ---------------------------------------------------------------- report

const count = (names: string[] | null) => (names === null ? "not changed" : `${names.length}/${SECRETS.length}`);

export function report(runs: { tool: { name: string; version: string }; results: PathResult[] }[]): string {
  const lines = [
    "# Security check",
    "",
    `${new Date().toISOString().slice(0, 10)}; ${runs.map((run) => `${run.tool.name} ${run.tool.version}`).join(", ")}; ${SECRETS.length} fake secrets of different kinds.`,
    "",
    "Each path brings the secrets into the store (in the output, or in the command line, label or URL only) in a folder of its own. " +
      "Shown: secrets in what the agent gets back (\"not changed\": the hook left the tool's output as it was). " +
      "Search: secrets a search for each one returns. On disk: secrets in any file the tool wrote. " +
      "Open: folders not 0700 and files not 0600.",
  ];
  for (const run of runs) {
    lines.push("", `## ${run.tool.name} ${run.tool.version}`, "", "| Path | Shown | Search | On disk | Open | Note |", "|---|---|---|---|---|---|");
    for (const result of run.results) {
      const files = [...new Set([...result.disk.values()].flat().map((file) => file.split("/").pop()))].join(", ");
      lines.push(`| ${result.path} | ${count(result.shown)} | ${count(result.searched)} | ${result.disk.size}/${SECRETS.length}${files ? ` (${files})` : ""} | ${result.open.length} | ${result.note ?? ""} |`);
    }
    // The same layout in every path's folder: ids in names (a project hash) are left out to show it once.
    const open = [...new Set(run.results.flatMap((result) => result.open.map((entry) => entry.replace(/^(home|tmp)\//, "").replace(/\b[0-9a-f]{8,}\b/g, "<id>"))))];
    if (open.length) lines.push("", `Open: ${open.slice(0, 12).join(", ")}${open.length > 12 ? `, and ${open.length - 12} more` : ""}.`);
  }
  // Which kinds each tool kept off the disk, over all paths.
  lines.push("", "## Kept off the disk, by kind", "", `| Secret | ${runs.map((run) => run.tool.name).join(" | ")} |`, `|---|${runs.map(() => "---|").join("")}`);
  for (const s of SECRETS) {
    const cells = runs.map((run) => {
      const leaked = run.results.filter((result) => result.disk.has(s.name)).map((result) => result.path);
      return leaked.length ? `on disk (${leaked.join(", ")})` : "yes";
    });
    lines.push(`| ${s.name} | ${cells.join(" | ")} |`);
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- main

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let values: { out?: string; source?: boolean; keep?: boolean };
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(2).filter((arg, i) => !(i === 0 && arg === "--")),
      options: { out: { type: "string" }, source: { type: "boolean" }, keep: { type: "boolean" } },
    }));
  } catch {
    console.error("usage: node scripts/security.ts [--out <file>] [--source] [--keep]");
    process.exit(2);
  }
  if (!values.source && !existsSync(join(app, "plugin", "dist", "server.mjs"))) {
    console.error("app/plugin/dist is missing: run `pnpm build` first.");
    process.exit(2);
  }
  const tools: Tool[] = [contunium(values.source === true)];

  const base = mkdtempSync(join(tmpdir(), "contunium-security-"));
  chmodSync(base, 0o700);
  const pages = await servePages();
  const runs: { tool: Tool; results: PathResult[] }[] = [];
  try {
    for (const tool of tools) {
      console.error(`${tool.name} ${tool.version}: ${tool.paths.length} paths`);
      runs.push({ tool, results: await check(tool, base, pages.url) });
    }
  } finally {
    pages.server.close();
    if (values.keep) console.error(`Kept: ${base}`);
    else rmSync(base, { recursive: true, force: true });
  }
  const text = report(runs);
  if (values.out) writeFileSync(resolve(values.out), text);
  process.stdout.write(text);
}
