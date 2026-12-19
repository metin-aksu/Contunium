import { addCoverage, coverageEnd, THRESHOLD } from "./coverage.ts";
import { Builder, diffMarker, failuresMarker, otherLines, Rank, sameMarker } from "./builder.ts";

// Vitest's output, as its default, verbose and minimal (agent) reporters
// print it (Vitest 5.1):
//
//    RUN  v5.1.2 /home/dev/orders                        header
//    ✓ src/a.test.ts (8 tests) 3ms                        results: one line per file,
//    ❯ src/b.test.ts (5 tests | 3 failed) 18ms            failed tests under a failed file;
//      × rounds to cents 2ms                              verbose: one line per test
//   stdout | src/c.test.ts > logs > prints                console output of a test, up to a blank line
//   ⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯                         sections of failures, blocks split by
//    FAIL  src/b.test.ts > total > rounds to cents        ⎯⎯⎯[1/3]⎯; a block: the failed tests
//   AssertionError: expected 0.30000000000000004 …        (several when they failed the same way),
//    ❯ src/b.test.ts:16:47                                the error, a diff, locations, code frames
//       16|     expect(total(…)).toBe(0.3);
//    Test Files  1 failed | 7 passed (8)                  summary
//         Tests  3 failed | 50 passed (53)
//
// Everything that tells what failed is kept, in Vitest's own words. What goes:
// the list of passing files and tests (counted instead), console output past
// its first lines, stack frames inside node_modules and Node itself, and the
// worker tip after the summary. When that is still too long, the failures keep
// their names first, then their first error line and location, then the rest
// of the message and the diff, then code frames, the earliest failures first.
// Two places count as what failed, not as detail: where the error was thrown,
// and the last place in the project, usually the test's own line (a real
// session asked for both: pricing.ts:8:39 and pricing.test.ts:9:53).

const RUN = /^\s*RUN\s+v\d+\.\d+\.\d+/;
const SECTION = /^⎯{2,} (.+?) ⎯{2,}$/;
const SEPARATOR = /^⎯{2,}(\[\d+\/\d+\])⎯*$/;
/** Vitest closes the unhandled errors section with it, and inside a block sets off more about the error. */
const RULE = /^⎯{5,}$/;
const SUMMARY = /^\s*(?:Test Files|Tests|Snapshots|Errors|Type Errors)\s{2,}\d/;
const TIMING = /^\s*(?:Start at|Duration)\s{2,}\d/;
const ISOLATE = /^\s*Isolate\s{2,}\d+ workers?\b/;
const CONSOLE = /^(?:stdout|stderr) \| \S/;
/** A result line: a file with its test count, a suite or test under it, or a test with its path (verbose). */
const RESULT = /^(?: [✓❯×↓] \S.* \(\d+ tests?\b| {3,}[✓❯×↓□→] | [✓×↓□] \S.* > )/;
const PASSED_FILE = /^ ✓ \S.* \(\d+ tests?\b/;
const FAIL = /^ FAIL {2}\S/;
const LOCATION = /^ ❯ \S/;
const LIBRARY_FRAME = /^ ❯ .*(?:\bnode:|node_modules\/)/;
const CODE_FRAME = /^\s+(?:\d+)?\|/;
const DIFF_START = /^- Expected\b/;

/** Lines of console output shown per block. */
const CONSOLE_LINES = 3;
/** Diff lines that go in with the message; the rest go in last. */
const DIFF_LINES = 24;
/** Tests named per block when many failed the same way; the rest are counted until there is room. */
const NAMED_TESTS = 2;

/** A shortened view of Vitest output that fits in `budget` bytes, or null when the text has nothing of Vitest's. */
export function compressVitest(text: string, budget: number): string | null {
  const parse = new Parse();
  parse.run(text.replace(/\n+$/, "").split("\n"));
  return parse.recognized ? parse.view(budget) : null;
}

class Parse extends Builder {
  protected override tellsNothingElse = true;
  private always = this.piece(Rank.Always);
  private tree: number | null = null;
  private timing: number | null = null;
  private blocks = 0;
  private section: string | null = null;
  private pendingHeader: string | null = null;
  private block: string[] | null = null;

  run(lines: string[]): void {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const coverage = coverageEnd(lines, i);
      if (coverage) {
        this.endSection();
        addCoverage(this, lines.slice(i, coverage));
        i = coverage - 1;
        continue;
      }
      if (this.section !== null) {
        if (SECTION.test(line)) this.startSection(line);
        else if (SEPARATOR.test(line)) this.endBlock(SEPARATOR.exec(line)![1]!);
        else if (SUMMARY.test(line)) this.endSection();
        else (this.block ??= []).push(line);
        if (this.section !== null || !SUMMARY.test(line)) continue;
      }
      if (RUN.test(line)) this.add(this.always, [line], { recognized: true });
      else if (SECTION.test(line)) this.startSection(line);
      else if (SUMMARY.test(line)) this.add(this.always, [line], { recognized: true, spaced: !this.lastIsSummary() });
      else if (TIMING.test(line)) this.add((this.timing ??= this.piece(Rank.Rest, { label: "start time and duration" })), [line]);
      else if (THRESHOLD.test(line)) this.add(this.always, [line], { recognized: true });
      else if (ISOLATE.test(line)) {
        this.drop("the worker tip");
        while (i + 1 < lines.length && /^\s{6,}\S/.test(lines[i + 1]!)) i++;
      }
      else if (CONSOLE.test(line)) {
        const block = [line];
        while (i + 1 < lines.length && lines[i + 1]!.trim()) block.push(lines[++i]!);
        this.console(block);
      } else if (RESULT.test(line)) this.result(line);
      else this.other(line);
    }
    this.endSection();
    this.finish();
    if (this.tree !== null && this.blocks === 0) this.pieces[this.tree]!.rank = Rank.Names; // the results are all there is
  }

  private lastIsSummary(): boolean {
    const last = this.last();
    return last !== undefined && last.piece === this.always && SUMMARY.test(last.lines[last.lines.length - 1] ?? "");
  }

  // ---------------------------------------------------------------- results and console output

  private result(line: string): void {
    this.recognized = true;
    const symbol = line.trimStart()[0];
    if (symbol === "↓") return this.pass("skipped");
    if (symbol === "□") return this.pass("todo");
    if (symbol === "✓") return this.pass(PASSED_FILE.test(line) ? "files" : "tests");
    this.tree ??= this.piece(Rank.Rest, { label: "the per-file results (their failed tests are above)" });
    this.add(this.tree, [line]);
  }

  private console(block: string[]): void {
    this.recognized = true;
    this.foreignLines(block.length);
    const shown = block.slice(0, CONSOLE_LINES + 1);
    const more = block.length - shown.length;
    if (more > 0) shown.push(`… ${more} more line${more === 1 ? "" : "s"}`);
    this.add(this.piece(Rank.Rest), shown, { marker: otherLines(block.length) });
  }

  // ---------------------------------------------------------------- failures

  private startSection(line: string): void {
    this.recognized = true;
    this.endBlock();
    this.section = SECTION.exec(line)![1]!;
    this.pendingHeader = `⎯⎯⎯ ${this.section} ⎯⎯⎯`;
  }

  private endSection(): void {
    this.endBlock();
    this.section = null;
    this.pendingHeader = null;
  }

  private endBlock(separator?: string): void {
    const lines = this.block ?? [];
    this.block = null;
    while (lines.length && !lines[0]!.trim()) lines.shift();
    while (lines.length && (!lines[lines.length - 1]!.trim() || RULE.test(lines[lines.length - 1]!))) lines.pop();
    if (!lines.length) return;
    this.blocks++;

    let fails = 0;
    while (fails < lines.length && FAIL.test(lines[fails]!)) fails++;
    const names = this.piece(Rank.Names, { inOrder: true, list: true });
    const essentials = this.piece(fails > 1 ? Rank.Names : Rank.Essentials, { inOrder: fails <= 1, needs: names });
    this.explained(names, essentials);
    // A shared error keeps its places; a single one's go in once every error is in.
    const placesPiece = fails > 1 ? essentials : this.piece(Rank.Places, { inOrder: true, needs: essentials });
    const details = this.piece(Rank.Details, { inOrder: true, needs: placesPiece });
    const frames = this.piece(Rank.Frames, { inOrder: true, needs: placesPiece });

    const header = this.pendingHeader;
    this.pendingHeader = null;
    const named = fails ? lines.slice(0, Math.min(fails, NAMED_TESTS)) : [];
    // Left out, a block of failed tests is counted; an unhandled error is counted by the summary ("Errors  1 error").
    this.add(names, [...(header ? [header] : []), ...named], {
      spaced: true,
      ...(fails ? { marker: failuresMarker(fails) } : {}),
    });
    if (fails > NAMED_TESTS) {
      const rest = lines.slice(NAMED_TESTS, fails);
      this.add(this.piece(Rank.Rest, { needs: names }), rest, { marker: sameMarker(rest.length) });
    }

    // Where it was thrown and where the test called it: the first and the last place in the project.
    const body = lines.slice(fails).filter((line) => !LIBRARY_FRAME.test(line));
    if (body.length < lines.length - fails) this.drop("library stack frames");
    const places = body.filter((line) => LOCATION.test(line));
    const keyPlaces = new Set([places[0], places[places.length - 1]]);

    let phase: "message" | "diff" | "after" = "message";
    let essential = false;
    let diffLines = 0;
    let diffRest: string[] = [];
    const flushDiff = () => {
      while (diffRest.length && !diffRest[diffRest.length - 1]!.trim()) diffRest.pop();
      if (!diffRest.length) return;
      this.add(this.piece(Rank.Rest, { needs: details }), diffRest, { marker: diffMarker(diffRest.length) });
      diffRest = [];
    };
    for (const line of body) {
      if (RULE.test(line)) {
        // Default reporter: a rule, then more about the error ("Serialized Error: { code: … }").
        this.add(details, ["⎯⎯⎯"]);
      } else if (LOCATION.test(line)) {
        flushDiff();
        phase = "after";
        this.add(keyPlaces.has(line) ? placesPiece : frames, [line]);
        keyPlaces.delete(line); // the same place again later is a frame
      } else if (phase === "after" && CODE_FRAME.test(line)) {
        this.add(frames, [line]);
      } else if (phase === "diff" || (phase === "message" && DIFF_START.test(line))) {
        phase = "diff";
        if (diffLines++ < DIFF_LINES) this.add(details, [line]);
        else diffRest.push(line);
      } else if (!essential && line.trim()) {
        essential = true;
        this.add(essentials, [line]);
      } else {
        this.add(details, [line]);
      }
    }
    flushDiff();
    if (separator) this.add(names, [`⎯⎯⎯${separator}⎯`]);
  }
}
