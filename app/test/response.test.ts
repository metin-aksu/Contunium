import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { placeInResponse, transcriptOf } from "../src/hooks/response.ts";
import { sandbox } from "./helpers.ts";

const line = (entry: Record<string, unknown>) => `${JSON.stringify(entry)}\n`;
const prompt = line({ type: "user", uuid: "u1", message: { role: "user", content: "check the project" } });
const noise = line({ type: "ai-title", title: "Check" }) + line({ type: "attachment", uuid: "x1" });
/** A response as Claude Code writes it: one line per content block, all with the message id. */
const response = (id: string, uses: string[]) =>
  line({ type: "assistant", uuid: `${id}-think`, message: { id, content: [{ type: "thinking", thinking: "" }] } }) +
  uses.map((use) => line({ type: "assistant", uuid: `${id}-${use}`, message: { id, content: [{ type: "tool_use", id: use, name: "Bash", input: {} }] } })).join("");
const result = (use: string) => line({ type: "user", uuid: `r-${use}`, message: { content: [{ type: "tool_result", tool_use_id: use, content: "ok" }] } });

describe("where a tool call sits in its response", () => {
  let box: ReturnType<typeof sandbox>;
  let transcript: string;
  beforeEach(() => {
    box = sandbox();
    transcript = join(box.base, "session.jsonl");
  });
  afterEach(() => box.cleanup());

  it("is read from the transcript: its index among the response's calls", () => {
    writeFileSync(transcript, prompt + response("msg_0", ["t0"]) + result("t0") + noise + response("msg_1", ["t1", "t2", "t3"]));
    expect(placeInResponse(transcript, "t1", 0)).toEqual({ index: 0, count: 3 });
    expect(placeInResponse(transcript, "t3", 0)).toEqual({ index: 2, count: 3 });
    expect(placeInResponse(transcript, "t0", 0)).toEqual({ index: 0, count: 1 });
    // Calls that ran one after another: an earlier call's result is already there.
    appendFileSync(transcript, result("t1"));
    expect(placeInResponse(transcript, "t2", 0)).toEqual({ index: 1, count: 3 });
  });

  it("waits for the transcript to show the call, and gives up after the wait", () => {
    writeFileSync(transcript, prompt + noise);
    const started = Date.now();
    expect(placeInResponse(transcript, "t1", 200)).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(placeInResponse(join(box.base, "missing.jsonl"), "t1", 5000)).toBeNull();
  });

  it("finds a call written while it waits", async () => {
    writeFileSync(transcript, prompt);
    // The transcript is written by another process; a worker stands in for it.
    const { Worker } = await import("node:worker_threads");
    const writer = new Worker(
      `const { appendFileSync } = require("node:fs"); setTimeout(() => appendFileSync(${JSON.stringify(transcript)}, ${JSON.stringify(response("msg_1", ["t1", "t2"]))}), 300);`,
      { eval: true },
    );
    expect(placeInResponse(transcript, "t2", 3000)).toEqual({ index: 1, count: 2 });
    await writer.terminate();
  });

  it("reads a subagent's call from the subagent's own transcript", () => {
    const own = join(box.base, "session", "subagents", "agent-a1b2.jsonl");
    expect(transcriptOf({ transcript_path: transcript, agent_id: "a1b2" })).toBe(transcript);
    mkdirSync(join(box.base, "session", "subagents"), { recursive: true });
    writeFileSync(own, "");
    expect(transcriptOf({ transcript_path: transcript, agent_id: "a1b2" })).toBe(own);
    expect(transcriptOf({ transcript_path: transcript, agent_id: "../../x" })).toBe(transcript);
    expect(transcriptOf({ transcript_path: transcript })).toBe(transcript);
    expect(transcriptOf({})).toBeNull();
  });
});
