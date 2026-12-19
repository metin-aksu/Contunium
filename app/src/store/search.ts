import { truncateBytes } from "../shared/format.ts";
import { byteLength } from "./chunker.ts";

/** Reciprocal Rank Fusion constant: a hit at rank r scores 1 / (RRF_K + r). */
export const RRF_K = 60;

const MAX_WORD_TERMS = 16;
const MAX_GRAM_TERMS = 8;

function quote(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/** Lowercase without accents, as the word index sees text: "İADE" → "iade". */
export function fold(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "");
}

/** Letters, digits and underscores, folded and without repeats. */
export function wordTerms(query: string): string[] {
  const terms = fold(query).match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(terms)].slice(0, MAX_WORD_TERMS);
}

/**
 * Whitespace-separated pieces kept with their punctuation, so `src/auth.ts`
 * or `ERR_MODULE_NOT_FOUND` match as written. The trigram index needs at
 * least three characters.
 */
export function gramTerms(query: string): string[] {
  const terms = query
    .split(/\s+/)
    .map((piece) => piece.replace(/^[("'`[{<,;]+|[)"'`\]}>,;:.?!]+$/g, ""))
    .filter((piece) => [...piece].length >= 3);
  return [...new Set(terms.map((t) => t.toLowerCase()))].slice(0, MAX_GRAM_TERMS);
}

export interface FtsQueries {
  /** Every word must occur (best precision). */
  wordsAll: string | null;
  /** Any word may occur (best recall). */
  wordsAny: string | null;
  /** LIKE patterns, one per piece, for the substring index. */
  grams: string[];
}

/**
 * Queries for a free-text query. Every word is quoted, so operators typed
 * by the agent (AND, NEAR, -, :, *) are searched as text and can never be a
 * syntax error; substring pieces become LIKE patterns.
 */
export function buildFtsQueries(query: string): FtsQueries {
  const words = wordTerms(query).map(quote);
  return {
    wordsAll: words.length > 1 ? words.join(" ") : null,
    wordsAny: words.length ? words.join(" OR ") : null,
    // "_" stays a LIKE wildcard: ERR_MODULE matches itself and a bit more, never less.
    grams: gramTerms(query).map((term) => `%${term.replaceAll("%", "_")}%`),
  };
}

/** Fuses ranked id lists; an id ranked well in several lists rises to the top. */
export function reciprocalRankFusion(lists: number[][]): Map<number, number> {
  const scores = new Map<number, number>();
  for (const list of lists) {
    list.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + index + 1));
    });
  }
  return scores;
}

/**
 * The part of a chunk worth showing: the lines that hold the most query
 * terms, with one line of context around each, in their original order and
 * within `maxBytes`. Skipped stretches are marked with "…".
 */
export function buildSnippet(content: string, query: string, maxBytes: number): string {
  const lines = content.replace(/\n$/, "").split("\n");
  if (byteLength(content) <= maxBytes) return lines.join("\n");

  const needles = [
    ...wordTerms(query).map((t) => (t.length > 4 ? t.slice(0, t.length - 2) : t)),
    ...gramTerms(query).map(fold),
  ].filter((t) => t.length >= 2);

  const scored = lines.map((line, index) => {
    const lower = fold(line);
    let score = 0;
    for (const needle of needles) if (lower.includes(needle)) score++;
    return { index, score };
  });
  const ranked = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);

  const chosen = new Set<number>();
  let used = 0;
  const take = (index: number): boolean => {
    if (index < 0 || index >= lines.length || chosen.has(index)) return true;
    const cost = byteLength(lines[index]!) + 1;
    if (used + cost > maxBytes) {
      if (chosen.size > 0) return false;
      // The best line alone is over budget: keep it, shortened below.
      chosen.add(index);
      used = maxBytes;
      return true;
    }
    chosen.add(index);
    used += cost;
    return true;
  };

  if (ranked.length === 0) {
    // Matched in the heading or by stem only: show the start of the chunk.
    for (let i = 0; i < lines.length && take(i); i++);
  } else {
    for (const { index } of ranked) {
      if (!take(index)) break;
      take(index - 1);
      take(index + 1);
    }
  }

  const ordered = [...chosen].sort((a, b) => a - b);
  const out: string[] = [];
  let previous = -1;
  for (const index of ordered) {
    if (index > previous + 1) out.push("…");
    out.push(truncateBytes(lines[index]!, maxBytes));
    previous = index;
  }
  if (previous < lines.length - 1) out.push("…");
  return out.join("\n");
}
