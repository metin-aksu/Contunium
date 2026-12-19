import { byteLength } from "../store/chunker.ts";
import { layout, type Segment } from "./assemble.ts";
import { Builder, type Marker, plural, Rank, spread, where } from "./builder.ts";

// tsc's output (TypeScript 5.9 and 7.0):
//
//   src/a.ts(4,9): error TS2345: Argument of type …              plain (what a pipe gets): a line
//     Types of property 'id' are incompatible.                   per error, its reason under it
//
//   src/a.ts:4:9 - error TS2345: Argument of type …              --pretty (a terminal, or asked):
//     Types of property 'id' are incompatible.                   the same, then a code frame and
//                                                                the places it relates to
//   4   return open(order);
//                   ~~~~~
//
//     src/types.ts:5:39 - 'id' is declared here.                 (5.9 prints the place alone and
//       5 export interface Ticket { id: string }                  the message under the frame)
//                                   ~~
//
//   Found 102 errors in 70 files.                                --pretty only, then the errors
//   Errors  Files                                                per file
//        2  src/orders/order1.ts:2
//
// Every error keeps its line, in tsc's words and order. A change left half
// done makes one error at dozens of places: an error whose message, reason and
// related places were all shown before is a repeat. The first one says how many
// places have it. Its repeats go in all together or not at all, after every
// different error has its own line: a list of some of the places would read as
// output cut short. So would the counts: with every different error shown and
// places left out, a last line says that nothing else is in what was left
// out. Without it, agents read the whole output again. Neither did that line
// keep them from it when the task was to group the errors by cause: a line
// that counts them by code, with their folders, comes before it, as ESLint's
// view counts problems by rule. The order: the errors,
// the reason of an error that repeats, the reasons and related places of the
// others, the repeats, code frames, the rest.

/** "src/a.ts(4,9): error TS2322: …", "src/a.ts:4:9 - error TS2322: …", and "error TS5083: …" with no place. */
const ERROR = /^(?:(\S.*?\(\d+,\d+\):|\S.*?:\d+:\d+ -) )?error TS\d+: /;
const PRETTY = /^\S.*?:\d+:\d+ - error TS\d+: /;
const FOUND = /^(?:\[?\d\d:\d\d:\d\d(?: [AP]M)?\]? - )?Found \d+ errors?\b/;
const TABLE = /^Errors {2}Files$/;
const TABLE_ROW = /^ +\d+ {2}\S/;
/** The reason under an error, the squiggles under code, and related places. */
const INDENTED = /^ {2}/;
/** --pretty: a line of code under an error, or "..." for lines left out of it. */
const CODE = /^(?:\d+ |\s*\.\.\.(?: |$))/;
/** --pretty: a place the error relates to ("  src/types.ts:5:39 - 'id' is declared here."; 5.9: the place alone). */
const RELATED = /^ {2}\S.*:\d+:\d+(?: - |$)/;
/** A line of code under a related place, or its squiggles. */
const RELATED_CODE = /^ {4}(?:\d+ |\s*~+\s*$|\s*\.\.\.(?: |$))/;

interface Error {
  header: string;
  body: string[];
  spaced: boolean;
  pretty: boolean;
}

interface Group {
  names: number;
  marker: Marker;
  reason: number;
  /** Its repeats and their code frames, made at the first repeat. */
  repeats: number | null;
  frames: number | null;
  /** Under the first one: how many places have it. */
  note: Segment;
  /** The file of each place that has it. */
  files: string[];
  /** "TS2339" */
  code: string;
}

const ALL_SHOWN = "… every different error is shown above; the places left out repeat one of them";
/** The line that counts errors by code takes at most this share of the budget. */
const TALLY_SHARE = 4;

/** A shortened view of tsc output that fits in `budget` bytes, or null when the text has no tsc errors. */
export function compressTsc(text: string, budget: number): string | null {
  const parse = new Parse();
  parse.run(text.replace(/\n+$/, "").split("\n"));
  if (!parse.recognized) return null;
  const { segments, pieces } = parse;
  const tally = parse.tally(Math.floor(budget / TALLY_SHARE));
  const closing = (shown: boolean[]) =>
    [...(parse.leftOut(shown) ? tally : []), parse.total(shown), parse.allShown(shown) ? ALL_SHOWN : null].filter((line) => line !== null);
  const size = (lines: string[]) => lines.reduce((total, line) => total + byteLength(line) + 1, 0);
  const view = layout(segments, pieces, budget);
  const lines = closing(view.shown);
  if (!lines.length) return view.text;
  // Room for the lines, made by laying the view out again; with less room they can change, and must still fit.
  const room = layout(segments, pieces, budget - size(lines));
  const fewer = closing(room.shown);
  return size(fewer) <= size(lines) ? [room.text, ...fewer].join("\n") : view.text;
}

class Parse extends Builder {
  private always = this.piece(Rank.Always);
  private error: Error | null = null;
  private table: string[] | null = null;
  /** Errors by message, reason and related places. */
  private groups = new Map<string, Group>();
  /** tsc's own count ("Found 102 errors in 70 files."), printed only with --pretty. */
  private found = false;
  private errors = 0;
  private files = new Set<string>();

  run(lines: string[]): void {
    let blankBefore = true;
    for (const line of lines) {
      if (this.error && (!line.trim() || INDENTED.test(line) || (this.error.pretty && CODE.test(line)))) this.error.body.push(line);
      else if (this.table && TABLE_ROW.test(line)) this.table.push(line);
      else {
        if (this.error) this.endError();
        if (this.table) this.endTable();
        if (ERROR.test(line)) this.error = { header: line, body: [], spaced: blankBefore, pretty: PRETTY.test(line) };
        else if (FOUND.test(line)) {
          this.found = true;
          this.add(this.always, [line], { recognized: true, spaced: blankBefore });
        }
        else if (TABLE.test(line)) this.table = [line];
        else this.other(line);
      }
      blankBefore = !line.trim();
    }
    if (this.error) this.endError();
    if (this.table) this.endTable();
    this.finish();
    [...this.groups.values()].forEach(({ marker, note, files }, group) => {
      if (marker.count === 1) return;
      const where = files.length === marker.count ? `, ${spread(files)}` : "";
      note.lines = [`… ${marker.count} places in all have this error${where}`];
      note.marker = placesMarker(group, where, marker.count - 1);
    });
  }

  /** Some error, or some place that repeats one, is left out. */
  leftOut(shown: boolean[]): boolean {
    return [...this.groups.values()].some((group) => !shown[group.names] || (group.repeats !== null && !shown[group.repeats]));
  }

  /**
   * "… errors by code: TS2339 60 [src/orders/], TS2305 24 [src/orders/], TS7006 3 [src/reports/report6.ts]", in at most
   * `room` bytes, or none; only when more than one code. Short of room, the codes with the fewest errors give way
   * first: their folders, then the codes.
   */
  tally(room: number): string[] {
    const byCode = new Map<string, { count: number; files: string[] }>();
    for (const group of this.groups.values()) {
      const entry = byCode.get(group.code) ?? { count: 0, files: [] };
      entry.count += group.marker.count;
      entry.files.push(...group.files);
      byCode.set(group.code, entry);
    }
    if (byCode.size < 2) return [];
    const items = [...byCode]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([code, { count, files }]) => ({ text: `${code} ${count}`, where: files.length ? ` [${where(files)}]` : null }));
    let dropped = 0;
    for (;;) {
      const line = `… errors by code: ${items.map((item) => item.text + (item.where ?? "")).join(", ")}${dropped ? `, and ${plural(dropped, "more code")}` : ""}`;
      if (byteLength(line) <= room) return [line];
      const placed = items.filter((item) => item.where !== null);
      if (placed.length) placed.at(-1)!.where = null;
      else if (items.length > 1) {
        items.pop();
        dropped++;
      } else return [];
    }
  }

  /**
   * How many errors there are, when tsc did not say and some are left out. Without it, agents add up the counts and get
   * them wrong ("roughly 110 errors" for 102), or read the whole output.
   */
  total(shown: boolean[]): string | null {
    if (this.found || ![...this.groups.values()].some((group) => !shown[group.names] || (group.repeats !== null && !shown[group.repeats]))) return null;
    return `… ${plural(this.errors, "error")} in all${this.files.size ? `, in ${plural(this.files.size, "file")}` : ""}`;
  }

  /** Every different error is shown with its reason, and some places that repeat one are not. */
  allShown(shown: boolean[]): boolean {
    const groups = [...this.groups.values()];
    return groups.every((group) => shown[group.names] && shown[group.reason]) && groups.some((group) => group.repeats !== null && !shown[group.repeats]);
  }

  private endTable(): void {
    this.add(this.piece(Rank.Rest), this.table!, { spaced: true });
    this.table = null;
  }

  private endError(): void {
    const { header, body, spaced } = this.error!;
    this.error = null;
    while (body.length && !body[body.length - 1]!.trim()) body.pop();

    // The reason comes right under the error; then, set off by blank lines, code and related places.
    const paragraphs: string[][] = [];
    body.forEach((line, i) => {
      if (!line.trim()) return;
      if (i === 0 || !body[i - 1]!.trim()) paragraphs.push([]);
      paragraphs[paragraphs.length - 1]!.push(line);
    });
    const reason = body.length && body[0]!.trim() ? paragraphs.shift()! : [];
    const related = paragraphs.filter((paragraph) => RELATED.test(paragraph[0] ?? ""));
    const key = [header.replace(ERROR, (match, place: string | undefined) => (place ? match.slice(place.length + 1) : match)), ...reason, ...related.flat()].join("\n");

    const group = this.groups.get(key);
    const file = fileOf(header);
    this.errors++;
    if (file) this.files.add(file);
    if (group) {
      if (file) group.files.push(file);
      group.marker.count++; // left out, the first one counts its repeats too
      this.pieces[group.reason]!.rank = Rank.Shared; // its reason explains more than one error
      group.repeats ??= this.piece(Rank.Details, { list: true, needs: group.names });
      group.note.piece = group.repeats;
      this.add(group.repeats, [header], { spaced });
      const code = paragraphs.filter((paragraph) => !related.includes(paragraph));
      if (!code.length) return;
      group.frames ??= this.piece(Rank.Rest, { needs: group.repeats });
      this.add(group.frames, code.flatMap((paragraph) => ["", ...paragraph]));
      return;
    }

    const names = this.piece(Rank.Names, { inOrder: true, list: true });
    const marker = errorsMarker(1);
    this.add(names, [header], { recognized: true, spaced, marker });
    const essentials = this.piece(Rank.Essentials, { inOrder: true, needs: names });
    const frames = this.piece(Rank.Frames, { inOrder: true, needs: names });
    if (reason.length) this.add(essentials, reason);
    for (const paragraph of paragraphs) {
      if (!related.includes(paragraph)) {
        this.add(frames, paragraph, { spaced: true });
        continue;
      }
      // A related place says what it is in words: those go with the reason, its code with the frames.
      paragraph.forEach((line, i) => this.add(RELATED_CODE.test(line) ? frames : essentials, [line], i === 0 ? { spaced: true } : {}));
    }
    // Filled in at the end: the count is known once the whole output is read. With the repeats left out, the marker says so.
    // Its marker keeps the repeats that follow out of this segment: `add` merges a line only into a segment with none.
    const note: Segment = { piece: names, lines: [], marker: placesMarker(this.groups.size, "", 0) };
    this.segments.push(note);
    this.groups.set(key, { names, marker, reason: essentials, repeats: null, frames: null, note, files: file ? [file] : [], code: / (TS\d+): /.exec(header)![1]! });
  }
}

/** Left out, an error is counted with the places that repeat it. */
function errorsMarker(count: number): Marker {
  return { key: "errors", count, text: (n) => `… ${plural(n, "more error")} not shown` };
}

/** The repeats of one error, left out: one line under it, merged with no other (its own key). */
function placesMarker(group: number, where: string, count: number): Marker {
  return { key: `places ${group}`, count, text: (n) => `… ${n + 1} places in all have this error${where}; ${n} of them not shown` };
}

/** The file an error is in: "src/a.ts(4,9): error …", "src/a.ts:4:9 - error …"; null for an error with no place. */
function fileOf(header: string): string | null {
  return /^(\S.*?)(?:\(\d+,\d+\):|:\d+:\d+ -) error TS\d+: /.exec(header)?.[1] ?? null;
}
