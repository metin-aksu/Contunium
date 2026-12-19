import type { ProjectStore } from "../store/store.ts";
import { estimateTokens, readTranscriptUsage, transcriptPath, type TokenEstimate } from "./transcript.ts";

/**
 * What the output Contunium kept out of one Claude Code session comes to in
 * tokens; null when the session's transcript cannot be found or read.
 */
export async function sessionTokens(
  store: ProjectStore,
  sessionId: string,
  findTranscript: (sessionId: string) => string | null = transcriptPath,
): Promise<TokenEstimate | null> {
  const path = findTranscript(sessionId);
  if (!path) return null;
  const usage = await readTranscriptUsage(path);
  return usage && estimateTokens(usage, store.keptOut(sessionId));
}

/** The estimate as plain sentences, for the agent and for the terminal. */
export function tokenLines(estimate: TokenEstimate): string[] {
  const compactions = estimate.compactions ? `, ${estimate.compactions} compaction${estimate.compactions === 1 ? "" : "s"}` : "";
  const lines = [
    `Tokens, from Claude Code's record of this session (${estimate.calls.toLocaleString("en-US")} API call${estimate.calls === 1 ? "" : "s"}${compactions}): the context is ${tokens(estimate.contextNow)} now, ${tokens(estimate.contextPeak)} at most.`,
  ];
  if (estimate.keptOut > 0) {
    const rate = `${estimate.bytesPerToken.toFixed(1)} bytes per token, ${estimate.measured ? "measured on this session's tool output" : "a typical value"}`;
    lines.push(
      `Kept out ≈ ${tokens(estimate.keptOut)} tokens (${rate}): the context would be ≈ ${tokens(estimate.sinceCompaction)} bigger now, ` +
        `and later API calls would have read ≈ ${tokens(estimate.laterInput)} more input tokens, most of them from the cache.`,
    );
  }
  return lines;
}

/** 950, 12.3k, 108k, 9.8M. */
export function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}
