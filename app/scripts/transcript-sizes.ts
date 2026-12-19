// How big the tool results in Claude Code's transcripts on this machine are,
// what Contunium could take off the small ones, and whether the agent went
// back to a file after a long output. Prints totals only, never any output. Run from app/: node scripts/transcript-sizes.ts [projects folder]
// (default ~/.claude/projects). Folders of `claude -p` trials in a temporary
// folder (names with "private-tmp") are left out.
import { createReadStream, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { classifyOutput } from "../src/compress/classify.ts";
import { compress } from "../src/compress/index.ts";
import { DEFAULT_CONFIG } from "../src/shared/config.ts";
import { isBulkFile } from "../src/hooks/whole.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const root = process.argv[2] ?? join(homedir(), ".claude", "projects");
const inline = DEFAULT_CONFIG.inlineOutputBytes;

interface Result {
  tool: string;
  bytes: number;
  /** Bash results at most `inline` bytes: their kind, size once cleaned, and size once compressed with room for all of it. */
  kind?: string;
  cleaned?: number;
  compressed?: number;
  program?: string;
  /** Bash results over `inline` bytes and Contunium's summaries: what made them, whether Contunium summarized them, and whether one of the next 3 tool calls touched a file the command named. */
  shape?: string;
  summarized?: boolean;
  back?: boolean;
}

function transcripts(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return transcripts(path);
    return name.endsWith(".jsonl") ? [path] : [];
  });
}

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" ? (value as Record<string, unknown>) : null);
const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => String(record(part)?.text ?? "")).join("") : "";
/** The program a command runs, past leading `cd … &&` and variable assignments. */
const programOf = (command: string): string =>
  command
    .trim()
    .replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)+/, "")
    .replace(/^(?:\w+=\S*\s+)+/, "")
    .split(/\s+/)[0]!
    .replace(/^.*\//, "");

/**
 * What made a long Bash output: a tool Contunium knows (test runner, compiler, linter, install, log); code the agent
 * wrote in the command itself (`python3 -c`, `node -e`, a heredoc, jq, awk); a file read (cat, sed, head, tail); a
 * search (grep, rg, find); or anything else.
 */
function shapeOf(command: string, program: string, kind: string): string {
  if (kind !== "unknown") return `known (${kind})`;
  if (/\b(?:python3?|node|ruby|perl|bash|sh)\s+(?:-[A-Za-z]*[ce]\b|--eval\b|-\s*<<|<<)/.test(command) || ["jq", "awk"].includes(program)) return "agent's own code";
  if (["cat", "sed", "head", "tail", "nl"].includes(program)) return filesOf(command).some(isBulkFile) ? "file read (logs, data)" : "file read (code, docs)";
  if (["grep", "rg", "find", "ag"].includes(program)) return "search";
  return "other";
}

/** File names a command or path mentions, without their folders. */
const filesOf = (text: string): string[] =>
  [...text.matchAll(/[\w.@/-]*[\w@-]\.(?:ts|tsx|js|mjs|cjs|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|md|json|jsonl|yaml|yml|toml|log|txt|csv|html|css|scss|sh|sql|xml|out)\b/g)].map(
    (match) => match[0].replace(/^.*\//, ""),
  );

const folders = readdirSync(root).filter((name) => !name.includes("private-tmp") && statSync(join(root, name)).isDirectory());
const results: Result[] = [];
let first = "9999";
let last = "0000";
let crashes = 0;

for (const path of folders.flatMap((folder) => transcripts(join(root, folder)))) {
  const uses = new Map<string, number>();
  const calls: { name: string; command?: string; files: string[] }[] = [];
  const long: { result: Result; at: number }[] = [];
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line.includes('"tool_use')) continue;
    let entry: Record<string, unknown> | null;
    try {
      entry = record(JSON.parse(line));
    } catch {
      continue;
    }
    const content = record(entry?.message)?.content;
    if (!Array.isArray(content)) continue;
    const time = entry?.timestamp;
    if (typeof time === "string") [first, last] = [time < first ? time : first, time > last ? time : last];
    for (const item of content) {
      const part = record(item);
      if (part?.type === "tool_use") {
        const input = record(part.input);
        const command = typeof input?.command === "string" ? input.command : undefined;
        uses.set(String(part.id), calls.length);
        calls.push({ name: String(part.name), command, files: filesOf(command ?? String(input?.file_path ?? "")) });
      }
      if (part?.type !== "tool_result") continue;
      const at = uses.get(String(part.tool_use_id));
      const use = at === undefined ? undefined : calls[at];
      const body = textOf(part.content);
      const result: Result = { tool: use?.name ?? "?", bytes: Buffer.byteLength(body) };
      const summarized = body.startsWith("[contunium]");
      if (result.tool === "Bash" && (result.bytes > inline || summarized)) {
        result.program = programOf(use?.command ?? "");
        result.summarized = summarized;
        result.shape = shapeOf(use?.command ?? "", result.program, result.summarized ? "unknown" : classifyOutput(normalizeOutput(body), use?.command));
        if (at !== undefined) long.push({ result, at });
      }
      if (result.tool === "Bash" && !summarized && result.bytes > 0 && result.bytes <= inline) {
        const cleaned = normalizeOutput(body);
        result.program = programOf(use?.command ?? "");
        result.cleaned = Buffer.byteLength(cleaned);
        result.kind = classifyOutput(cleaned, use?.command);
        let view: string | null = null;
        try {
          view = compress(cleaned, use?.command, result.cleaned);
        } catch {
          crashes++;
        }
        result.compressed = view === null ? result.cleaned : Math.min(result.cleaned, Buffer.byteLength(view));
      }
      results.push(result);
    }
  }
  for (const { result, at } of long) {
    const files = new Set(calls[at]!.files);
    result.back = calls.slice(at + 1, at + 4).some((call) => call.files.some((file) => files.has(file)));
  }
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const pct = (part: number, whole: number) => `${((100 * part) / whole).toFixed(1)}%`;
const sum = (list: Result[], of: (result: Result) => number = (result) => result.bytes) => list.reduce((total, result) => total + of(result), 0);
const total = sum(results);
function table<K>(list: Result[], key: (result: Result) => K, top: number, line: (key: K, group: Result[]) => string): void {
  const groups = new Map<K, Result[]>();
  for (const result of list) groups.set(key(result), [...(groups.get(key(result)) ?? []), result]);
  for (const [name, group] of [...groups].sort((a, b) => sum(b[1]) - sum(a[1])).slice(0, top)) console.log(line(name, group));
}

console.log(`${first.slice(0, 10)} .. ${last.slice(0, 10)}: ${results.length} tool results, ${mb(total)}`);
console.log("\nBy size (the bytes the agent saw):");
const edges = [0, 1, 2, 4, 6, 10, 30, Infinity];
for (let i = 1; i < edges.length; i++) {
  const inside = results.filter((result) => result.bytes > edges[i - 1]! * 1024 && result.bytes <= edges[i]! * 1024);
  console.log(`  ${`${edges[i - 1]}-${edges[i] === Infinity ? "" : edges[i]} KB`.padEnd(9)} ${String(inside.length).padStart(7)} results ${mb(sum(inside)).padStart(8)} ${pct(sum(inside), total).padStart(6)}`);
}
console.log("\nBy tool:");
table(results, (result) => result.tool, 8, (tool, group) => `  ${tool.slice(0, 40).padEnd(40)} ${String(group.length).padStart(7)} results ${mb(sum(group)).padStart(8)} ${pct(sum(group), total).padStart(6)}`);

const small = results.filter((result) => result.cleaned !== undefined);
const smallBytes = sum(small);
console.log(`\nBash results of at most ${inline / 1024} KB: ${small.length}, ${mb(smallBytes)}. By kind, and what cleaning (ANSI codes, lines redrawn with \\r) and then the compressor take off:`);
table(small, (result) => result.kind!, 10, (kind, group) => {
  const bytes = sum(group);
  return `  ${String(kind).padEnd(10)} ${String(group.length).padStart(7)} results ${mb(bytes).padStart(8)}; cleaning -${pct(bytes - sum(group, (r) => r.cleaned!), bytes)}, compressor -${pct(sum(group, (r) => r.cleaned! - r.compressed!), bytes)}`;
});
console.log("By program:");
table(small, (result) => result.program!, 10, (program, group) => `  ${String(program).slice(0, 20).padEnd(20)} ${String(group.length).padStart(7)} results ${mb(sum(group)).padStart(8)} ${pct(sum(group), smallBytes).padStart(6)}`);
const long = results.filter((result) => result.shape !== undefined && !result.summarized);
console.log(`\nBash results over ${inline / 1024} KB: ${long.length}, ${mb(sum(long))}. What made them:`);
table(long, (result) => result.shape!, 10, (shape, group) => `  ${String(shape).padEnd(22)} ${String(group.length).padStart(6)} results ${mb(sum(group)).padStart(8)} ${pct(sum(group), sum(long)).padStart(6)}`);
console.log("By program:");
table(long, (result) => result.program!, 12, (program, group) => `  ${String(program).slice(0, 20).padEnd(20)} ${String(group.length).padStart(6)} results ${mb(sum(group)).padStart(8)} ${pct(sum(group), sum(long)).padStart(6)}`);
const after = results.filter((result) => result.shape !== undefined);
console.log(`\nAfter a Bash result over ${inline / 1024} KB, or Contunium's summary of one, one of the next 3 tool calls touched a file the command named (Read, or a Bash command naming it):`);
table(after, (result) => result.shape!, 10, (shape, group) => {
  const share = (list: Result[]) => `${list.filter((result) => result.back).length} of ${list.length}`.padStart(13);
  return `  ${String(shape).padEnd(22)} summarized ${share(group.filter((result) => result.summarized))}, whole ${share(group.filter((result) => !result.summarized))}`;
});
console.log(`\nCompressors that failed: ${crashes}`);
