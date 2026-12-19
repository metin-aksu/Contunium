import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { statsTool } from "../src/mcp/tools.ts";
import { DEFAULT_CONFIG } from "../src/shared/config.ts";
import { ProjectStore } from "../src/store/store.ts";
import { tokenLines, tokens } from "../src/usage/report.ts";
import { DEFAULT_BYTES_PER_TOKEN, estimateTokens, readTranscriptUsage, transcriptPath, type TranscriptUsage } from "../src/usage/transcript.ts";
import { sandbox } from "./helpers.ts";

// Transcript lines in the shape Claude Code 2.1.348 writes them, with only the fields read.
const time = (second: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, second)).toISOString();
const assistant = (id: string, second: number, context: number, output: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "assistant",
    timestamp: time(second),
    requestId: `req-${id}`,
    message: { id, usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: context - 102, output_tokens: output } },
    ...extra,
  });
const toolResult = (second: number, bytes: number) =>
  JSON.stringify({ type: "user", timestamp: time(second), message: { content: [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(bytes) }] } });
const prompt = (second: number) => JSON.stringify({ type: "user", timestamp: time(second), message: { content: "go on" } });
const attachment = (second: number) => JSON.stringify({ type: "attachment", timestamp: time(second), attachment: { type: "hook_additional_context" } });
const compaction = (second: number) => JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: time(second), compactMetadata: { trigger: "auto" } });

/** Six requests, each after a tool result of 4,400 bytes that grew the context by 2,000 tokens: 2.2 bytes per token. */
function steadySession(between: (second: number) => string[] = () => []): string[] {
  const lines: string[] = [];
  for (let i = 0; i < 6; i++) {
    lines.push(assistant(`m${i}`, i * 10, 5000 + i * 2100, 100));
    if (i < 5) lines.push(toolResult(i * 10 + 1, 4400), ...between(i * 10 + 2));
  }
  return lines;
}

describe("transcript usage", () => {
  let box: ReturnType<typeof sandbox>;
  const write = (lines: string[], name = "session.jsonl") => {
    const path = join(box.base, name);
    writeFileSync(path, `${lines.join("\n")}\n`);
    return path;
  };
  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  it("counts each request once and leaves out subagents and broken lines", async () => {
    const usage = await readTranscriptUsage(
      write([
        assistant("a", 1, 1100, 10),
        assistant("a", 1, 1100, 50), // the same request, another content block
        "not json",
        assistant("sub", 2, 90_000, 5, { isSidechain: true }),
        assistant("b", 3, 2000, 5),
      ]),
    );
    expect(usage?.calls).toEqual([
      { at: Date.parse(time(1)), context: 1100, output: 50 },
      { at: Date.parse(time(3)), context: 2000, output: 5 },
    ]);
    expect(usage?.compactions).toEqual([]);
  });

  it("measures bytes per token where only tool results grew the context", async () => {
    expect((await readTranscriptUsage(write(steadySession())))?.bytesPerToken).toBeCloseTo(2.2, 5);
  });

  it("does not measure gaps with the user's words, hook output or images in them", async () => {
    for (const between of [(s: number) => [prompt(s)], (s: number) => [attachment(s)]]) {
      expect((await readTranscriptUsage(write(steadySession(between))))?.bytesPerToken).toBeNull();
    }
    const image = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: [{ type: "image", source: {} }] }] } });
    expect((await readTranscriptUsage(write(steadySession(() => [image]))))?.bytesPerToken).toBeNull();
  });

  it("notes compactions and measures nothing across one", async () => {
    const usage = await readTranscriptUsage(write([assistant("a", 1, 50_000, 10), toolResult(2, 4400), compaction(3), assistant("b", 4, 8000, 10)]));
    expect(usage?.compactions).toEqual([Date.parse(time(3))]);
    expect(usage?.calls.map((call) => call.context)).toEqual([50_000, 8000]);
    expect(usage?.bytesPerToken).toBeNull();
  });

  it("reads as null when there is no request to count", async () => {
    expect(await readTranscriptUsage(join(box.base, "missing.jsonl"))).toBeNull();
    expect(await readTranscriptUsage(write([]))).toBeNull();
    expect(await readTranscriptUsage(write([prompt(1), "{}", "[1,2]"]))).toBeNull();
  });

  it("finds a session's transcript in Claude Code's projects folder", () => {
    const config = join(box.base, "claude");
    mkdirSync(join(config, "projects", "-home-dev-shop"), { recursive: true });
    const id = "0b1f2c3d-4e5f-6789-abcd-ef0123456789";
    writeFileSync(join(config, "projects", "-home-dev-shop", `${id}.jsonl`), "");
    const env = { CLAUDE_CONFIG_DIR: config };
    expect(transcriptPath(id, env)).toBe(join(config, "projects", "-home-dev-shop", `${id}.jsonl`));
    expect(transcriptPath("1b1f2c3d-4e5f-6789-abcd-ef0123456789", env)).toBeNull();
    expect(transcriptPath("../../etc/passwd", env)).toBeNull();
    expect(transcriptPath(id, { CLAUDE_CONFIG_DIR: join(box.base, "nowhere") })).toBeNull();
  });
});

describe("token estimate", () => {
  const usage: TranscriptUsage = {
    calls: [10, 20, 30, 40, 50].map((at, i) => ({ at, context: [1000, 2000, 3000, 500, 800][i]!, output: 1 })),
    compactions: [35],
    bytesPerToken: 2,
  };

  it("counts what each kept-out output would have cost until the next compaction", () => {
    expect(estimateTokens(usage, [{ at: 15, bytes: 2000 }, { at: 45, bytes: 400 }])).toEqual({
      calls: 5,
      compactions: 1,
      contextNow: 800,
      contextPeak: 3000,
      bytesPerToken: 2,
      measured: true,
      keptOut: 1200,
      // Only the second came after the last compaction.
      sinceCompaction: 200,
      // 1,000 tokens read by the requests at 20 and 30; 200 by the one at 50.
      laterInput: 2200,
    });
  });

  it("falls back to a typical rate when the session gave too little to measure", () => {
    const estimate = estimateTokens({ ...usage, bytesPerToken: null }, [{ at: 45, bytes: 2200 }]);
    expect(estimate.bytesPerToken).toBe(DEFAULT_BYTES_PER_TOKEN);
    expect(estimate.measured).toBe(false);
    expect(estimate.keptOut).toBe(Math.round(2200 / DEFAULT_BYTES_PER_TOKEN));
  });

  it("writes token counts short", () => {
    expect([950, 12_000, 12_345, 108_400, 3_000_000, 9_840_000].map(tokens)).toEqual(["950", "12k", "12.3k", "108k", "3M", "9.8M"]);
  });

  it("says where the numbers come from", () => {
    const estimate = estimateTokens(usage, [{ at: 45, bytes: 400 }]);
    const [context, kept] = tokenLines(estimate);
    expect(context).toBe("Tokens, from Claude Code's record of this session (5 API calls, 1 compaction): the context is 800 now, 3k at most.");
    expect(kept).toBe(
      "Kept out ≈ 200 tokens (2.0 bytes per token, measured on this session's tool output): the context would be ≈ 200 bigger now, and later API calls would have read ≈ 200 more input tokens, most of them from the cache.",
    );
    expect(tokenLines(estimateTokens(usage, []))).toHaveLength(1);
    const one = { calls: [{ at: 1, context: 1_234_567, output: 1 }], compactions: [], bytesPerToken: null };
    expect(tokenLines(estimateTokens(one, []))[0]).toContain("(1 API call): the context is 1.2M now");
  });
});

describe("stats with a transcript", () => {
  let box: ReturnType<typeof sandbox>;
  let store: ProjectStore;
  beforeEach(() => {
    box = sandbox();
    store = ProjectStore.open({ projectRoot: box.project, home: box.home, config: DEFAULT_CONFIG, now: () => Date.parse(time(5)) });
  });
  afterEach(() => {
    store.close();
    box.cleanup();
  });

  it("adds the session's tokens when its transcript is found, and nothing when not", async () => {
    const path = join(box.base, "session.jsonl");
    writeFileSync(path, steadySession().join("\n"));
    store.recordSaving({ tool: "bash", rawBytes: 48_400, contextBytes: 4400, sessionId: "s1" });
    const ctx = { store, projectRoot: box.project, workDir: box.project, sessionId: "s1", config: DEFAULT_CONFIG };

    const { text } = await statsTool({ ...ctx, transcriptOf: () => path });
    expect(text).toContain("Tokens, from Claude Code's record of this session (6 API calls): the context is 15.5k now, 15.5k at most.");
    // 44,000 bytes at 2.2 bytes per token, read again by the five requests after it.
    expect(text).toContain("Kept out ≈ 20k tokens (2.2 bytes per token, measured on this session's tool output): the context would be ≈ 20k bigger now");
    expect(text).toContain("≈ 100k more input tokens");

    expect((await statsTool({ ...ctx, transcriptOf: () => null })).text).not.toContain("Tokens");
    expect((await statsTool(ctx)).text).not.toContain("Tokens");
  });
});
