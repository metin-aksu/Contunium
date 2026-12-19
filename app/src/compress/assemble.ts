import { excerpt } from "../shared/excerpt.ts";
import { truncateBytes } from "../shared/format.ts";
import { byteLength } from "../store/chunker.ts";

/**
 * A compressor cuts an output into segments, runs of lines in their
 * original order, and gives each segment to a piece. Pieces go in by rank
 * while the text fits the budget; the text keeps the output's order.
 */
export interface Segment {
  piece: number;
  lines: string[];
  /**
   * Stands in for the lines when they are left out, as long as the piece
   * this one needs is shown. Markers with no shown line between them make
   * one line per key, counts added up: "… 23 more failures not shown". A
   * count of 0 says nothing: no line.
   */
  marker?: { key: string; count: number; text: (count: number) => string };
  /** Left out, the lines may still go in as an excerpt if there is room at the end. */
  excerptable?: boolean;
  /** Shown, it starts after a blank line. */
  spaced?: boolean;
}

export interface Piece {
  /** 0: always shown. Lower ranks go in first. */
  rank: number;
  /** Shown only when this piece is. If that one is `pulled`, the two go in together (a piece with no lines pulls nothing). */
  needs?: number;
  /** Never goes in on its own, only with a piece that needs it: the name of a file, with a problem in it. */
  pulled?: boolean;
  /** Once a piece of this rank does not fit, no later piece of the rank is tried: detail goes to the first failures, not to scattered ones. */
  inOrder?: boolean;
  /** Its segments right after another list piece's take no blank line: names of failures whose details are left out read as a list. */
  list?: boolean;
  /** Tried only once this piece is shown; unlike `needs`, its markers still show without it. */
  after?: number;
  /** Left out with no marker, the view's last line names it: "the per-file results". */
  label?: string;
}

/** Left over at the end, at least this much makes an excerpt of a left-out segment worth it. */
const EXCERPT_MIN = 300;

export function assemble(segments: Segment[], pieces: Piece[], budget: number): string {
  return layout(segments, pieces, budget).text;
}

/** The text, and which pieces are in it. */
export function layout(segments: Segment[], pieces: Piece[], budget: number): { text: string; shown: boolean[] } {
  const shown = pieces.map((piece) => piece.rank === 0);
  const excerpts = new Map<Segment, string[]>();
  const measure = () => byteLength(render(segments, pieces, shown, excerpts));

  // What a piece adds at least: its lines, less the markers it removes.
  const least = pieces.map(() => 0);
  const filled = pieces.map(() => false);
  for (const segment of segments) {
    if (segment.lines.length) filled[segment.piece] = true;
    least[segment.piece]! += byteLength(segment.lines.join("\n")) + 1;
    if (segment.marker?.count) least[segment.piece]! -= byteLength(segment.marker.text(segment.marker.count)) + 3;
  }

  let size = measure();
  const missed = new Set<number>();
  const order = pieces
    .map((_, index) => index)
    .filter((index) => pieces[index]!.rank > 0 && !pieces[index]!.pulled)
    .sort((a, b) => pieces[a]!.rank - pieces[b]!.rank || a - b);
  for (const index of order) {
    const piece = pieces[index]!;
    if (piece.inOrder && missed.has(piece.rank)) continue;
    if (piece.after !== undefined && !shown[piece.after]) continue;
    const need = piece.needs;
    const pull = need !== undefined && !shown[need] && pieces[need]!.pulled === true && filled[index]!;
    const fits = (need === undefined || shown[need] || pull) && size + least[index]! + (pull ? least[need]! : 0) <= budget;
    if (fits) {
      shown[index] = true;
      if (pull) shown[need] = true;
      const next = measure();
      if (next <= budget) {
        size = next;
        continue;
      }
      shown[index] = false;
      if (pull) shown[need] = false;
    }
    if (piece.inOrder) missed.add(piece.rank);
  }

  for (const segment of segments) {
    if (!segment.excerptable || shown[segment.piece]) continue;
    const room = budget - size - 2;
    if (room < EXCERPT_MIN) break;
    const text = segment.lines.join("\n");
    excerpts.set(segment, excerpt(text, room).split("\n"));
    const next = measure();
    if (next > budget) {
      excerpts.delete(segment);
      break;
    }
    size = next;
  }
  return { text: truncateBytes(render(segments, pieces, shown, excerpts), budget), shown };
}

function render(segments: Segment[], pieces: Piece[], shown: boolean[], excerpts: Map<Segment, string[]>): string {
  const out: string[] = [];
  /** Markers since the last shown line, by key in the order they came: they alternate in long stretches of left-out output. */
  const pending = new Map<string, NonNullable<Segment["marker"]>>();
  /** The piece of the segment the last lines came from. */
  let lastPiece: Piece | null = null;
  const flush = () => {
    for (const marker of pending.values()) out.push(marker.text(marker.count));
    if (pending.size) lastPiece = null;
    pending.clear();
  };
  for (const segment of segments) {
    const lines = shown[segment.piece] ? segment.lines : excerpts.get(segment);
    if (lines?.length === 0) continue;
    if (lines) {
      flush();
      const piece = pieces[segment.piece]!;
      if (segment.spaced && !(piece.list && lastPiece?.list)) out.push("");
      out.push(...lines);
      if (lines.length) lastPiece = piece;
      continue;
    }
    const needs = pieces[segment.piece]!.needs;
    if (!segment.marker?.count || (needs !== undefined && !shown[needs])) continue;
    const same = pending.get(segment.marker.key);
    if (same) same.count += segment.marker.count;
    else pending.set(segment.marker.key, { ...segment.marker });
  }
  flush();
  // One blank line at most between parts, none at the ends.
  const text: string[] = [];
  for (const line of out) {
    if (!line.trim() && (!text.length || !text[text.length - 1]!.trim())) continue;
    text.push(line);
  }
  while (text.length && !text[text.length - 1]!.trim()) text.pop();
  return text.join("\n");
}
