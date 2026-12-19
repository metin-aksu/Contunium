import { isAbsolute, relative, resolve } from "node:path";
import { type ContuniumConfig, MAX_EXEC_TIMEOUT_MS, SOURCE_KINDS, type SourceKind } from "../shared/config.ts";
import { type Language, runCode, type RunResult } from "../exec/runner.ts";
import { fetchPage } from "../fetch/fetch.ts";
import { restriction, type RuleSet, type Verdict } from "../permissions/rules.ts";
import { FAILED_OUTPUT_BYTES, PERSIST_THRESHOLD, PERSISTED_PREVIEW_BYTES } from "../shared/bash-output.ts";
import { chunkFormatFor, readTextFile } from "../shared/files.ts";
import { forAgent, redactionNote } from "../shared/summary.ts";
import { compress } from "../compress/index.ts";
import { excerpt } from "../shared/excerpt.ts";
import { humanBytes, humanDuration, plural, tailBytes, truncateBytes } from "../shared/format.ts";
import { byteLength } from "../store/chunker.ts";
import { normalizeOutput } from "../store/normalize.ts";
import type { IndexResult, ProjectStore, SearchHit } from "../store/store.ts";
import { sessionTokens, tokenLines } from "../usage/report.ts";

export interface ToolContext {
  store: ProjectStore;
  /** Where the store belongs: the repository root. */
  projectRoot: string;
  /** Where the agent works: code runs here and relative paths start here. */
  workDir: string;
  /** One MCP server process serves one agent session: Claude Code's session id, or one of its own. */
  sessionId: string;
  /** Finds Claude Code's transcript of a session, for token counts in `stats`. */
  transcriptOf?: (sessionId: string) => string | null;
  config: ContuniumConfig;
  /** The user's Claude Code permission rules, read on every shell `execute` so changes apply at once. */
  permissions?: () => RuleSet;
}

export interface ToolReply {
  text: string;
  isError?: boolean;
}

const READ_DEFAULT_BYTES = 16 * 1024;

// ---------------------------------------------------------------- execute

export interface ExecuteInput {
  language: Language;
  code: string;
  intent?: string;
  timeoutSeconds?: number;
}

/**
 * Runs code in the project folder. Output up to `inlineOutputBytes` comes
 * back whole; anything larger is indexed, and the agent gets a status line,
 * the parts that match its intent (or the start and end), and how to get more.
 */
export async function executeTool(ctx: ToolContext, input: ExecuteInput): Promise<ToolReply> {
  // Shell code is what the Bash tool would have run, so the user's Bash deny and ask rules hold here too.
  if (input.language === "shell" && ctx.permissions) {
    const verdict = restriction(ctx.permissions(), { command: input.code });
    if (verdict) return { text: refusal(verdict), isError: true };
  }
  const timeoutMs = Math.min(
    Math.max((input.timeoutSeconds ?? ctx.config.execTimeoutMs / 1000) * 1000, 1000),
    MAX_EXEC_TIMEOUT_MS,
  );
  const result = await runCode({ language: input.language, code: input.code, cwd: ctx.workDir, timeoutMs });
  if (result.startError) return { text: `Could not run ${input.language} code: ${result.startError}`, isError: true };

  const stdout = normalizeOutput(result.stdout);
  const stderr = normalizeOutput(result.stderr);
  const combined = joinStreams(stdout, stderr);
  const rawBytes = byteLength(result.stdout) + byteLength(result.stderr);
  const failed = result.exitCode !== 0 || result.timedOut || result.signal !== null;
  // Savings are counted against what the Bash tool would have shown for the same code: a failing
  // command's output cut to about 10,000 characters, and past 30,000 characters of a command that
  // succeeded a 2 KB preview, which the reply then keeps within too.
  const persisted = !failed && rawBytes > PERSIST_THRESHOLD;
  const baseline = failed ? Math.min(rawBytes, FAILED_OUTPUT_BYTES) : persisted ? PERSISTED_PREVIEW_BYTES : rawBytes;
  const status = statusLine(result, timeoutMs);

  if (byteLength(combined) <= ctx.config.inlineOutputBytes) {
    const text = combined ? `${combined.replace(/\n$/, "")}\n${status}` : `(no output)\n${status}`;
    ctx.store.recordSaving({ tool: "execute", rawBytes: baseline, contextBytes: byteLength(text), sessionId: ctx.sessionId });
    return { text };
  }

  // The command names the output in search results; the intent only picks what to show now.
  const label = truncateBytes(firstLine(input.code), 100);
  const indexed = ctx.store.index({
    kind: "output",
    label,
    origin: `${input.language}: ${truncateBytes(firstLine(input.code), 200)}`,
    content: combined,
    sessionId: ctx.sessionId,
  });

  const lines = combined.split("\n").length;
  const header =
    `${status} Output was ${humanBytes(byteLength(combined))} (${lines} lines), too long to show; ` +
    `it is indexed as source #${indexed.sourceId}${redactionNote(indexed.redactions)}.`;
  const footer = `More: search(queries: ["…"], source: ${indexed.sourceId}) or read(source: ${indexed.sourceId}).`;
  const reply = persisted ? Math.min(ctx.config.replyBytes, PERSISTED_PREVIEW_BYTES) : ctx.config.replyBytes;
  const budget = Math.max(512, reply - byteLength(header) - byteLength(footer) - 4);

  // The view is made from the masked text, as the store holds it and the hook shows it.
  const errorTail = failed && stderr.trim() ? forAgent(stderr, ctx.config) : "";
  const command = input.language === "shell" ? input.code : undefined;
  const body = describeLargeOutput(ctx, indexed.sourceId, forAgent(combined, ctx.config), { intent: input.intent, command, errorTail }, budget);

  const text = `${header}\n\n${body}\n\n${footer}`;
  ctx.store.recordSaving({ tool: "execute", rawBytes: baseline, contextBytes: byteLength(text), sessionId: ctx.sessionId });
  return { text };
}

function refusal(verdict: Verdict): string {
  const what = `"${truncateBytes(verdict.command, 200)}" matches the ${verdict.kind} rule ${verdict.rule} in your Claude Code settings`;
  return verdict.kind === "deny"
    ? `Not run: ${what}.`
    : `Not run: ${what}, so it needs your approval. Claude Code asks for it when the command runs through its Bash tool.`;
}

function joinStreams(stdout: string, stderr: string): string {
  if (!stderr.trim()) return stdout;
  if (!stdout.trim()) return `[stderr]\n${stderr}`;
  return `${stdout}${stdout.endsWith("\n") ? "" : "\n"}[stderr]\n${stderr}`;
}

function statusLine(result: RunResult, timeoutMs: number): string {
  const parts: string[] = [];
  if (result.timedOut) parts.push(`stopped at the ${humanDuration(timeoutMs)} time limit`);
  else if (result.overflowed) parts.push("stopped: printed more than 64 MB");
  else if (result.signal) parts.push(`killed by ${result.signal}`);
  else parts.push(`exit ${result.exitCode}`);
  parts.push(humanDuration(result.durationMs));
  return `[${parts.join(" · ")}]`;
}

function describeLargeOutput(
  ctx: ToolContext,
  sourceId: number,
  combined: string,
  { intent, command, errorTail }: { intent: string | undefined; command: string | undefined; errorTail: string },
  budget: number,
): string {
  const wanted = intent?.trim() ?? "";
  const tail = errorTail ? tailBytes(errorTail.replace(/\n$/, ""), Math.floor(budget * 0.4)) : "";
  const tailSection = tail ? `End of stderr:\n${tail}` : "";
  const left = tail ? budget - byteLength(tail) - 20 : budget;

  // Output Contunium has a view for (test runs, type checks, linters, installs, logs) gets that view
  // whatever the intent: it keeps every failure, stderr's included, and counts the rest, where
  // matching parts left Sonnet unsure enough to read all three stored outputs whole (benchmark, 2026-12-19).
  const compressed = compress(combined, command, budget);
  if (compressed !== null) return compressed;
  if (wanted) {
    const hits = ctx.store.search(wanted, { sourceId, limit: 3, snippetBytes: Math.floor(left / 3) - 40 });
    if (hits.length) {
      const parts = hits.map((hit) => `--- chunk ${hit.seq} ---\n${hit.snippet}`);
      return join(`Parts matching "${truncateBytes(wanted, 120)}":\n${fit(parts, left - 60).join("\n")}`, tailSection);
    }
  }
  const note = wanted ? `Nothing matched "${truncateBytes(wanted, 120)}". ` : "";
  return join(`${note}${excerpt(combined, left - byteLength(note))}`, tailSection);
}

function join(...sections: string[]): string {
  return sections.filter(Boolean).join("\n\n");
}

/** Keeps whole parts, in order, while they fit in maxBytes. */
function fit(parts: string[], maxBytes: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const part of parts) {
    const size = byteLength(part) + 1;
    if (kept.length && used + size > maxBytes) break;
    kept.push(kept.length ? part : truncateBytes(part, maxBytes));
    used += size;
  }
  return kept;
}

function firstLine(code: string): string {
  return code.split("\n").find((line) => line.trim())?.trim() ?? "(empty)";
}

/** Index replies show none of the text: the secrets were masked where it is kept. */
function storageNote(result: IndexResult): string {
  return result.redactions ? ` (${result.redactions} secret${result.redactions === 1 ? "" : "s"} masked in storage)` : "";
}

// ---------------------------------------------------------------- index

export interface IndexInput {
  path?: string;
  content?: string;
  label?: string;
}

export function indexTool(ctx: ToolContext, input: IndexInput): ToolReply {
  const hasPath = Boolean(input.path?.trim());
  const hasContent = input.content !== undefined;
  if (hasPath === hasContent) return { text: "Give either path or content, not both.", isError: true };

  let result: IndexResult;
  let rawBytes: number;
  if (hasPath) {
    const path = resolve(ctx.workDir, input.path!.trim());
    const content = readTextFile(path);
    const inside = relative(ctx.projectRoot, path);
    const label = input.label?.trim() || (inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path);
    result = ctx.store.index({ kind: "file", label, origin: path, content, format: chunkFormatFor(path), sessionId: ctx.sessionId });
    rawBytes = byteLength(content);
  } else {
    result = ctx.store.index({ kind: "text", label: input.label?.trim() || "text", content: input.content!, sessionId: ctx.sessionId });
    rawBytes = byteLength(input.content!);
  }

  const text = indexedSummary(ctx, `Indexed ${result.label}`, result);
  if (hasPath) ctx.store.recordSaving({ tool: "index", rawBytes, contextBytes: byteLength(text), sessionId: ctx.sessionId });
  return { text };
}

function indexedSummary(ctx: ToolContext, what: string, result: IndexResult): string {
  const state = result.reused ? "unchanged since it was last indexed" : `${result.chunks} chunk${result.chunks === 1 ? "" : "s"}`;
  const lines = [`${what} as source #${result.sourceId}: ${humanBytes(result.storedBytes)}, ${state}${storageNote(result)}.`];
  const outline = compactOutline(ctx.store.outline(result.sourceId, 200), 600);
  if (outline) lines.push(`Sections: ${outline}`);
  lines.push(`Search it with search(queries: ["…"], source: ${result.sourceId}).`);
  return lines.join("\n");
}

/** The last part of each heading path, in order, within maxBytes: "Install · macOS · Usage … (+12 more)". */
function compactOutline(paths: string[], maxBytes: number): string {
  const names = paths.map(lastSegment);
  const kept: string[] = [];
  let used = 0;
  for (const name of names) {
    const size = byteLength(name) + 3;
    if (used + size > maxBytes) break;
    kept.push(name);
    used += size;
  }
  const rest = names.length - kept.length;
  return kept.join(" · ") + (rest > 0 ? ` … (+${rest} more)` : "");
}

function lastSegment(path: string): string {
  const parts = path.split(" > ");
  return parts[parts.length - 1]!;
}

// ---------------------------------------------------------------- search

export interface SearchInput {
  queries: string[];
  source?: number;
  kind?: SourceKind;
  limit?: number;
}

export function searchTool(ctx: ToolContext, input: SearchInput): ToolReply {
  const queries = input.queries.map((q) => q.trim()).filter(Boolean);
  if (queries.length === 0) return { text: "Give at least one query.", isError: true };
  if (input.kind && !(SOURCE_KINDS as readonly string[]).includes(input.kind)) {
    return { text: `kind must be one of ${SOURCE_KINDS.join(", ")}`, isError: true };
  }
  const limit = Math.min(Math.max(input.limit ?? 3, 1), 10);
  const total = ctx.config.replyBytes * 2;
  const perQuery = Math.floor(total / queries.length);
  const snippetBytes = Math.max(200, Math.min(ctx.config.snippetBytes, Math.floor(perQuery / limit) - 80));

  const blocks = queries.map((query) => {
    const hits = ctx.store.search(query, { limit, sourceId: input.source, kinds: input.kind ? [input.kind] : undefined, snippetBytes });
    const body = hits.length ? fit(hits.map(formatHit), perQuery).join("\n\n") : "(no matches)";
    return queries.length > 1 ? `## ${query}\n${body}` : body;
  });

  let text = blocks.join("\n\n");
  if (ctx.store.stats().sources === 0) text = "Nothing is indexed in this project yet: execute, index and fetch add to it.";
  return { text };
}

function formatHit(hit: SearchHit): string {
  // Label plus the two innermost headings is enough to tell hits apart.
  const heading = hit.heading.split(" > ").slice(-2).join(" > ");
  const where = heading ? `${truncateBytes(hit.label, 80)} › ${heading}` : truncateBytes(hit.label, 120);
  return `[#${hit.sourceId} ${where} · chunk ${hit.seq}]\n${hit.snippet}`;
}

// ---------------------------------------------------------------- read

export interface ReadInput {
  /** Default: the newest source of this session. */
  source?: number;
  from?: number;
  maxBytes?: number;
}

export function readTool(ctx: ToolContext, input: ReadInput): ToolReply {
  // An agent that calls read before its schema is loaded often leaves the number out; it means the output it just saw.
  const source = input.source === undefined ? ctx.store.latestSource(ctx.sessionId) : ctx.store.getSource(input.source);
  if (!source) {
    const text = input.source === undefined ? "Nothing is stored for this project yet." : `There is no source #${input.source}; it may have expired or been purged.`;
    return { text, isError: true };
  }
  const from = input.from ?? 0;
  const page = ctx.store.readSource(source.id, { fromSeq: from, maxBytes: input.maxBytes ?? READ_DEFAULT_BYTES })!;
  const last = page.nextSeq === null ? source.chunkCount - 1 : page.nextSeq - 1;
  const header =
    `[source #${source.id} · ${source.kind} · ${source.label} · chunks ${from}–${last} of ${source.chunkCount}` +
    ` · ${humanBytes(byteLength(page.text))} of ${humanBytes(source.storedBytes)}]`;
  const more = page.nextSeq === null ? "" : `\n[continues: read(source: ${source.id}, from: ${page.nextSeq})]`;
  return { text: `${header}\n${page.text.replace(/\n$/, "")}${more}` };
}

// ---------------------------------------------------------------- fetch

export interface FetchInput {
  url: string;
  label?: string;
}

export async function fetchTool(ctx: ToolContext, input: FetchInput): Promise<ToolReply> {
  try {
    const page = await fetchPage(input.url, { allowPrivate: ctx.config.allowPrivateFetch });
    const result = ctx.store.index({
      kind: "url",
      label: input.label?.trim() || page.title || page.finalUrl,
      origin: page.finalUrl,
      content: page.text,
      format: page.format,
      sessionId: ctx.sessionId,
    });
    // A key in the URL is masked here as it is in the store.
    const what = `Fetched ${forAgent(page.finalUrl, ctx.config)}${page.title ? ` ("${forAgent(page.title, ctx.config)}")` : ""}`;
    const text = indexedSummary(ctx, what, result);
    ctx.store.recordSaving({ tool: "fetch", rawBytes: byteLength(page.text), contextBytes: byteLength(text), sessionId: ctx.sessionId });
    return { text };
  } catch (error) {
    return { text: forAgent(`Could not fetch ${input.url}: ${(error as Error).message}`, ctx.config), isError: true };
  }
}

// ---------------------------------------------------------------- stats

export async function statsTool(ctx: ToolContext): Promise<ToolReply> {
  const stats = ctx.store.stats(ctx.sessionId);
  const estimate = ctx.transcriptOf ? await sessionTokens(ctx.store, ctx.sessionId, ctx.transcriptOf) : null;
  const line = (name: string, s: { events: number; rawBytes: number; contextBytes: number; keptOutPercent: number }) =>
    s.events
      ? `${name}: ${s.keptOutPercent}% of ${humanBytes(s.rawBytes)} kept out of context over ${plural(s.events, "tool call")} (${humanBytes(s.contextBytes)} reached it).`
      : `${name}: nothing measured yet.`;
  const kinds = SOURCE_KINDS.filter((k) => stats.sourcesByKind[k]).map((k) => `${k} ${stats.sourcesByKind[k]}`);
  return {
    text: [
      line("This session", stats.sessionSavings!),
      ...(estimate ? tokenLines(estimate) : []),
      line("All sessions in this project", stats.savings),
      `Indexed: ${stats.sources} sources${kinds.length ? ` (${kinds.join(", ")})` : ""}, ${stats.chunks} chunks, ${humanBytes(stats.storedBytes)}; database ${humanBytes(stats.dbBytes)}.`,
      "Sizes are bytes unless they say tokens.",
    ].join("\n"),
  };
}

// ---------------------------------------------------------------- purge

export interface PurgeInput {
  scope: "source" | "session" | "expired";
  source?: number;
}

export function purgeTool(ctx: ToolContext, input: PurgeInput): ToolReply {
  let removed: number;
  if (input.scope === "source") {
    if (input.source === undefined) return { text: "scope source needs a source number.", isError: true };
    removed = ctx.store.purge({ sourceId: input.source });
  } else if (input.scope === "session") {
    removed = ctx.store.purge({ sessionId: ctx.sessionId });
  } else {
    removed = ctx.store.purge({ expired: true });
  }
  return { text: `Deleted ${removed} source${removed === 1 ? "" : "s"}. This cannot be undone.` };
}
