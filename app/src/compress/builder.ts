import { byteLength } from "../store/chunker.ts";
import { layout, type Piece, type Segment } from "./assemble.ts";

/**
 * The order pieces go in: what failed, then why and where, then the rest.
 * An error several tests failed with goes in with their names, before the
 * names of the failures after it: it says more (60 failed tests, 40 of them
 * with one error, 4 KB: without this, the 20 single errors took the room; at
 * 1 KB, the names did). Every error's message goes in before any error's
 * places: at 2.3 KB the places of the first failures left the last ones
 * with a name and no error. `Shared` is for a compressor's own use.
 */
export const Rank = { Always: 0, Names: 1, Shared: 2, Essentials: 3, Places: 3.5, Details: 4, Frames: 5, Rest: 6 } as const;
export type Rank = (typeof Rank)[keyof typeof Rank];

export type Marker = NonNullable<Segment["marker"]>;

type AddOptions = { recognized?: boolean } & Omit<Segment, "piece" | "lines">;

/**
 * What a compressor fills in as it reads an output: the segments in their
 * order and the pieces they belong to. Lines no one recognized are kept
 * together and go in last; passing tests and files are counted in one line
 * where the first of them was.
 */
export class Builder {
  segments: Segment[] = [];
  pieces: Piece[] = [];
  /** Something in the output was the tool's own; without it the compressor gives up. */
  recognized = false;

  private unknown: string[] = [];
  /** The lines in `unknown` came after a blank line. */
  private unknownSpaced = false;
  private passed = { files: 0, tests: 0, skipped: 0, todo: 0 };
  /** Each failure's name piece and error piece. */
  private reasons: Array<{ names: number; error: number }> = [];
  private passedAt: Segment | null = null;
  /** The tool's own lines no view shows, by what they are. */
  private dropped: string[] = [];
  /** Console output and lines no one recognized; the package manager's lines around a script are not counted. */
  protected foreign = 0;
  /**
   * A test runner's view ends by saying the output holds nothing but what it accounts for, when so:
   * asked whether anything else went wrong, Opus searched the stored output for stderr and warnings
   * after a complete view (2 runs of 3), two more requests that doubled a short session's input.
   */
  protected tellsNothingElse = false;

  /** `rank` is one of `Rank`, or between two of them to order pieces within a rank. */
  piece(rank: Rank | number, extra: Omit<Piece, "rank"> = {}): number {
    this.pieces.push({ rank, ...extra });
    return this.pieces.length - 1;
  }

  /** Adds lines to a piece; they join the last segment when it is the same piece and neither has a marker. */
  add(piece: number, lines: string[], options: AddOptions = {}): Segment {
    const { recognized, ...rest } = options;
    if (recognized) this.recognized = true;
    this.flushUnknown();
    if (rest.marker === undefined && !rest.spaced && !rest.excerptable) {
      const last = this.last();
      if (last && last.piece === piece && !last.marker && !last.excerptable) {
        last.lines.push(...lines);
        return last;
      }
    }
    const segment: Segment = { piece, lines, ...rest };
    this.segments.push(segment);
    return segment;
  }

  last(): Segment | undefined {
    return this.segments[this.segments.length - 1];
  }

  /** A line that is not the tool's own; blank lines before the first one are dropped. `spaced`: it comes after a blank line. */
  other(line: string, spaced = false): void {
    if (!line.trim() && !this.unknown.length) return;
    if (line.trim() && !SCRIPT_RUNNER.test(line)) this.foreign++;
    if (!this.unknown.length) this.unknownSpaced = spaced;
    this.unknown.push(line);
  }

  flushUnknown(): void {
    const lines = this.unknown;
    while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
    this.unknown = [];
    if (!lines.length) return;
    this.segments.push({ piece: this.piece(Rank.Rest), lines, excerptable: true, marker: otherLines(lines.length), spaced: this.unknownSpaced });
  }

  /** A passing file or test, or a skipped or todo one: left out, counted. */
  pass(kind: "files" | "tests" | "skipped" | "todo"): void {
    this.recognized = true;
    this.passed[kind]++;
    // Its own piece, so that nothing else is merged into the line it becomes.
    this.passedAt ??= this.add(this.piece(Rank.Always), []);
  }

  /** The tool's own lines that no view shows, such as a tip after the summary: the view's last line names them. */
  drop(label: string): void {
    if (!this.dropped.includes(label)) this.dropped.push(label);
  }

  /** Console output a compressor read itself. */
  protected foreignLines(count: number): void {
    this.foreign += count;
  }

  /** A failure whose name is in `names` and whose error is in `error`. */
  explained(names: number, error: number): void {
    this.reasons.push({ names, error });
  }

  /**
   * The view. Failures named in it whose error did not fit are counted in a
   * last line: without it, a name with nothing under it reads as a failure
   * with no message (2.3 KB, eight failures: the last two had none).
   */
  view(budget: number): string {
    const unexplained = (shown: boolean[]) => this.reasons.filter((reason) => shown[reason.names] && !shown[reason.error]).length;
    const join = (text: string, shown: boolean[], note: string | null) => {
      const count = unexplained(shown);
      return [text, ...(note ? [note] : []), ...(count ? [unexplainedLine(count)] : [])].join("\n");
    };
    const full = layout(this.segments, this.pieces, budget);
    const note = this.closingNote(full.shown);
    const whole = join(full.text, full.shown, note);
    if (byteLength(whole) <= budget) return whole;
    // The closing line may take the room of code frames and other output, not of an error, its places
    // or its diff: less room leaves more out, which can lengthen the line, so a few tries with less each.
    let room = budget - (byteLength(whole) - byteLength(full.text));
    for (let tries = 0; note && tries < 4; tries++) {
      const less = layout(this.segments, this.pieces, room);
      if (this.pieces.some((piece, i) => piece.rank <= Rank.Details && full.shown[i] && !less.shown[i])) break;
      const view = join(less.text, less.shown, this.closingNote(less.shown));
      if (byteLength(view) <= budget) return view;
      room = Math.min(room - 1, budget - (byteLength(view) - byteLength(less.text)));
    }
    // No closing line: room for the count of failures named without their error, if any.
    if (!unexplained(full.shown)) return full.text;
    const shorter = layout(this.segments, this.pieces, budget - byteLength(unexplainedLine(this.reasons.length)) - 1);
    return join(shorter.text, shorter.shown, null);
  }

  /**
   * What the view leaves out with no line of its own, named: labelled pieces that did not fit and the
   * lines no view shows. Then, for a test runner whose output held nothing else, that it did not.
   */
  private closingNote(shown: boolean[]): string | null {
    const filled = new Set(this.segments.filter((segment) => segment.lines.length).map((segment) => segment.piece));
    const labels = [...new Set([...this.pieces.flatMap((piece, i) => (piece.label && !shown[i] && filled.has(i) ? [piece.label] : [])), ...this.dropped])];
    const nothingElse = this.tellsNothingElse && this.foreign === 0;
    if (!labels.length && !nothingElse) return null;
    const left = labels.length ? `… left out: ${listOf(labels)}.` : "";
    if (!nothingElse) return left;
    return `${left ? `${left} ` : "… "}Nothing else is in the output: no console output, warnings or other lines.`;
  }

  /** Call once the whole output is read. */
  finish(): void {
    this.flushUnknown();
    if (this.passedAt) this.passedAt.lines = [passedNote(this.passed)];
  }
}

/** A script's lines from the package manager: `> shop@1.0.0 test`, `> vitest run`, pnpm's ELIFECYCLE. */
const SCRIPT_RUNNER = /^> \S|^\s*(?:\[?ELIFECYCLE\]?)\s|^npm (?:ERR!|error) /;

function listOf(items: string[]): string {
  return items.join("; ");
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** The folders of some places, as deep as they can be with three at most (more under one folder: the three largest). */
function folders(files: string[]): { files: number; groups: Array<[string, number]>; more: [number, number] | null } {
  const names = files.map((file) => file.split("/").slice(0, -1));
  const deepest = Math.max(...names.map((folder) => folder.length));
  let groups = new Map<string, number>();
  for (let depth = deepest; depth >= 1; depth--) {
    const wider = new Map<string, number>();
    for (const folder of names) {
      const key = folder.length ? `${folder.slice(0, depth).join("/")}/` : "./";
      wider.set(key, (wider.get(key) ?? 0) + 1);
    }
    // Going from more than three folders to one says less than the three largest of them.
    if (wider.size === 1 && groups.size > 3) break;
    groups = wider;
    if (groups.size <= 3) break;
  }
  const sorted = [...groups].sort((a, b) => b[1] - a[1]);
  const rest = sorted.slice(3);
  return { files: new Set(files).size, groups: sorted.slice(0, 3), more: rest.length ? [rest.length, rest.reduce((total, [, count]) => total + count, 0)] : null };
}

/**
 * Where a problem is, from the file of each place it has: "in src/a.ts",
 * "all in src/orders/ (60 files)", "in src/orders/ (20) and src/reports/ (4)",
 * "in src/a/ (20), src/b/ (15), src/c/ (10) and 4 more folders (15)". Counts
 * are places. Without it, agents asked how widespread a problem is read the
 * whole output again.
 */
export function spread(files: string[]): string {
  const { files: count, groups, more } = folders(files);
  if (count === 1) return `in ${files[0]}`;
  if (groups.length === 1 && !more) return `all in ${groups[0]![0]} (${plural(count, "file")})`;
  const named = groups.map(([folder, places]) => `${folder} (${places})`);
  if (more) named.push(`${plural(more[0], "more folder")} (${more[1]})`);
  return `in ${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
}

/**
 * The same, short, for a list of counts: "src/a.ts", "src/a.ts, src/b.ts", "src/orders/",
 * "src/orders/ 20, src/reports/ 4, 2 more folders 3". Two files are named; more, their folders.
 */
export function where(files: string[]): string {
  const { files: count, groups, more } = folders(files);
  if (count <= 2) return [...new Set(files)].join(", ");
  if (groups.length === 1 && !more) return groups[0]![0];
  return [...groups.map(([folder, places]) => `${folder} ${places}`), ...(more ? [`${plural(more[0], "more folder")} ${more[1]}`] : [])].join(", ");
}

/** Left out, a block of failed tests is counted. */
export function failuresMarker(count: number): Marker {
  return { key: "failures", count, text: (n) => `… ${plural(n, "more failure")} not shown` };
}

/** Tests that failed with the same error as the ones named before them. */
export function sameMarker(count: number): Marker {
  return { key: "same", count, text: (n) => `… ${plural(n, "more test")} failed the same way` };
}

export function diffMarker(count: number): Marker {
  return { key: "diff", count, text: (n) => `… ${plural(n, "more diff line")}` };
}

/** Console output and lines no one recognized, left out: neighbours merge into one line. */
export function otherLines(count: number): Marker {
  return { key: "other", count, text: (n) => `… ${plural(n, "more line")} of other output not shown` };
}

function unexplainedLine(count: number): string {
  return count === 1 ? "… 1 failure named above is shown without its error" : `… ${count} failures named above are shown without their error`;
}

function passedNote(passed: { files: number; tests: number; skipped: number; todo: number }): string {
  const parts: string[] = [];
  if (passed.files) parts.push(plural(passed.files, "passed file"));
  if (passed.tests) parts.push(plural(passed.tests, "passed test"));
  if (passed.skipped) parts.push(`${passed.skipped} skipped`);
  if (passed.todo) parts.push(`${passed.todo} todo`);
  return `… not listed: ${parts.join(", ")}`;
}
