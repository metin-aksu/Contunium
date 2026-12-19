import { addCoverage, coverageEnd, THRESHOLD } from "./coverage.ts";
import { Builder, diffMarker, failuresMarker, otherLines, plural, Rank, sameMarker } from "./builder.ts";

// Jest's output, as its default, verbose and agent reporters print it (Jest 30.5):
//
//   PASS src/util.test.js                              one line per file
//   FAIL src/cart.test.js
//     total                                            verbose: the file's tests under their
//       ✓ sums prices (2 ms)                           describe blocks (✓ ✕ ○ skipped ✎ todo)
//       ✕ rounds to cents (2 ms)
//     ● Console                                        what the file's tests printed
//       console.log                                    (verbose: as they print it, between
//         saved 3 rows                                 files, without "● Console")
//         at Object.log (src/cart.test.js:9:13)
//     ● total › rounds to cents                        a failed test: the error, a diff,
//       expect(received).toBe(expected) // …           a code frame and the stack
//       Expected: 0.3
//       Received: 0.30000000000000004
//       > 5 |   test("rounds to cents", () => { …
//         at Object.toBe (src/cart.test.js:5:75)
//    › 1 snapshot failed.
//   Summary of all failing tests                       past 20 files, every failure once more
//   Snapshot Summary
//    › 1 snapshot failed from 1 test suite. …
//   Test Suites: 1 failed, 6 passed, 7 total            summary
//   Tests:       1 failed, 54 passed, 55 total
//
// Everything that tells what failed is kept, in Jest's own words. What goes:
// passing files and tests (counted instead), a failure printed again in the
// summary of failing tests, the error of a test that failed exactly like the
// test before it (the tests are named together, as Vitest does), stack frames
// inside node_modules and Node, and console output past its first lines.
// The order the rest goes in is Vitest's (`Rank`): names, then an error several
// tests failed with, then each error with the first and last place in the
// project, then the rest of the message and the diff, then code frames, the
// earliest failures first.

/** "FAIL src/a.test.js"; " FAIL  src/a.test.js" when the colors were taken out. */
const FILE = /^ ?(?:PASS|FAIL) {1,2}\S/;
const TITLE = /^ {2}● \S/;
const CONSOLE_TITLE = /^ {2}● Console$/;
/** Verbose: console output printed as the tests run, outside any file. */
const STREAMED = /^ {2}console\.\w+$/;
/** Lines of a block, and blank lines between them. */
const BODY = /^ {4}|^\s*$/;
/** Verbose: a describe block or a test under a file. */
const TREE = /^ {2,}\S/;
const TEST = /^ {2,}([✓✕○✎]) /;
const SNAPSHOT_NOTE = /^ › \d+ snapshots? \w/;
const FAILING_SUMMARY = /^Summary of all failing tests$/;
const SNAPSHOT_SUMMARY = /^Snapshot Summary$/;
const SNAPSHOT_SUMMARY_LINE = /^ › \S/;
const SUMMARY = /^(?:Test Suites|Tests|Snapshots):\s+\S/;
const TIME = /^Time:\s+\d/;
const RAN = /^Ran all test suites\b/;
const AT = /^\s+at \S/;
/** Node's own frames ("node:internal/…", "(internal/…" before Node 16), dependencies, and calls with no place. */
const LIBRARY_FRAME = /^\s+at .*(?:\bnode:|node_modules\/|\(<anonymous>\)$|\(internal\/)/;
const CODE_FRAME = /^\s+(?:>\s*)?\d*\s*\|/;
const DIFF_START = /^\s+- (?:Expected|Snapshot)\b/;
/** The first line of a matcher's message: what it got comes in the next paragraph. */
const MATCHER = /^\s+expect[.(]/;

/** Lines of console output shown per block: its first call, as "console.log", what it printed, and where. */
const CONSOLE_LINES = 3;
/** Diff lines that go in with the message; the rest go in last. */
const DIFF_LINES = 24;
/** Tests named per error when several failed the same way; the rest are counted until there is room. */
const NAMED_TESTS = 2;
/** Lines of a paragraph of the message that count as the error itself. */
const ERROR_LINES = 4;

type Item =
  | { kind: "tree"; lines: string[] }
  | { kind: "console"; lines: string[]; spaced: boolean }
  | { kind: "failure"; title: string; body: string[]; spaced: boolean }
  | { kind: "snapshot"; line: string };

interface File {
  header: string;
  failed: boolean;
  items: Item[];
  /** Verbose: the file's tests follow its header, up to a blank line. */
  listing: boolean;
  /** The console or failure block the next lines may belong to. */
  open: { lines: string[] } | { body: string[] } | null;
}

/** A shortened view of Jest output that fits in `budget` bytes, or null when the text has nothing of Jest's. */
export function compressJest(text: string, budget: number): string | null {
  const parse = new Parse();
  parse.run(text.replace(/\n+$/, "").split("\n"));
  return parse.recognized ? parse.view(budget) : null;
}

class Parse extends Builder {
  protected override tellsNothingElse = true;
  private always = this.piece(Rank.Always);
  private timing: number | null = null;
  private file: File | null = null;
  /** Failures already shown, by file, title and error: Jest repeats them in its summary of failing tests. */
  private seen = new Set<string>();
  private failures = 0;
  private trees: number[] = [];
  private sectionHeader: string | null = null;
  private inSnapshotSummary = false;
  private stream: string[] | null = null;

  run(lines: string[]): void {
    let blankBefore = true;
    const start = this.cutStart(lines);
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]!;
      const coverage = coverageEnd(lines, i);
      if (coverage) {
        if (this.stream) this.endStream();
        if (this.file) this.endFile();
        addCoverage(this, lines.slice(i, coverage));
        i = coverage - 1;
        blankBefore = false;
        continue;
      }
      if (this.stream && (BODY.test(line) || STREAMED.test(line))) this.stream.push(line);
      else {
        if (this.stream) this.endStream();
        if (!this.file || !this.inFile(line, blankBefore)) {
          if (this.file) this.endFile();
          if (STREAMED.test(line)) this.stream = [line];
          else this.topLevel(line, blankBefore);
        }
      }
      blankBefore = !line.trim();
    }
    if (this.stream) this.endStream();
    if (this.file) this.endFile();
    this.finish();
    // The results are all there is (the output was cut before the failures).
    if (this.failures === 0) for (const tree of this.trees) this.pieces[tree]!.rank = Rank.Names;
  }

  /**
   * An output that starts inside a failure (a `| tail` cut its start off):
   * its error and code are shown as they are, since no name brings them in.
   * The note says the stored text starts there too: told only that the output
   * starts inside a failure, agents read the stored text for its start.
   * Returns where the rest starts.
   */
  private cutStart(lines: string[]): number {
    let end = 0;
    while (end < lines.length && BODY.test(lines[end]!)) end++;
    const cut = lines.slice(0, end);
    while (cut.length && !cut[cut.length - 1]!.trim()) cut.pop();
    if (!cut.some((line) => line.trim())) return 0;
    const error = this.piece(Rank.Essentials, { inOrder: true });
    const frames = this.piece(Rank.Frames, { inOrder: true, needs: error });
    for (const line of cut) this.add(AT.test(line) || CODE_FRAME.test(line) ? frames : error, [line]);
    this.add(this.piece(Rank.Always), ["(the output starts inside a failure whose name came before it; the stored text starts here too)"], { spaced: true });
    return end;
  }

  private topLevel(line: string, blankBefore: boolean): void {
    if (FILE.test(line)) {
      this.recognized = true;
      this.file = { header: line, failed: /^ ?FAIL/.test(line), items: [], listing: true, open: null };
      return;
    }
    if (!line.trim()) {
      this.inSnapshotSummary = false;
      this.other(line);
      return;
    }
    this.sectionHeader = null;
    if (FAILING_SUMMARY.test(line)) {
      this.sectionHeader = line;
    } else if (SNAPSHOT_SUMMARY.test(line) || (this.inSnapshotSummary && SNAPSHOT_SUMMARY_LINE.test(line))) {
      this.inSnapshotSummary = true;
      this.add(this.always, [line], { recognized: true, spaced: blankBefore });
    } else if (SUMMARY.test(line) || RAN.test(line) || THRESHOLD.test(line)) {
      this.add(this.always, [line], { recognized: true, spaced: blankBefore });
    } else if (TIME.test(line)) {
      this.add((this.timing ??= this.piece(Rank.Rest, { label: "the run time" })), [line]);
    } else {
      this.other(line);
    }
  }

  /** Takes the line when it belongs to the file being read. */
  private inFile(line: string, blankBefore: boolean): boolean {
    const file = this.file!;
    if (file.open) {
      if (BODY.test(line)) {
        ("body" in file.open ? file.open.body : file.open.lines).push(line);
        return true;
      }
      file.open = null;
    }
    if (STREAMED.test(line)) return false;
    if (TITLE.test(line)) {
      file.listing = false;
      if (CONSOLE_TITLE.test(line)) {
        const item = { kind: "console" as const, lines: [line], spaced: blankBefore };
        file.items.push(item);
        file.open = item;
      } else {
        // After a verbose tree, the blank line would set the failures apart from a tree that is usually left out.
        const previous = file.items[file.items.length - 1];
        const item = { kind: "failure" as const, title: line, body: [], spaced: blankBefore && previous !== undefined && previous.kind !== "tree" };
        file.items.push(item);
        file.open = item;
      }
      return true;
    }
    if (file.listing && TREE.test(line)) {
      this.tree(file, line);
      return true;
    }
    if (SNAPSHOT_NOTE.test(line)) {
      file.listing = false;
      file.items.push({ kind: "snapshot", line });
      return true;
    }
    if (line.trim()) return false;
    file.listing = false;
    return true;
  }

  private endStream(): void {
    this.console(this.stream!, true, null, null);
    this.stream = null;
  }

  private tree(file: File, line: string): void {
    const symbol = TEST.exec(line)?.[1];
    if (symbol === "✓") this.pass("tests");
    else if (symbol === "○") this.pass("skipped");
    else if (symbol === "✎") this.pass("todo");
    else if (file.failed) {
      const last = file.items[file.items.length - 1];
      if (last?.kind === "tree") last.lines.push(line);
      else file.items.push({ kind: "tree", lines: [line] });
    }
  }

  private endFile(): void {
    const file = this.file!;
    this.file = null;
    // A passing file is counted, unless what its tests printed is kept: then its name goes with that.
    let passingHeader = file.failed ? null : file.header;
    if (passingHeader !== null && !file.items.some((item) => item.kind === "console")) this.pass("files");

    const failures = file.items.filter((item) => item.kind === "failure");
    for (const item of failures) trimBlank(item.body);
    const errors = new Map(failures.map((item) => [item, item.body.join("\n")]));
    const fresh = new Set(
      failures.filter((item) => {
        const key = `${file.header.trim()}\n${item.title}\n${errors.get(item)}`;
        if (this.seen.has(key)) return false;
        this.seen.add(key);
        return true;
      }),
    );
    // The file's header goes with its first failure; a failed file whose failures were all shown before is left out.
    let header: number | null = null;
    if (fresh.size) header = this.piece(Rank.Names, { inOrder: true, list: true });
    else if (file.failed && !failures.length) header = this.piece(Rank.Names, { list: true });
    if (header !== null) {
      this.add(header, [...(this.sectionHeader ? [this.sectionHeader] : []), file.header], { spaced: true });
      this.sectionHeader = null;
    }

    let names = header;
    for (let i = 0; i < file.items.length; i++) {
      const item = file.items[i]!;
      if (item.kind === "tree") {
        const lines = pruneTree(item.lines);
        if (!lines.length) continue;
        const tree = this.piece(Rank.Rest, { ...(header === null ? {} : { needs: header }), label: "the failed files' test lists (their failed tests are above)" });
        this.trees.push(tree);
        this.add(tree, lines);
      } else if (item.kind === "console") {
        this.console(item.lines, item.spaced, header, passingHeader);
        passingHeader = null;
      } else if (item.kind === "snapshot") {
        if (header !== null) this.add(this.piece(Rank.Rest, { needs: header }), [item.line]);
      } else if (fresh.has(item)) {
        // Tests that failed one after another with the same error are named together.
        const group = [item];
        while (i + 1 < file.items.length) {
          const next = file.items[i + 1]!;
          if (next.kind !== "failure" || !fresh.has(next) || errors.get(next) !== errors.get(item)) break;
          group.push(next);
          i++;
        }
        this.failure(group, names ?? this.piece(Rank.Names, { inOrder: true, list: true }));
        names = null;
      }
    }
  }

  private console(lines: string[], spaced: boolean, header: number | null, passingHeader: string | null): void {
    this.recognized = true;
    trimBlank(lines);
    const printed = lines.filter((line) => line.trim()).length;
    this.foreignLines(printed);
    const shown: string[] = passingHeader === null ? [] : [passingHeader];
    let kept = 0;
    for (const line of lines) {
      if (kept === CONSOLE_LINES + (CONSOLE_TITLE.test(lines[0]!) ? 1 : 0)) break;
      shown.push(line);
      if (line.trim()) kept++;
    }
    if (printed > kept) shown.push(`    … ${plural(printed - kept, "more line")}`);
    const count = printed + (passingHeader === null ? 0 : 1);
    this.add(this.piece(Rank.Rest, header === null ? {} : { needs: header }), shown, { marker: otherLines(count), spaced: spaced || passingHeader !== null });
  }

  private failure(group: Extract<Item, { kind: "failure" }>[], names: number): void {
    this.failures += group.length;
    const titles = group.map((item) => item.title);
    this.add(names, titles.slice(0, NAMED_TESTS), { spaced: group[0]!.spaced, marker: failuresMarker(titles.length) });
    if (titles.length > NAMED_TESTS) {
      const rest = titles.slice(NAMED_TESTS);
      this.add(this.piece(Rank.Rest, { needs: names }), rest, { marker: sameMarker(rest.length) });
    }

    const essentials = this.piece(group.length > 1 ? Rank.Names : Rank.Essentials, { inOrder: group.length <= 1, needs: names });
    this.explained(names, essentials);
    // A shared error keeps its places; a single one's go in once every error is in.
    const placesPiece = group.length > 1 ? essentials : this.piece(Rank.Places, { inOrder: true, needs: essentials });
    const details = this.piece(Rank.Details, { inOrder: true, needs: placesPiece });
    const frames = this.piece(Rank.Frames, { inOrder: true, needs: placesPiece });

    const body = trimBlank(group[0]!.body.filter((line) => !LIBRARY_FRAME.test(line)));
    if (group[0]!.body.some((line) => LIBRARY_FRAME.test(line))) this.drop("library stack frames");
    // Where it was thrown and where the test called it: the first and the last place in the project.
    const places = body.filter((line) => AT.test(line));
    const keyPlaces = new Set([places[0], places[places.length - 1]]);
    const error = errorLines(body);

    let phase: "message" | "diff" | "after" = "message";
    let previous = essentials;
    let diffLines = 0;
    let diffRest: string[] = [];
    const flushDiff = () => {
      while (diffRest.length && !diffRest[diffRest.length - 1]!.trim()) diffRest.pop();
      if (!diffRest.length) return;
      this.add(this.piece(Rank.Rest, { needs: details }), diffRest, { marker: diffMarker(diffRest.length) });
      diffRest = [];
    };
    body.forEach((line, index) => {
      const blankBefore = index > 0 && !body[index - 1]!.trim();
      let piece: number;
      if (!line.trim() && phase !== "diff") {
        piece = previous; // a blank line stays with what it follows
      } else if (AT.test(line)) {
        flushDiff();
        phase = "after";
        piece = keyPlaces.has(line) ? placesPiece : frames;
        keyPlaces.delete(line); // the same place again later is a frame
      } else if (CODE_FRAME.test(line) && (phase === "after" || blankBefore)) {
        flushDiff();
        phase = "after";
        piece = frames;
      } else if (phase === "diff" || (phase === "message" && DIFF_START.test(line))) {
        phase = "diff";
        if (diffLines++ >= DIFF_LINES) {
          diffRest.push(line);
          return;
        }
        piece = details;
      } else {
        piece = error.has(index) ? essentials : details;
      }
      // Jest sets the message off from the test's name.
      this.add(piece, [line], index === 0 ? { spaced: true } : {});
      previous = piece;
    });
    flushDiff();
  }
}

function trimBlank(lines: string[]): string[] {
  while (lines.length && !lines[0]!.trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines;
}

/**
 * The lines of the message that say what went wrong: its first paragraph, and
 * after a matcher's line ("expect(received).toBe(expected)") the paragraph
 * with what it expected and got, unless that is a diff.
 */
function errorLines(body: string[]): Set<number> {
  const lines = new Set<number>();
  const paragraph = (from: number): [number, number] => {
    let start = from;
    while (start < body.length && !body[start]!.trim()) start++;
    let end = start;
    while (end < body.length && body[end]!.trim() && !AT.test(body[end]!) && !CODE_FRAME.test(body[end]!)) end++;
    return [start, end];
  };
  const [start, end] = paragraph(0);
  for (let i = start; i < Math.min(end, start + ERROR_LINES); i++) lines.add(i);
  if (end > start && MATCHER.test(body[start]!)) {
    const [next, nextEnd] = paragraph(end);
    if (nextEnd - next <= ERROR_LINES && !DIFF_START.test(body[next] ?? "")) for (let i = next; i < nextEnd; i++) lines.add(i);
  }
  return lines;
}

/** A failed file's tests, the passing ones already taken out: describe blocks with no failed test under them go too. */
function pruneTree(lines: string[]): string[] {
  const indent = (line: string) => line.length - line.trimStart().length;
  return lines.filter((line, i) => {
    if (TEST.test(line)) return true;
    for (let j = i + 1; j < lines.length && indent(lines[j]!) > indent(line); j++) if (TEST.test(lines[j]!)) return true;
    return false;
  });
}
