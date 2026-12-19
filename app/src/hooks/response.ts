import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// In auto mode the server reviews the tool calls of a response as Claude wrote
// them. Once a hook changes one of them, every later call of that response,
// changed or not, is denied with no verdict: "another call in this response
// was changed after auto mode reviewed it, or could not be confirmed
// unchanged" (Claude Code 2.1.348; hooks.md, "PreToolUse updatedInput in auto
// mode"). Calls before the changed one ran. Opus and Sonnet run tests, type
// check, lint and the log in one response; wrapping the test run got the rest
// denied, and the agent reported them as blocked or ran them again one by one.
// So in auto mode only the last call of a response is wrapped.
//
// The hook input names the call, not its place. The transcript shows it, but
// is written a moment later: a call's own line appeared 0.5 to 1.4 s after its
// PreToolUse hook started, with every call of the response, in the order
// Claude wrote them (2.1.348). Calls that write run one after another, so the
// later ones found the response there at once.

/** How long a hook waits for its call to reach the transcript; past it nothing is wrapped. */
export const PLACE_WAIT_MS = 3000;
const POLL_MS = 50;
/** How much of the transcript's end is read: the response, and the results of its calls that already ran. */
const TAIL_BYTES = 4 * 1024 * 1024;

export interface Place {
  /** 0 for the first tool call of the response. */
  index: number;
  count: number;
}

/**
 * Where a tool call sits in the Claude response that made it, once the
 * transcript shows it; null when it does not within the wait.
 */
export function placeInResponse(transcriptPath: string, toolUseId: string, waitMs = PLACE_WAIT_MS): Place | null {
  const deadline = Date.now() + waitMs;
  let seen = -1;
  for (;;) {
    let size: number;
    try {
      size = statSync(transcriptPath).size;
    } catch {
      return null;
    }
    if (size !== seen) {
      seen = size;
      const place = findPlace(transcriptPath, toolUseId);
      if (place) return place;
    }
    if (Date.now() >= deadline) return null;
    sleep(POLL_MS);
  }
}

/**
 * The transcript a call is written to: a subagent's own (`<session>/subagents/agent-<id>.jsonl`,
 * as SubagentStop names it) when there is one, else the session's.
 */
export function transcriptOf(payload: { transcript_path?: unknown; agent_id?: unknown }): string | null {
  const main = typeof payload.transcript_path === "string" && payload.transcript_path ? payload.transcript_path : null;
  if (!main) return null;
  if (typeof payload.agent_id === "string" && /^[\w-]+$/.test(payload.agent_id)) {
    const own = join(dirname(main), basename(main, ".jsonl"), "subagents", `agent-${payload.agent_id}.jsonl`);
    if (existsSync(own)) return own;
  }
  return main;
}

function findPlace(path: string, toolUseId: string): Place | null {
  const text = tail(path);
  if (!text?.includes(toolUseId)) return null;
  // A response is one line per content block, all with its message id.
  const lines = text.split("\n");
  let messageId: string | null = null;
  for (const line of lines) {
    if (!line.includes(toolUseId)) continue;
    const entry = parse(line);
    if (entry?.uses.includes(toolUseId) && entry.messageId) messageId = entry.messageId;
  }
  if (!messageId) return null;
  const uses: string[] = [];
  for (const line of lines) {
    if (!line.includes(messageId)) continue;
    const entry = parse(line);
    if (entry?.messageId === messageId) uses.push(...entry.uses);
  }
  return { index: uses.indexOf(toolUseId), count: uses.length };
}

function parse(line: string): { messageId?: string; uses: string[] } | null {
  try {
    const raw = JSON.parse(line) as { type?: unknown; message?: { id?: unknown; content?: unknown } };
    if (raw.type !== "assistant") return null;
    const content = Array.isArray(raw.message?.content) ? (raw.message.content as Array<{ type?: unknown; id?: unknown }>) : [];
    return {
      ...(typeof raw.message?.id === "string" ? { messageId: raw.message.id } : {}),
      uses: content.flatMap((part) => (part?.type === "tool_use" && typeof part.id === "string" ? [part.id] : [])),
    };
  } catch {
    return null;
  }
}

/** The whole lines at the end of a file. */
function tail(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const from = start === 0 ? 0 : buffer.indexOf(0x0a) + 1;
    return buffer.subarray(from).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** The hook is one short process that answers once: it can block while it waits. */
function sleep(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}
