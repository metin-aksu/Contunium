import { byteLength } from "../store/chunker.ts";
import { truncateBytes } from "./format.ts";

/**
 * Lines that usually carry what an agent needs from a long output: errors,
 * failed tests, warnings, stack trace heads. Case-insensitive on purpose:
 * "FAIL", "Error:" and "error[E0308]" all count.
 */
const PROBLEM_LINE =
  /\b(?:error|errors|fail|failed|failing|failure|fatal|panic|panicked|exception|traceback|warning|denied|cannot|unable|segmentation fault|assertion)\b|✗|✘|×|ERR!/i;

/** Longest single line shown; minified files and JSON dumps have huge lines. */
const MAX_LINE_BYTES = 400;
const GAP = "…";

/**
 * A view of a long text that fits in `budget` bytes: the start, the lines
 * that look like problems (with one line of context each) and the end.
 * Text that already fits comes back unchanged.
 */
export function excerpt(text: string, budget: number): string {
  const trimmed = text.replace(/\n+$/, "");
  if (byteLength(trimmed) <= budget) return trimmed;
  const lines = trimmed.split("\n");

  const problems: number[] = [];
  const skip = sharedPrefix(lines);
  for (let i = 0; i < lines.length; i++) if (PROBLEM_LINE.test(lines[i]!.slice(skip))) problems.push(i);

  // Section headings cost a few bytes each; keep them out of the line budgets.
  const usable = Math.max(budget - 120, 200);
  const headBudget = Math.floor(usable * (problems.length ? 0.15 : 0.35));
  const tailBudget = Math.floor(usable * (problems.length ? 0.35 : 0.65));

  const headEnd = takeLines(lines, 0, 1, headBudget); // exclusive
  const tailStart = Math.max(headEnd, takeLines(lines, lines.length - 1, -1, tailBudget) + 1);
  const middle = problems.filter((i) => i >= headEnd && i < tailStart);

  const sections = [`Start:\n${render(lines, 0, headEnd)}`];
  if (middle.length) {
    const left = usable - headBudget - tailBudget;
    const { text: found, shown } = problemLines(lines, middle, headEnd, tailStart, left);
    const count = middle.length === shown ? `${shown}` : `${shown} of ${middle.length}`;
    sections.push(`Lines that look like problems (${count}):\n${found}`);
  }
  const skipped = tailStart - headEnd;
  sections.push(`End${skipped > 0 ? ` (${skipped} lines before it not shown)` : ""}:\n${render(lines, tailStart, lines.length)}`);
  return sections.join("\n\n");
}

/**
 * Walks from `start` in `step` direction while whole lines fit in `budget`.
 * Returns the first index not taken (forward) or the last index not taken (backward).
 */
/**
 * The length of a prefix of whole words every line has: npm's "npm error " on
 * a failed script's output, pnpm's ".../node_modules/sharp install: ", turbo's
 * "orders:test: ". It says nothing about the line, and "npm error" would make
 * every line look like a problem. A line that is only the prefix is left out.
 */
function sharedPrefix(lines: string[]): number {
  let prefix: string | null = null;
  let count = 0;
  for (const line of lines) {
    if (!line.trim() || (prefix !== null && prefix.startsWith(line.trimEnd()))) continue;
    count++;
    if (prefix === null) {
      prefix = line;
      continue;
    }
    let i = 0;
    while (i < prefix.length && i < line.length && prefix[i] === line[i]) i++;
    prefix = prefix.slice(0, i);
    if (!prefix) return 0;
  }
  if (prefix === null || count < 5) return 0;
  const cut = prefix.lastIndexOf(" ") + 1;
  return cut >= 4 ? cut : 0;
}

function takeLines(lines: string[], start: number, step: 1 | -1, budget: number): number {
  let used = 0;
  let i = start;
  while (i >= 0 && i < lines.length) {
    const size = byteLength(clip(lines[i]!)) + 1;
    if (used + size > budget && used > 0) break;
    used += size;
    i += step;
  }
  return i;
}

/** Each match with one line before and after; neighbouring windows merge, gaps show as "…". */
function problemLines(lines: string[], matches: number[], from: number, to: number, budget: number): { text: string; shown: number } {
  const out: string[] = [];
  let used = 0;
  let shown = 0;
  let last = -1;
  for (const index of matches) {
    const start = Math.max(from, index - 1, last + 1);
    const end = Math.min(to - 1, index + 1);
    if (start > end) {
      // Already inside the previous window.
      shown++;
      continue;
    }
    const block: string[] = [];
    if (last !== -1 && start > last + 1) block.push(GAP);
    for (let i = start; i <= end; i++) block.push(clip(lines[i]!));
    const size = byteLength(block.join("\n")) + 1;
    if (used + size > budget && shown > 0) break;
    out.push(...block);
    used += size;
    shown++;
    last = end;
  }
  return { text: out.join("\n"), shown };
}

function render(lines: string[], from: number, to: number): string {
  return lines.slice(from, to).map(clip).join("\n");
}

function clip(line: string): string {
  return truncateBytes(line, MAX_LINE_BYTES);
}
