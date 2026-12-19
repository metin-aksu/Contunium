import { type Builder, type Marker, plural, Rank } from "./builder.ts";

// Istanbul's text reporter, which Jest and Vitest print with --coverage:
//
//    % Coverage report from v8                                   Vitest's title
//   -----------|---------|----------|---------|---------|-------------------
//   File       | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s
//   -----------|---------|----------|---------|---------|-------------------
//   All files  |      68 |    61.66 |   73.33 |      70 |
//    billing   |      68 |    61.66 |   73.33 |      70 |                    a folder
//     m1.js    |     100 |      100 |     100 |     100 |                    a file
//     m5.js    |      50 |    33.33 |   66.66 |   57.14 | 7-9
//   -----------|---------|----------|---------|---------|-------------------
//   Jest: Coverage for lines (70%) does not meet "global" threshold (90%)
//
// Vitest in an agent's shell leaves out the files at 100% and adds a summary
// ("=== Coverage summary ===", four lines). The table's head, its "All files"
// row and the summary go in together; files below 100% go in under their
// folder, the least covered first, so every file left out is covered at
// least as well as every file shown; files at 100% go in all together or are
// counted. The padding goes: a row is half as long without it. A threshold
// the run did not meet is always shown: it is why the run failed.

const TITLE = /^\s*% Coverage report from \w+\s*$/;
const RULE = /^-+(?:\|-+)+\|?$/;
const HEADER = /^\s*File\s*\|\s*% Stmts\s*\|/;
const ROW = /^( *)(\S.*?)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/;
const SUMMARY_START = /^=+ Coverage summary =+$/;
const SUMMARY_END = /^=+$/;
/**
 * A threshold the run did not meet. Vitest: "ERROR: Coverage for lines (66.66%) does not meet global threshold (90%)",
 * "ERROR: Uncovered lines (12) exceed global threshold (10)". Jest 30: "Jest: Coverage for lines (70%) does not meet
 * "global" threshold (90%)", "Jest: Uncovered count for lines (12) exceeds global threshold (10)"; Jest 29: "Jest:
 * "global" coverage threshold for lines (90%) not met: 70%"; both: "Jest: Coverage data for src/a.js was not found."
 */
export const THRESHOLD =
  /^(?:ERROR: (?:Coverage for|Uncovered) \w+ \(|Jest: (?:Coverage for \w+ \(|Uncovered count for \w+ \(|"[^"]+" coverage threshold for \w+ \(|Coverage data for .+ was not found\.$))/;

/** Where the coverage table or summary that starts at `i` ends (the index after it), or 0 when none starts there. */
export function coverageEnd(lines: string[], i: number): number {
  if (SUMMARY_START.test(lines[i]!)) {
    let end = i + 1;
    while (end < lines.length && !SUMMARY_END.test(lines[end]!)) end++;
    return end < lines.length ? end + 1 : 0;
  }
  const start = TITLE.test(lines[i]!) ? i + 1 : i;
  if (!RULE.test(lines[start] ?? "") || !HEADER.test(lines[start + 1] ?? "") || !RULE.test(lines[start + 2] ?? "")) return 0;
  let end = start + 3;
  while (end < lines.length && ROW.test(lines[end]!)) end++;
  return RULE.test(lines[end] ?? "") ? end + 1 : end;
}

/** Files below 100% go in in this rank, the least covered first, and none after the first that does not fit. */
const FILES = Rank.Details + 0.25;

interface Row {
  line: string;
  kind: "folder" | "file" | "full" | "rule";
  /** A file's folder: the index of its row, or -1 for none. */
  folder: number;
  /** A file below 100%: the share of its lines covered. */
  covered: number;
}

/** Adds a block `coverageEnd` found. */
export function addCoverage(builder: Builder, block: string[]): void {
  builder.recognized = true;
  if (SUMMARY_START.test(block[0]!)) {
    builder.add(builder.piece(Rank.Essentials), block, { spaced: true });
    return;
  }
  const head = builder.piece(Rank.Essentials);
  let i = 0;
  const top: string[] = [];
  while (i < block.length && !ROW.test(block[i]!)) top.push(squeeze(block[i++]!));
  if (i < block.length && ROW.exec(block[i]!)![1] === "") top.push(squeeze(block[i++]!)); // "All files"
  builder.add(head, top, { spaced: true });

  const rows: Row[] = [];
  let folder = -1;
  for (; i < block.length; i++) {
    const row = ROW.exec(block[i]!);
    const line = squeeze(block[i]!);
    if (!row) rows.push({ line, kind: "rule", folder: -1, covered: 0 }); // the closing rule
    else if (row[1]!.length <= 1 && !/\.\w+$/.test(row[2]!)) {
      folder = rows.length;
      rows.push({ line, kind: "folder", folder: -1, covered: 0 });
    } else if ([row[3], row[4], row[5], row[6]].every((value) => Number(value) === 100)) rows.push({ line, kind: "full", folder, covered: 100 });
    else rows.push({ line, kind: "file", folder, covered: Number(row[6]) });
  }

  // A folder goes in with its first file below 100% shown, and counts them left out.
  const files = rows.filter((row) => row.kind === "file");
  const folders = new Map<number, number>();
  for (const file of files) if (file.folder >= 0 && !folders.has(file.folder)) folders.set(file.folder, builder.piece(Rank.Details, { needs: head, pulled: true }));
  // Pieces of a rank go in by index: made in the order they should go in.
  const order = [...files].sort((a, b) => a.covered - b.covered);
  const pieces = new Map(order.map((file) => [file, builder.piece(FILES, { inOrder: true, needs: folders.get(file.folder) ?? head })]));
  // The files at 100% go in all together, after every other file, or are counted: some of them would read as a list cut short.
  const fullCount = rows.filter((row) => row.kind === "full").length;
  const full = fullCount ? builder.piece(Rank.Rest, { needs: head, ...(order.length ? { after: pieces.get(order.at(-1)!)! } : {}) }) : -1;

  rows.forEach((row, index) => {
    if (row.kind === "file") builder.add(pieces.get(row)!, [row.line], { marker: belowMarker(1) });
    else if (row.kind === "full") builder.add(full, [row.line]);
    else if (row.kind === "rule") builder.add(head, [row.line]);
    else if (folders.has(index)) builder.add(folders.get(index)!, [row.line], { marker: belowMarker(files.filter((file) => file.folder === index).length) });
    // A folder with every file at 100% goes with them; one with no file listed (a table cut short with head or grep), with the head.
    else builder.add(fullCount ? full : head, [row.line]);
  });
  if (fullCount) builder.add(full, [], { marker: { key: "full", count: fullCount, text: (n) => `… ${plural(n, "file")} at 100% not listed` } });
}

/** Istanbul pads every column to its longest value, the file names to the longest name: the padding goes, the values stay. */
function squeeze(line: string): string {
  return RULE.test(line) ? line.replace(/-+/g, "---") : line.replace(/\s*\|\s*/g, " | ").trimEnd();
}

function belowMarker(count: number): Marker {
  return { key: "coverage", count, text: (n) => `… ${plural(n, "more file")} below 100% not shown` };
}
