// What the agent does right after Claude Code compacts its context, in the
// transcripts on this machine: does Claude Code's summary name the files it
// was editing, and how much does the agent read again of what it had already
// seen? Prints totals only, never any text. Run from app/:
// node scripts/compactions.ts [projects folder] (default ~/.claude/projects).
// Folders of `claude -p` trials in a temporary folder are left out.
import { createReadStream, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const root = process.argv[2] ?? join(homedir(), ".claude", "projects");
/** Tool calls looked at after a compaction, and before it as the baseline. */
const WINDOW = 10;

interface Call {
  /** File names (no folders) the call read, edited or named. */
  files: string[];
  read: boolean;
  edit: boolean;
  command?: string;
}
interface Compaction {
  trigger: string;
  /** Index in the session's calls where the compaction happened. */
  at: number;
  summary: string;
}

function transcripts(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return transcripts(path);
    return name.endsWith(".jsonl") ? [path] : [];
  });
}

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" ? (value as Record<string, unknown>) : null);
const filesOf = (text: string): string[] =>
  [...text.matchAll(/[\w.@/-]*[\w@-]\.(?:ts|tsx|js|mjs|cjs|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|dart|vue|svelte|md|json|jsonl|yaml|yml|toml|log|txt|csv|html|css|scss|sh|sql|xml|gradle|plist)\b/g)].map(
    (match) => basename(match[0]),
  );
const READ_PROGRAMS = /^(?:cd\s+\S+\s*&&\s*)?(?:cat|sed|head|tail|nl|grep|rg|awk|less|wc)\b/;

function callOf(name: string, input: Record<string, unknown>): Call {
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : "";
  if (name === "Read") return { files: [basename(path)], read: true, edit: false };
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(name)) return { files: [basename(path)], read: false, edit: true };
  if (name === "Grep" || name === "Glob") {
    const where = typeof input.path === "string" ? filesOf(input.path) : [];
    return { files: where, read: where.length > 0, edit: false };
  }
  if (name === "Bash" && typeof input.command === "string") {
    const command = input.command;
    return { files: filesOf(command), read: READ_PROGRAMS.test(command.trim()), edit: false, command: command.trim() };
  }
  return { files: [], read: false, edit: false };
}

const totals = { sessions: 0, compactions: 0, auto: 0, edited: 0, named: 0, afterReads: 0, afterAgain: 0, beforeReads: 0, beforeAgain: 0, afterCalls: 0, beforeCalls: 0, sameCommand: 0 };

for (const path of readdirSync(root)
  .filter((name) => !name.includes("private-tmp") && statSync(join(root, name)).isDirectory())
  .flatMap((folder) => transcripts(join(root, folder)))) {
  const calls: Call[] = [];
  const compactions: Compaction[] = [];
  let waiting: Compaction | null = null;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line.includes('"tool_use"') && !line.includes("compact_boundary") && !line.includes('"isCompactSummary"')) continue;
    let entry: Record<string, unknown> | null;
    try {
      entry = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry) continue;
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      waiting = { trigger: String(record(entry.compactMetadata)?.trigger ?? "?"), at: calls.length, summary: "" };
      compactions.push(waiting);
      continue;
    }
    const content = record(entry.message)?.content;
    if (entry.isCompactSummary === true && waiting) {
      waiting.summary = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => String(record(part)?.text ?? "")).join("") : "";
      waiting = null;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      const part = record(item);
      if (part?.type === "tool_use") calls.push(callOf(String(part.name), record(part.input) ?? {}));
    }
  }
  if (compactions.length === 0) continue;
  totals.sessions++;

  compactions.forEach((compaction, i) => {
    const from = i === 0 ? 0 : compactions[i - 1]!.at;
    const until = compactions[i + 1]?.at ?? calls.length;
    const before = calls.slice(from, compaction.at);
    const after = calls.slice(compaction.at, Math.min(until, compaction.at + WINDOW));
    if (before.length < 2 * WINDOW || after.length === 0) return; // too little to compare
    totals.compactions++;
    if (compaction.trigger === "auto") totals.auto++;

    const edited = new Set(before.filter((call) => call.edit).flatMap((call) => call.files));
    totals.edited += edited.size;
    totals.named += [...edited].filter((file) => compaction.summary.includes(file)).length;

    const seen = new Set(before.flatMap((call) => call.files));
    totals.afterCalls += after.length;
    totals.afterReads += after.filter((call) => call.read).length;
    totals.afterAgain += after.filter((call) => call.read && call.files.some((file) => seen.has(file))).length;

    const earlier = new Set(before.slice(0, -WINDOW).flatMap((call) => call.files));
    const last = before.slice(-WINDOW);
    totals.beforeCalls += last.length;
    totals.beforeReads += last.filter((call) => call.read).length;
    totals.beforeAgain += last.filter((call) => call.read && call.files.some((file) => earlier.has(file))).length;

    const commands = new Set(before.flatMap((call) => (call.command && !call.read ? [call.command] : [])));
    if (after.some((call) => call.command !== undefined && commands.has(call.command))) totals.sameCommand++;
  });
}

const pct = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)}%` : "-");
console.log(`${totals.compactions} compactions (${totals.auto} automatic) in ${totals.sessions} sessions, each with at least ${2 * WINDOW} tool calls before it.`);
console.log(`Files edited before a compaction that Claude Code's summary names: ${totals.named} of ${totals.edited} (${pct(totals.named, totals.edited)}).`);
console.log(`First ${WINDOW} tool calls after a compaction: ${totals.afterCalls}; reads ${totals.afterReads} (${pct(totals.afterReads, totals.afterCalls)}), reads of a file seen before it ${totals.afterAgain} (${pct(totals.afterAgain, totals.afterCalls)}).`);
console.log(`Last ${WINDOW} tool calls before it (baseline): ${totals.beforeCalls}; reads ${totals.beforeReads} (${pct(totals.beforeReads, totals.beforeCalls)}), reads of a file seen earlier ${totals.beforeAgain} (${pct(totals.beforeAgain, totals.beforeCalls)}).`);
console.log(`A command run before the compaction run again (not a read) in the first ${WINDOW} calls after it: ${totals.sameCommand} of ${totals.compactions}.`);
