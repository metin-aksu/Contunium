import { realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { compressed } from "../compress/index.ts";
import type { ContuniumConfig } from "../shared/config.ts";
import { FAILED_OUTPUT_BYTES, PERSIST_THRESHOLD, PERSISTED_PREVIEW_BYTES } from "../shared/bash-output.ts";
import { excerpt } from "../shared/excerpt.ts";
import { chunkFormatFor, readTextFile } from "../shared/files.ts";
import { humanBytes, truncateBytes } from "../shared/format.ts";
import { forAgent, indexedSourceIn, NUMBERED, outputSummary, redactionNote } from "../shared/summary.ts";
import { byteLength } from "../store/chunker.ts";
import { normalizeOutput } from "../store/normalize.ts";
import { allowingRule, restriction } from "../permissions/rules.ts";
import type { PermissionRules } from "../permissions/settings.ts";
import type { ProjectStore } from "../store/store.ts";
import { isBulkFile, isPatch, shapedByAgent } from "./whole.ts";
import { applyCut, isWrapped, lineCutOf, planWrap, wrapCommand } from "./wrap.ts";

/** The fields of a Claude Code hook event that the handlers read. */
export interface HookPayload {
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_response?: unknown;
  /** PostToolUseFailure: "Exit code N\n<output>". */
  error?: unknown;
  permission_mode?: unknown;
  session_id?: unknown;
  cwd?: unknown;
  transcript_path?: unknown;
  tool_use_id?: unknown;
  /** Set when the hook fires in a subagent. */
  agent_id?: unknown;
}

export interface HookContext {
  config: ContuniumConfig;
  /** Where the store belongs: the repository root. */
  projectRoot: string;
  /** Opens the project's store; called only when something gets indexed. */
  store: () => ProjectStore;
  /** How a wrapped command reaches `contunium capture`; without it nothing is wrapped. */
  capture?: { node: string; cli: string };
  /** The user's Claude Code permission rules; read only when a command is about to be wrapped. */
  permissions?: () => PermissionRules;
  /**
   * In auto mode, true when the call is the last of its Claude response: auto mode denies every call
   * after a changed one (`response.ts`). Without it, every command is wrapped.
   */
  lastCallOfResponse?: (payload: HookPayload) => boolean;
}

export type HookOutput =
  | {
      hookSpecificOutput: {
        hookEventName: "PostToolUse";
        updatedToolOutput: Record<string, unknown>;
      };
    }
  | {
      hookSpecificOutput: {
        hookEventName: "PreToolUse";
        updatedInput: Record<string, unknown>;
        permissionDecision?: "allow";
        permissionDecisionReason?: string;
      };
    }
  | {
      hookSpecificOutput: {
        hookEventName: "PostToolUseFailure";
        additionalContext: string;
      };
    };

/**
 * Permission modes in which a rewritten command runs without a new prompt:
 * auto mode reviews the call Claude wrote and ran the wrapped form in tests;
 * bypassPermissions asks nothing.
 */
const OPEN_MODES = new Set(["auto", "bypassPermissions"]);
/**
 * Modes in which a command runs unasked only when an allow rule approves it.
 * A rule such as `Bash(pnpm test *)` does not match the wrapped command, so
 * the hook approves it, and only when that rule approves the command as
 * written. Plan mode is left out: a hook cannot approve a command there.
 */
const RULED_MODES = new Set(["default", "acceptEdits", "dontAsk"]);

/**
 * Decides what to do with one hook event. Returns the output to print, or
 * null to leave the tool call as it is. Never throws on odd input: unknown
 * events, tools and shapes are left alone.
 */
export function handleHook(payload: HookPayload, ctx: HookContext): HookOutput | null {
  const event = payload.hook_event_name;
  if (payload.tool_name === "Bash") {
    if (event === "PreToolUse") return wrapBash(payload, ctx);
    if (event === "PostToolUse") return isWrapped(commandOf(payload)) ? settleCapture(payload, ctx) : shrinkBash(payload, ctx);
    if (event === "PostToolUseFailure") return isWrapped(commandOf(payload)) ? recordCaptureFailure(payload, ctx) : noteLostFailure(payload);
    return null;
  }
  if (event === "PostToolUse" && payload.tool_name === "Read") return shrinkRead(payload, ctx);
  return null;
}

// ---------------------------------------------------------------- Bash: before it runs

/** Rewrites a known test, build, lint or install command to pipe its output into `contunium capture`. */
function wrapBash(payload: HookPayload, ctx: HookContext): HookOutput | null {
  const input = payload.tool_input;
  const mode = payload.permission_mode;
  if (!ctx.capture || !isRecord(input) || typeof input.command !== "string" || typeof mode !== "string") return null;
  const ruled = RULED_MODES.has(mode);
  if (!ruled && !OPEN_MODES.has(mode)) return null;
  // A background command is read while it runs; capture would hold everything back until it ends.
  if (input.run_in_background === true) return null;
  const plan = planWrap(input.command);
  if (!plan) return null;

  // A deny or ask rule on the command stays Claude Code's to apply, to the command as the agent wrote it.
  const rules = ctx.permissions?.();
  if (rules && restriction(rules, { command: input.command, params: input })) return null;
  let approval: string | null = null;
  if (ruled) {
    approval = rules?.allowComplete ? allowingRule(rules, plan.written) : null;
    // The approval covers the `cd` too: only into a folder inside the working one, which Claude Code runs unasked.
    if (!approval || (plan.cd !== null && !staysInside(payload.cwd, plan.cd))) return null;
  }

  // Last, as it can wait a moment for the transcript.
  if (mode === "auto" && ctx.lastCallOfResponse && !ctx.lastCallOfResponse(payload)) return null;

  const command = wrapCommand(plan, { ...ctx.capture, projectRoot: ctx.projectRoot, sessionId: sessionOf(payload) });
  const updatedInput = { ...input, command };
  if (!approval) return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } };
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput,
      permissionDecision: "allow",
      permissionDecisionReason: `contunium: the allow rule ${approval} approves "${plan.written}"; its output is piped into contunium capture`,
    },
  };
}

/** Whether `cd <dir>` from cwd lands inside cwd once symbolic links are followed. */
function staysInside(cwd: unknown, dir: string): boolean {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return false;
  try {
    const base = realpathSync.native(cwd);
    const target = relative(base, realpathSync.native(resolve(base, dir)));
    return !target.startsWith("..") && !isAbsolute(target);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- Bash: wrapped, after it ran

/**
 * A wrapped command succeeded. Capture printed the summary already; this
 * measures it against what Claude Code would have shown, and trims it to
 * Claude Code's own preview size when the output was long enough to get one.
 */
function settleCapture(payload: HookPayload, ctx: HookContext): HookOutput | null {
  const response = payload.tool_response;
  if (!isRecord(response) || typeof response.stdout !== "string") return null;
  const sourceId = indexedSourceIn(response.stdout);
  // No summary: the output was short, or capture failed and passed it through.
  if (sourceId === undefined) return shrinkBash(payload, ctx);
  const store = ctx.store();
  const source = store.getSource(sourceId);
  if (!source) return null;

  // Cut with `| tail -150`, the output would have reached the agent as those lines only.
  const cut = lineCutOf(commandOf(payload));
  const cutText = cut ? store.readSource(sourceId)?.text : undefined;
  const shownBytes = cut && cutText !== undefined ? byteLength(applyCut(cutText, cut)) : source.rawBytes;
  const persisted = shownBytes > PERSIST_THRESHOLD;
  const baseline = persisted ? PERSISTED_PREVIEW_BYTES : shownBytes;
  let text = response.stdout;
  if (persisted && byteLength(text) > baseline) {
    const stored = store.readSource(sourceId)?.text;
    if (stored !== undefined) {
      text = outputSummary({ text: stored, sourceId, redactions: source.redactions, budget: baseline, command: commandOf(payload), config: ctx.config });
    }
  }
  store.recordSaving({ tool: "bash", rawBytes: baseline, contextBytes: byteLength(text), sessionId: sessionOf(payload) });
  return text === response.stdout ? null : replace({ ...response, stdout: text, stderr: "" });
}

/**
 * A wrapped command failed. Claude Code shows the agent the error text, which
 * holds capture's summary; it cannot be changed here, only measured.
 */
function recordCaptureFailure(payload: HookPayload, ctx: HookContext): null {
  if (!isWrapped(commandOf(payload)) || typeof payload.error !== "string") return null;
  const sourceId = indexedSourceIn(payload.error);
  if (sourceId === undefined) return null;
  const store = ctx.store();
  const source = store.getSource(sourceId);
  if (!source) return null;
  store.recordSaving({
    tool: "bash",
    rawBytes: Math.min(source.rawBytes, FAILED_OUTPUT_BYTES),
    contextBytes: byteLength(payload.error),
    sessionId: sessionOf(payload),
  });
  return null;
}

/**
 * A known command ran as written in auto mode (it was not the last call of its response) and failed,
 * and Claude Code cut the middle out of its output, where a test run's failures and a linter's
 * counts are. Opus ran tests, type check and lint in one response this way and answered without the
 * lint counts. The output cannot be changed or found whole any more; the agent is told how to get it.
 */
function noteLostFailure(payload: HookPayload): HookOutput | null {
  if (payload.permission_mode !== "auto" || typeof payload.error !== "string") return null;
  if (!planWrap(commandOf(payload))) return null;
  const cut = CLAUDE_CODE_CUT.exec(payload.error);
  if (!cut) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUseFailure",
      additionalContext:
        `[contunium] Claude Code cut ${cut[1]} characters from the middle of this failed output, where failures and counts usually are. ` +
        "Contunium keeps the whole output of a test, type-check, lint or install command only when it is the last tool call of a message. " +
        "To see all of it, run the command again as the last tool call of a message, with no other such command in it.",
    },
  };
}

/** How Claude Code marks the middle it cut from a failed command's output. */
const CLAUDE_CODE_CUT = /\.\.\. \[(\d+) characters truncated\] \.\.\./;

// ---------------------------------------------------------------- Bash: as it ran

function shrinkBash(payload: HookPayload, ctx: HookContext): HookOutput | null {
  const response = payload.tool_response;
  const input = payload.tool_input;
  if (!isRecord(response) || !isRecord(input) || typeof response.stdout !== "string") return null;
  if (response.isImage === true) return null;
  const command = typeof input.command === "string" ? input.command : "";
  if (isPatch(command)) return null;

  const persistedPath = typeof response.persistedOutputPath === "string" ? response.persistedOutputPath : null;
  const stderr = typeof response.stderr === "string" ? response.stderr : "";
  const shownBytes = byteLength(response.stdout) + byteLength(stderr);
  const lost = lostCutNote(command, response.stdout);
  const asShown = () => (lost ? replace({ ...response, stdout: `${lost}${response.stdout}` }) : null);
  if (!persistedPath && shownBytes <= ctx.config.inlineOutputBytes) return asShown();
  // While Claude Code shows such output whole, so does Contunium; past its limit the summary replaces Claude Code's preview.
  if (!persistedPath && shapedByAgent(command)) return asShown();

  // stdout holds only the first 30,000 characters of persisted output; the file has all of it.
  let stdout = response.stdout;
  let partial = false;
  if (persistedPath) {
    try {
      stdout = readTextFile(persistedPath);
    } catch {
      partial = true;
    }
  }
  const combined = joinStreams(normalizeOutput(stdout), normalizeOutput(stderr));

  const store = ctx.store();
  const indexed = store.index({
    kind: "output",
    label: truncateBytes(firstLine(command), 100),
    origin: `bash: ${truncateBytes(command, 200)}`,
    content: combined,
    sessionId: sessionOf(payload),
  });

  const text = outputSummary({
    text: combined,
    sourceId: indexed.sourceId,
    redactions: indexed.redactions,
    budget: persistedPath ? Math.min(ctx.config.replyBytes, PERSISTED_PREVIEW_BYTES) : ctx.config.replyBytes,
    note: partial ? "first part only" : undefined,
    command,
    wholeFile: !stderr.trim() && catOfFile(command, payload.cwd, combined, ctx.projectRoot),
    config: ctx.config,
  });

  store.recordSaving({
    tool: "bash",
    rawBytes: persistedPath ? PERSISTED_PREVIEW_BYTES : shownBytes,
    contextBytes: byteLength(text),
    sessionId: sessionOf(payload),
  });

  const { persistedOutputPath: _path, persistedOutputSize: _size, ...rest } = response;
  return replace({ ...rest, stdout: `${lost ?? ""}${text}`, stderr: "" });
}

/**
 * A known command the agent cut with `| head` or `| tail` runs wrapped, and the view takes the cut's
 * place. When it ran as written (in auto mode it was not the last call of its response; elsewhere no
 * allow rule approved it), what the cut dropped is gone: the start of a test run lists the files that
 * failed to load, the end its totals. Sonnet answered from such an end as if it were the whole run.
 */
const CUT_BLANK_ENDS = 3;

function lostCutNote(command: string, shown: string): string | null {
  const cut = planWrap(command)?.cut;
  if (!cut) return null;
  // Claude Code drops blank lines at the ends: `tail -150` of a vitest run reached the hook as 149 lines.
  const lines = shown.trim().split("\n").length;
  if (lines < cut.lines - CUT_BLANK_ENDS) return null;
  const left =
    cut.end === "tail"
      ? `only its last ${cut.lines} lines: the start, where failures can be listed, was dropped`
      : `only its first ${cut.lines} lines: the rest, with the totals and later failures, was dropped`;
  return `[contunium] \`| ${cut.end} -${cut.lines}\` left ${left}. Contunium could not keep the whole output of this call. To see every failure, run the command again on its own, without the cut.\n\n`;
}

/** `cat <one file>`, with nothing else: its output can be the file's text as it is. */
const PLAIN_CAT = /^\s*cat\s+("[^"]+"|'[^']+'|[^\s|;&<>$`*?"'\\]+)\s*$/;

/** The command printed one file, and the output is that file's text, as far as Claude Code leaves blank lines at its ends. */
function catOfFile(command: string, cwd: unknown, output: string, root: string): boolean {
  const match = PLAIN_CAT.exec(command);
  if (!match) return false;
  const path = resolve(typeof cwd === "string" && cwd ? cwd : root, match[1]!.replace(/^(["'])(.*)\1$/, "$2"));
  try {
    return normalizeOutput(readTextFile(path)).trimEnd() === output.trimEnd();
  } catch {
    return false;
  }
}

function joinStreams(stdout: string, stderr: string): string {
  if (!stderr.trim()) return stdout;
  if (!stdout.trim()) return `[stderr]\n${stderr}`;
  return `${stdout}${stdout.endsWith("\n") ? "" : "\n"}[stderr]\n${stderr}`;
}

// ---------------------------------------------------------------- Read

function shrinkRead(payload: HookPayload, ctx: HookContext): HookOutput | null {
  const input = payload.tool_input;
  const response = payload.tool_response;
  if (!isRecord(input) || !isRecord(response) || response.type !== "text" || !isRecord(response.file)) return null;
  // A range means the agent already chose what it needs.
  if (input.offset !== undefined || input.limit !== undefined || input.pages !== undefined) return null;
  const path = typeof input.file_path === "string" ? input.file_path : "";
  if (!isBulkFile(path)) return null;

  const file = response.file;
  if (typeof file.content !== "string") return null;
  const shownBytes = byteLength(file.content);
  if (shownBytes <= ctx.config.inlineOutputBytes && file.truncatedByTokenCap !== true) return null;

  let content: string;
  try {
    content = readTextFile(path);
  } catch {
    return null; // Binary, too large or gone: leave the read as it is.
  }

  const inside = relative(ctx.projectRoot, path);
  const label = inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path;
  const store = ctx.store();
  const indexed = store.index({ kind: "file", label, origin: path, content, format: chunkFormatFor(path), sessionId: sessionOf(payload) });

  const lines = content.replace(/\n$/, "").split("\n").length;
  // Claude Code still adds its own "partial view" note for a capped read; say what it refers to.
  const capNote = file.truncatedByTokenCap === true ? " A partial-view note about this read refers to Claude Code's own cut, not to this summary." : "";
  const about = `${basename(path)} is ${humanBytes(byteLength(content))} (${lines} lines), all indexed as source #${indexed.sourceId}${redactionNote(indexed.redactions)}.`;
  // "Not its own lines" and "Read … for exact lines" sent agents back to the file after a log's view:
  // a log's view gives the file's own lines with their numbers in it.
  const numberedHeader = `[contunium] ${about}${NUMBERED}${capNote}`;
  const plainHeader = `[contunium] A shorter view of the whole file: ${about}${capNote}`;
  const footer = `More: Read with offset and limit for a range of the file, or the contunium search tool (source: ${indexed.sourceId}) for any line.`;
  const room = ctx.config.replyBytes - byteLength(numberedHeader) - byteLength(footer) - 4;
  const normalized = forAgent(normalizeOutput(content), ctx.config);
  // The numbers hold while each line of the text is the same line of the file; a secret masked over several lines moves them.
  const sameLines = normalized.split("\n").length === content.split("\n").length;
  // The path stands in for a command: "server.log" says it is a log.
  const view = compressed(normalized, path, room, { lineNumbers: sameLines });
  const numbered = sameLines && view?.kind === "log";
  const body = view?.text ?? excerpt(normalized, room);
  const text = `${numbered ? numberedHeader : plainHeader}\n\n${body}\n\n${footer}`;

  store.recordSaving({ tool: "read", rawBytes: shownBytes, contextBytes: byteLength(text), sessionId: sessionOf(payload) });

  const { truncatedByTokenCap: _cap, ...rest } = file;
  return replace({
    ...response,
    file: { ...rest, content: text, numLines: text.split("\n").length, startLine: 1, totalLines: file.totalLines ?? lines },
  });
}

// ---------------------------------------------------------------- shared

function replace(updatedToolOutput: Record<string, unknown>): HookOutput {
  return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput } };
}

function commandOf(payload: HookPayload): string {
  const input = payload.tool_input;
  return isRecord(input) && typeof input.command === "string" ? input.command : "";
}

function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim())?.trim() ?? "(empty)";
}

function sessionOf(payload: HookPayload): string | undefined {
  return typeof payload.session_id === "string" && payload.session_id ? payload.session_id : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
