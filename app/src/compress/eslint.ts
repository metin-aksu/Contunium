import { byteLength } from "../store/chunker.ts";
import { layout } from "./assemble.ts";
import { Builder, type Marker, plural, Rank, where } from "./builder.ts";

// ESLint's default formatter, stylish (ESLint 10; the same with or without
// AI_AGENT and CLAUDECODE):
//
//   /home/dev/shop/src/handlers/handler1.js                         a file, then its problems in a
//     4:50  error    'next' is defined but never used  no-unused-vars   table: place, severity, message,
//     5:7   warning  'path' is never reassigned. …     prefer-const     rule (no rule for a parsing error)
//
//   ✖ 341 problems (104 errors, 237 warnings)
//     11 errors and 209 warnings potentially fixable with the `--fix` option.
//
// A codebase that never ran its linter breaks a few rules everywhere. Every
// rule broken is shown at its first place, errors before warnings; then the
// other errors, then the other warnings, in ESLint's order, each with the name
// of its file. Problems left out are counted. With some left out, the last
// lines count the problems by rule (what an agent would work out with grep)
// and, if every rule is shown, say that nothing else is in what was left out.

const PROBLEM = /^\s+\d+:\d+\s+(error|warning)\s+(.*?)(?:\s{2,}(\S+))?$/;
const SUMMARY = /^✖ \d+ problems? \(\d+ errors?, \d+ warnings?\)$/;
const FIXABLE = /^\s+\d+ errors? and \d+ warnings? potentially fixable with the `--fix` option\.$/;
const TOO_MANY = /^ESLint found too many warnings \(maximum: -?\d+\)\.$/;

/** The first place of each rule broken with errors, then with warnings; then the other errors, then the other warnings. */
const ErrorRule = Rank.Names;
const WarningRule = Rank.Essentials;
const OtherError = Rank.Details;
const OtherWarning = Rank.Frames;

const ALL_SHOWN = "… every rule broken is shown above; the problems left out break one of them";
/** The lines that count problems by rule take at most this share of the budget. */
const TALLY_SHARE = 4;

type Severity = "error" | "warning";

/** What a problem with no rule (a parsing error, a file ignored) is counted under. */
const NO_RULE = "(no rule)";

interface File {
  /** As ESLint prints it: an absolute path. */
  name: string;
  piece: number;
  errors: Marker;
  warnings: Marker;
  /** The pieces of its problems: left out, they are counted at the end of the file, not between the lines shown. */
  problems: { errors: number[]; warnings: number[] };
}

interface Rule {
  severity: Severity;
  /** The rule's name; NO_RULE for a parsing error and the like. */
  name: string;
  count: number;
  /** The piece of its first place. */
  first: number;
  /** The file of each of its problems. */
  files: string[];
}

/** A shortened view of ESLint's stylish output that fits in `budget` bytes, or null when the text has no ESLint problems. */
export function compressEslint(text: string, budget: number): string | null {
  const parse = new Parse();
  parse.run(text.replace(/\n+$/, "").split("\n"));
  if (!parse.recognized) return null;
  const { segments, pieces } = parse;
  const view = layout(segments, pieces, budget);
  if (parse.problems.every((piece) => view.shown[piece])) return view.text;

  const tally = parse.tally(Math.floor(budget / TALLY_SHARE));
  if (!tally.length) return view.text;
  const notes = (lines: string[]) => byteLength(lines.join("\n")) + 1;
  const all = layout(segments, pieces, budget - notes([...tally, ALL_SHOWN]));
  if (parse.everyRuleShown(all.shown)) return [all.text, ...tally, ALL_SHOWN].join("\n");
  return [layout(segments, pieces, budget - notes(tally)).text, ...tally].join("\n");
}

class Parse extends Builder {
  private always = this.piece(Rank.Always);
  /** The pieces of the problems, in order. */
  problems: number[] = [];
  private rules = new Map<string, Rule>();
  private file: File | null = null;
  /** A line that is a file's name if a problem comes right under it. */
  private pending: { line: string; spaced: boolean } | null = null;

  run(lines: string[]): void {
    let blankBefore = true;
    for (const line of lines) {
      const problem = PROBLEM.exec(line);
      if (problem && (this.pending || this.file)) {
        if (this.pending) this.startFile();
        this.problem(line, problem[1] as Severity, problem[3] ?? NO_RULE, problem[3] === undefined ? problem[2]! : problem[3]);
      } else {
        this.endFile();
        this.endPending();
        if (SUMMARY.test(line) || FIXABLE.test(line) || TOO_MANY.test(line)) this.add(this.always, [line], { recognized: true, spaced: blankBefore });
        else if (line.trim() && !/^\s/.test(line)) this.pending = { line, spaced: blankBefore };
        else this.other(line);
      }
      blankBefore = !line.trim();
    }
    this.endFile();
    this.endPending();
    this.finish();
  }

  /** Every rule broken has its first place shown. */
  everyRuleShown(shown: boolean[]): boolean {
    return [...this.rules.values()].every((rule) => shown[rule.first]);
  }

  /**
   * "… errors by rule: no-unused-vars 58 [src/handlers/ 57, src/legacy/ 1], eqeqeq 16 [src/handlers/]", the same for
   * warnings; in at most `room` bytes, or none. Without the folders, agents asked where the problems are read the whole
   * output. Short of room, the rules with the fewest problems give way first: their folders, then the rules.
   */
  tally(room: number): string[] {
    const short = shortNames([...this.rules.values()].flatMap((rule) => rule.files));
    const lists = (["error", "warning"] as const)
      .map((severity) => {
        // Parsing errors each have their own first place; here they are one count.
        const byName = new Map<string, { count: number; files: string[] }>();
        for (const rule of this.rules.values()) {
          if (rule.severity !== severity) continue;
          const entry = byName.get(rule.name) ?? { count: 0, files: [] };
          entry.count += rule.count;
          entry.files.push(...rule.files.map((file) => short.get(file)!));
          byName.set(rule.name, entry);
        }
        const items = [...byName]
          .sort((a, b) => b[1].count - a[1].count)
          .map(([name, { count, files }]) => ({ text: `${name} ${count}`, where: ` [${where(files)}]` as string | null }));
        return { severity, items, dropped: 0 };
      })
      .filter((list) => list.items.length);
    const render = () =>
      lists.map(
        ({ severity, items, dropped }) =>
          `… ${severity}s by rule: ${items.map((item) => item.text + (item.where ?? "")).join(", ")}${dropped ? `, and ${plural(dropped, "more rule")}` : ""}`,
      );
    for (let lines = render(); ; lines = render()) {
      if (byteLength(lines.join("\n")) <= room) return lines;
      const placed = lists.flatMap((list) => list.items.filter((item) => item.where !== null).map((item) => ({ item, list })));
      if (placed.length) {
        // The fewest problems, then the warnings: the last of the longest list that still has folders.
        const longest = lists.reduce((a, b) => (b.items.filter((i) => i.where).length > a.items.filter((i) => i.where).length ? b : a));
        longest.items.filter((item) => item.where !== null).at(-1)!.where = null;
        continue;
      }
      const longest = lists.reduce((a, b) => (b.items.length > a.items.length ? b : a));
      if (longest.items.length <= 1) return [];
      longest.items.pop();
      longest.dropped++;
    }
  }

  private endPending(): void {
    if (this.pending) this.other(this.pending.line);
    this.pending = null;
  }

  private startFile(): void {
    const { line, spaced } = this.pending!;
    this.pending = null;
    const piece = this.piece(Rank.Rest, { pulled: true });
    // Left out, the name counts its file's problems: theirs count only when it is shown.
    const errors = errorsMarker(0);
    const warnings = warningsMarker(0);
    this.add(piece, [line], { recognized: true, spaced, marker: errors });
    this.add(piece, [], { marker: warnings });
    this.file = { name: line.trim(), piece, errors, warnings, problems: { errors: [], warnings: [] } };
  }

  private endFile(): void {
    if (!this.file) return;
    const { errors, warnings } = this.file.problems;
    for (const piece of errors) this.add(piece, [], { marker: errorsMarker(1) });
    for (const piece of warnings) this.add(piece, [], { marker: warningsMarker(1) });
    this.file = null;
  }

  private problem(line: string, severity: Severity, name: string, key: string): void {
    const file = this.file!;
    (severity === "error" ? file.errors : file.warnings).count++;
    const ruleKey = `${severity} ${key}`;
    let rule = this.rules.get(ruleKey);
    let rank: Rank = severity === "error" ? OtherError : OtherWarning;
    if (!rule) rank = severity === "error" ? ErrorRule : WarningRule;
    const piece = this.piece(rank, { needs: file.piece, inOrder: !!rule });
    if (!rule) {
      rule = { severity, name, count: 0, first: piece, files: [] };
      this.rules.set(ruleKey, rule);
    }
    rule.count++;
    rule.files.push(file.name);
    this.problems.push(piece);
    file.problems[severity === "error" ? "errors" : "warnings"].push(piece);
    this.add(piece, [line]);
  }
}

/**
 * ESLint's absolute paths, from the folder all of them are in: "/home/dev/shop/src/handlers/a.js" and
 * "/home/dev/shop/src/legacy/b.js" become "src/handlers/a.js" and "src/legacy/b.js".
 */
function shortNames(files: string[]): Map<string, string> {
  const folders = [...new Set(files)].map((file) => file.split("/").slice(0, -1));
  let common = folders[0]?.length ?? 0;
  for (const folder of folders) {
    let same = 0;
    while (same < common && folder[same] === folders[0]![same]) same++;
    common = same;
  }
  // The last folder they all share stays: "src/", not nothing.
  const drop = Math.max(0, common - 1);
  return new Map(files.map((file) => [file, file.split("/").slice(drop).join("/")]));
}

function errorsMarker(count: number): Marker {
  return { key: "errors", count, text: (n) => `… ${plural(n, "more error")} not shown` };
}

function warningsMarker(count: number): Marker {
  return { key: "warnings", count, text: (n) => `… ${plural(n, "more warning")} not shown` };
}
