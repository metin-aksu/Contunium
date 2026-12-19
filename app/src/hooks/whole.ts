import { basename, extname } from "node:path";
import { strippedCommand, subcommands } from "../permissions/rules.ts";

// What the hooks leave as Claude Code shows it, because a summary would only
// send the agent back for the same text.

/**
 * Patches the agent reads line by line to review or apply: an excerpt would
 * only make it read the source back in pages.
 */
const PATCH = /^\s*(?:cd\s+\S+\s*&&\s*)?git\s+(?:--no-pager\s+)?(?:diff|show|format-patch|log\s+(?:.*\s)?-p\b)/;

/** Logs and data: read to find something, rarely edited line by line. */
const BULK_EXTENSIONS = new Set([
  ".log", ".out", ".err", ".trace",
  ".csv", ".tsv", ".jsonl", ".ndjson", ".json", ".xml", ".har",
  ".txt", ".map", ".lock", ".sum",
]);
const BULK_NAMES = new Set(["pnpm-lock.yaml"]);
const MINIFIED = /\.min\.(?:js|css)$/i;

export function isPatch(command: string): boolean {
  return PATCH.test(command);
}

export function isBulkFile(path: string): boolean {
  const name = basename(path);
  return BULK_EXTENSIONS.has(extname(name).toLowerCase()) || BULK_NAMES.has(name) || MINIFIED.test(name);
}

/** Print what they are given or nothing worth summarizing. */
const QUIET = new Set(["cd", "echo", "printf", "true", ":", "export", "set", "unset"]);
/** A part that only sets variables: `S=/tmp/x; cat $S/a.ts`. */
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
/** Print a file, or a part of it. */
const READERS = new Set(["cat", "nl", "sed", "head", "tail"]);
/** Trim or filter what comes through a pipe. */
const FILTERS = new Set(["cut", "grep", "sort", "uniq", "column", "fold", "tr", "wc"]);
const INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl", "bun"]);

interface Part {
  raw: string;
  program: string;
  args: string[];
}

/**
 * Bash output the agent shaped itself: a read of code or docs (cat, sed,
 * head, tail, nl), or of any file with a range, as the Read hook leaves the
 * same reads; or what code the agent wrote into the command printed
 * (`python3 -c`, `node -e`, a heredoc, awk, a jq filter), trimmed or
 * filtered or not. Generous where it cannot tell: a wrong yes only leaves
 * one output as it would be without Contunium.
 */
export function shapedByAgent(command: string): boolean {
  const parts: Part[] = [];
  for (const raw of subcommands(command)) {
    const [program, ...args] = wordsOf(strippedCommand(raw));
    if (program && !ASSIGNMENT.test(program)) parts.push({ raw, program: basename(program), args });
  }
  return parts.length > 0 && (readsFiles(parts) || endsInOwnCode(parts));
}

/** Every part reads a file, filters or prints a separator; code and docs whole, logs and data only in part. */
function readsFiles(parts: Part[]): boolean {
  const files: string[] = [];
  let range = false;
  for (const part of parts) {
    if (QUIET.has(part.program)) continue;
    if (writesFile(part.raw)) return false;
    if (FILTERS.has(part.program)) {
      // `grep <pattern> <log>` picks lines of a log, as `sed -n` does: Opus, given a view of its own `grep -v`
      // over a log, read the lines again. A search of code stays a long list.
      const searched = part.program === "grep" ? searchedFiles(part.args) : null;
      if (searched?.every(isBulkFile)) {
        files.push(...searched);
        range = true;
      }
      continue;
    }
    if (!READERS.has(part.program)) return false;
    const read = readOf(part);
    if (read === null) return false;
    files.push(...read.files);
    range ||= read.range;
  }
  return files.length > 0 && (range || !files.some(isBulkFile));
}

/** The files a reader prints and whether it picks only some of their lines; null for `sed -i`. */
function readOf({ program, args }: Part): { files: string[]; range: boolean } | null {
  const files: string[] = [];
  if (program === "head" || program === "tail") {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-n" || args[i] === "-c") i++;
      else if (!args[i]!.startsWith("-") && !args[i]!.startsWith("+")) files.push(args[i]!);
    }
    return { files, range: true };
  }
  if (program === "sed") {
    let script = false;
    let quiet = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (/^-[A-Za-z]*i|^--in-place/.test(arg)) return null;
      if (arg === "-e" || arg === "-f") [script, i] = [true, i + 1];
      else if (arg.startsWith("--expression")) script = true;
      else if (arg === "--quiet" || arg === "--silent" || /^-[A-Za-z]*n/.test(arg)) quiet = true;
      else if (arg.startsWith("-")) continue;
      else if (!script) script = true;
      else files.push(arg);
    }
    // With -n, sed prints only the lines its script picks.
    return { files, range: quiet };
  }
  return { files: args.filter((arg) => !arg.startsWith("-")), range: false };
}

/** grep's options that take a value as the next word. */
const GREP_VALUES = new Set(["-A", "-B", "-C", "-m", "-d", "-D", "--max-count", "--context", "--after-context", "--before-context", "--include", "--exclude", "--exclude-dir", "--label", "--color", "--colour"]);

/** The files and folders grep searches: its operands after the pattern; none when it reads the pipe. */
function searchedFiles(args: string[]): string[] {
  let pattern = false;
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-e" || arg === "-f" || arg === "--regexp" || arg === "--file") [pattern, i] = [true, i + 1];
    else if (arg.startsWith("--regexp=") || arg.startsWith("--file=")) pattern = true;
    else if (GREP_VALUES.has(arg)) i++;
    else if (arg.startsWith("-")) continue;
    else if (!pattern) pattern = true;
    else files.push(arg);
  }
  return files;
}

/** The last part that makes output, past filters and separators, runs code written into the command. */
function endsInOwnCode(parts: Part[]): boolean {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (QUIET.has(part.program) || FILTERS.has(part.program)) continue;
    if (READERS.has(part.program) && readOf(part)?.files.length === 0) continue; // reading the pipe
    return isOwnCode(part);
  }
  return false;
}

function isOwnCode({ raw, program, args }: Part): boolean {
  if (INTERPRETERS.has(program)) {
    // python3 -c, node -e/-p, perl -ne, ruby -e, a script on stdin or in a heredoc; not a script file or -m.
    return /<</.test(raw) || args.some((arg) => arg === "-" || arg === "-p" || arg === "--eval" || arg === "--print" || /^-[A-Za-z]*[ce]$/.test(arg));
  }
  if (program === "deno") return args[0] === "eval";
  if (program === "awk" || program === "gawk" || program === "mawk") return true;
  if (program === "jq") {
    // The filter is the first operand; `jq .` only pretty-prints a file.
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (["--arg", "--argjson", "--slurpfile", "--rawfile"].includes(arg)) i += 2;
      else if (arg === "--indent") i++;
      else if (!arg.startsWith("-")) return arg !== ".";
    }
  }
  return false;
}

/** A redirect to a file, not to /dev/null or another stream. */
function writesFile(raw: string): boolean {
  const unquoted = raw.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
  return /(?<![<>])>>?\s*(?!&|\/dev\/null\b)[^\s>]/.test(unquoted);
}

/** Words with quotes taken off; lenient, since a wrong split only changes a guess. */
function wordsOf(text: string): string[] {
  return (text.match(/(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"])+/g) ?? []).map((word) => word.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g, "$1$2"));
}
