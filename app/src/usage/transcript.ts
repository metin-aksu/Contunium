import { createReadStream, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// Claude Code's record of a session (the transcript, one JSON object a line)
// read for its token counts. The format is not documented: every field is
// checked, a line that does not fit
// is skipped, and a transcript that yields no API call reads as null.

/** One request to the model: when, how big the context was, and what it wrote. */
export interface ApiCall {
  at: number;
  /** Input tokens of the request: new, written to the cache and read from it. */
  context: number;
  output: number;
}

export interface TranscriptUsage {
  calls: ApiCall[];
  /** When Claude Code compacted the context. */
  compactions: number[];
  /** Bytes of tool output per token in this session; null when there was too little to measure. */
  bytesPerToken: number | null;
}

/** Gaps between two requests that grew the context by tool results alone, needed to trust their median. */
const MIN_SAMPLES = 5;
/** A gap smaller than this is mostly the request's own overhead. */
const MIN_SAMPLE_BYTES = 2000;

/**
 * The transcript of a Claude Code session: `<config>/projects/<folder>/<id>.jsonl`,
 * the folder named after the working directory. Null when it is not there.
 */
export function transcriptPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!/^[\w-]{8,100}$/.test(sessionId)) return null;
  const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch {
    return null;
  }
  for (const folder of folders) {
    const path = join(projects, folder, `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * Token counts of a session's main conversation (subagents keep their own).
 * A request appears as several lines, one per content block, with the same
 * message id; it counts once. Bytes per token come from requests whose
 * context grew only by tool results since the one before: the growth, less
 * what the model wrote, is the results' size in tokens.
 */
export async function readTranscriptUsage(path: string): Promise<TranscriptUsage | null> {
  const calls: ApiCall[] = [];
  const compactions: number[] = [];
  const samples: number[] = [];
  let last: { id: string; call: ApiCall } | null = null;
  let gapBytes = 0;
  let gapClean = true;

  try {
    for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
      // Hook output and file notices go in as attachments: the gap is no longer tool results alone.
      if (line.includes('"type":"attachment"')) gapClean = false;
      if (!line.includes('"usage"') && !line.includes('"type":"user"') && !line.includes("compact_boundary")) continue;
      const entry = parse(line);
      if (!entry || entry.isSidechain === true) continue;
      const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;

      if (entry.type === "system" && entry.subtype === "compact_boundary") {
        compactions.push(Number.isNaN(at) ? (calls.at(-1)?.at ?? 0) : at);
        last = null;
        [gapBytes, gapClean] = [0, true];
      } else if (entry.type === "assistant") {
        const message = record(entry.message);
        const usage = record(message?.usage);
        if (!message || !usage) continue;
        const id = typeof message.id === "string" ? message.id : typeof entry.requestId === "string" ? entry.requestId : null;
        const context = count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens);
        const output = count(usage.output_tokens);
        if (context === 0) continue;
        if (last && id !== null && last.id === id) {
          last.call.output = Math.max(last.call.output, output);
          continue;
        }
        if (last && gapClean && gapBytes >= MIN_SAMPLE_BYTES) {
          const grown = context - last.call.context - last.call.output;
          if (grown > 0) samples.push(gapBytes / grown);
        }
        const call = { at: Number.isNaN(at) ? (calls.at(-1)?.at ?? 0) : at, context, output };
        calls.push(call);
        last = id === null ? null : { id, call };
        [gapBytes, gapClean] = [0, true];
      } else if (entry.type === "user") {
        const content = record(entry.message)?.content;
        if (!Array.isArray(content)) {
          gapClean = false; // the user's own words
          continue;
        }
        for (const part of content.map(record)) {
          if (part?.type !== "tool_result") gapClean = false;
          else if (typeof part.content === "string") gapBytes += Buffer.byteLength(part.content);
          else if (Array.isArray(part.content)) {
            for (const block of part.content.map(record)) {
              if (block?.type === "text" && typeof block.text === "string") gapBytes += Buffer.byteLength(block.text);
              else gapClean = false; // an image: its tokens have nothing to do with bytes
            }
          }
        }
      }
    }
  } catch {
    return null;
  }
  if (calls.length === 0) return null;
  return { calls, compactions, bytesPerToken: samples.length >= MIN_SAMPLES ? median(samples) : null };
}

function parse(line: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(line));
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Bytes of tool output per token when a session gives too little to measure:
 * the median of 65 sessions on the development machine (2026-12-18; 2.03 to
 * 2.32 for 80% of them).
 */
export const DEFAULT_BYTES_PER_TOKEN = 2.2;

/** Output Contunium kept out of the context: when, and how many bytes. */
export interface KeptOut {
  at: number;
  bytes: number;
}

export interface TokenEstimate {
  calls: number;
  compactions: number;
  /** Context of the last request, and the largest. */
  contextNow: number;
  contextPeak: number;
  bytesPerToken: number;
  /** False when bytesPerToken is the default. */
  measured: boolean;
  /** Tokens kept out in all. */
  keptOut: number;
  /** Tokens kept out since the last compaction: how much bigger the context would be now. */
  sinceCompaction: number;
  /** Tokens the later requests would have read again, each until the next compaction. */
  laterInput: number;
}

/**
 * What the bytes Contunium kept out come to in this session's tokens. An
 * estimate: it assumes the agent would have gone on the same way with the
 * whole output in its context.
 */
export function estimateTokens(usage: TranscriptUsage, kept: KeptOut[]): TokenEstimate {
  const bytesPerToken = usage.bytesPerToken ?? DEFAULT_BYTES_PER_TOKEN;
  const lastCompaction = usage.compactions.at(-1) ?? -Infinity;
  let keptOut = 0;
  let sinceCompaction = 0;
  let laterInput = 0;
  for (const event of kept) {
    const tokens = event.bytes / bytesPerToken;
    keptOut += tokens;
    if (event.at > lastCompaction) sinceCompaction += tokens;
    const until = usage.compactions.find((at) => at > event.at) ?? Infinity;
    laterInput += tokens * usage.calls.filter((call) => call.at > event.at && call.at < until).length;
  }
  return {
    calls: usage.calls.length,
    compactions: usage.compactions.length,
    contextNow: usage.calls.at(-1)!.context,
    contextPeak: Math.max(...usage.calls.map((call) => call.context)),
    bytesPerToken,
    measured: usage.bytesPerToken !== null,
    keptOut: Math.round(keptOut),
    sinceCompaction: Math.round(sinceCompaction),
    laterInput: Math.round(laterInput),
  };
}
