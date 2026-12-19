import { isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyCut, type LineCut } from "../hooks/wrap.ts";
import { loadConfig, SOURCE_KINDS, type SourceKind } from "../shared/config.ts";
import { logFailure } from "../shared/errorlog.ts";
import { chunkFormatFor, readTextFile } from "../shared/files.ts";
import { humanBytes, plural, truncateBytes } from "../shared/format.ts";
import { contuniumHome, findProjectRoot, projectDataDir } from "../shared/paths.ts";
import { outputSummary } from "../shared/summary.ts";
import { byteLength } from "../store/chunker.ts";
import { normalizeOutput } from "../store/normalize.ts";
import { ProjectStore, type SearchHit, type SourceRecord, type StoreStats } from "../store/store.ts";
import { sessionTokens, tokenLines } from "../usage/report.ts";
import { transcriptPath, type TokenEstimate } from "../usage/transcript.ts";
import { VERSION } from "../version.ts";
import { doctor, formatChecks } from "./doctor.ts";
import type { StdinText } from "./stdin.ts";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: (options?: { maxBytes?: number; stopOnSignal?: boolean }) => Promise<StdinText>;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Piped output kept in memory by `capture`; the rest is read and dropped. Same ceiling as `execute`. */
export const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;

class UsageError extends Error {
  override name = "UsageError";
}

const HELP = `contunium ${VERSION} — keeps large tool output out of your AI agent's context

Usage: contunium <command> [options]

Commands:
  index <file...>        Index files into this project's store
  index -                Index stdin (use --kind output for command output)
  capture                Pass short piped output through; index long output and
                         print a summary instead (cmd 2>&1 | contunium capture)
  search <query...>      Search everything indexed in this project
  sources                List indexed sources, newest first
  show <id>              Print the stored text of one source
  stats                  Show store size and how much output was kept out; with a
                         session, also in tokens from Claude Code's record of it
  purge                  Delete data: --expired | --source <id> | --session <id> | --all --yes
  where                  Show the project root and where its data lives
  doctor                 Check Node.js, the Claude Code plugin, its hook and MCP server,
                         the data folder and settings; changes nothing
  version                Print the version

Options:
  --project <dir>        Use this folder's project instead of the current one
  --label <text>         Name for stdin input (index -, capture)
  --head <n>, --tail <n> The agent's cut of the output (capture): applied to output
                         short enough to pass through; long output gets the summary
  --session <id>         Agent session: to file captured output under (capture),
                         to report on (stats; default $CLAUDE_CODE_SESSION_ID)
  --kind <kind>          output | text for stdin; filter for search/sources
  --limit <n>            Number of results (search: 5, sources: 20)
  --json                 Machine-readable output
  --exit-zero            doctor: exit 0 even when it finds a problem
  -h, --help             Show this help

Data lives in ${"$"}CONTUNIUM_HOME (default ~/.contunium), one database per project.`;

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  // Sits at the end of a pipe and must never lose what flows through it: handled on its own.
  if (argv[0] === "capture") return capture(argv.slice(1), io);
  try {
    return await dispatch(argv, io);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`contunium: ${message}\n`);
    if (error instanceof UsageError) io.stderr("Run `contunium help` for usage.\n");
    return error instanceof UsageError ? 2 : 1;
  }
}

async function dispatch(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        project: { type: "string" },
        label: { type: "string" },
        kind: { type: "string" },
        limit: { type: "string" },
        source: { type: "string" },
        session: { type: "string" },
        expired: { type: "boolean" },
        all: { type: "boolean" },
        yes: { type: "boolean" },
        json: { type: "boolean" },
        "exit-zero": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  const [command, ...args] = positionals;

  if (values.version || command === "version") {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (values.help || !command || command === "help") {
    io.stdout(`${HELP}\n`);
    return 0;
  }

  const home = contuniumHome(io.env);
  const projectRoot = findProjectRoot(resolve(io.cwd, values.project ?? "."));
  const openStore = () => ProjectStore.open({ projectRoot, home, config: loadConfig(home) });
  const withStore = <T>(work: (store: ProjectStore) => T): T => {
    const store = openStore();
    try {
      return work(store);
    } finally {
      store.close();
    }
  };
  const limit = parseLimit(values.limit);
  const kind = parseKind(values.kind);

  switch (command) {
    case "where": {
      const info = { projectRoot, dataDir: projectDataDir(projectRoot, home), home };
      io.stdout(values.json ? `${JSON.stringify(info, null, 2)}\n` : `project  ${info.projectRoot}\ndata     ${info.dataDir}\n`);
      return 0;
    }

    case "doctor": {
      const checks = await doctor({ cwd: io.cwd, env: io.env, home });
      const failed = checks.some((check) => check.status === "fail");
      io.stdout(values.json ? `${JSON.stringify({ version: VERSION, ok: !failed, checks }, null, 2)}\n` : formatChecks(checks));
      return failed && !values["exit-zero"] ? 1 : 0;
    }

    case "index": {
      if (args.length === 0) throw new UsageError("index needs at least one file, or - for stdin");
      if (args.includes("-")) {
        if (args.length > 1) throw new UsageError("index - reads stdin and takes no files");
        if (kind && kind !== "output" && kind !== "text") throw new UsageError("stdin can be indexed as --kind output or --kind text");
        const content = (await io.readStdin()).text;
        const result = withStore((store) =>
          store.index({ kind: kind ?? "text", label: values.label ?? "stdin", content }),
        );
        report(io, values.json, [{ input: "stdin", ...result }]);
        return 0;
      }
      if (values.label) throw new UsageError("--label is only for stdin; files are labelled by their path");
      const results = withStore((store) =>
        args.map((file) => {
          const path = resolve(io.cwd, file);
          const content = readTextFile(path);
          const inside = relative(projectRoot, path);
          const label = inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path;
          return { input: file, ...store.index({ kind: "file", label, origin: path, content, format: chunkFormatFor(path) }) };
        }),
      );
      report(io, values.json, results);
      return 0;
    }

    case "search": {
      const query = args.join(" ").trim();
      if (!query) throw new UsageError("search needs a query");
      const hits = withStore((store) => store.search(query, { limit: limit ?? 5, kinds: kind ? [kind] : undefined }));
      if (values.json) io.stdout(`${JSON.stringify(hits, null, 2)}\n`);
      else io.stdout(hits.length ? `${hits.map(formatHit).join("\n\n")}\n` : `No matches for "${query}".\n`);
      return 0;
    }

    case "sources": {
      const sources = withStore((store) => store.listSources({ limit: limit ?? 20, kind }));
      if (values.json) io.stdout(`${JSON.stringify(sources, null, 2)}\n`);
      else io.stdout(sources.length ? `${sources.map(formatSource).join("\n")}\n` : "Nothing indexed yet.\n");
      return 0;
    }

    case "show": {
      const id = parseId(args[0], "show needs a source id (see `contunium sources`)");
      const text = withStore((store) => store.readSource(id)?.text);
      if (text === undefined) throw new Error(`No source with id ${id}`);
      io.stdout(text.endsWith("\n") ? text : `${text}\n`);
      return 0;
    }

    case "stats": {
      // Run from Claude Code's Bash tool, the session is the one that runs it.
      const sessionId = values.session ?? (io.env.CLAUDE_CODE_SESSION_ID || undefined);
      const store = openStore();
      let stats: StoreStats;
      let estimate: TokenEstimate | null = null;
      try {
        stats = store.stats(sessionId);
        if (sessionId) estimate = await sessionTokens(store, sessionId, (id) => transcriptPath(id, io.env));
      } finally {
        store.close();
      }
      if (values.json) {
        const { sessionSavings, ...rest } = stats;
        const session = sessionId ? { session: { id: sessionId, savings: sessionSavings, tokens: estimate } } : {};
        io.stdout(`${JSON.stringify({ ...rest, ...session }, null, 2)}\n`);
        return 0;
      }
      const session = stats.sessionSavings;
      const kinds = SOURCE_KINDS.map((k) => `${k} ${stats.sourcesByKind[k]}`).join(", ");
      io.stdout(
        [
          `project   ${stats.projectRoot}`,
          `database  ${stats.dbPath} (${humanBytes(stats.dbBytes)})`,
          `indexed   ${stats.sources} sources (${kinds}), ${stats.chunks} chunks, ${humanBytes(stats.storedBytes)}`,
          stats.savings.events
            ? `kept out  ${stats.savings.keptOutPercent}% of ${humanBytes(stats.savings.rawBytes)} over ${plural(stats.savings.events, "tool call")}`
            : "kept out  nothing measured yet",
          ...(sessionId && session
            ? [
                `session   ${sessionId}: ${session.events ? `${session.keptOutPercent}% of ${humanBytes(session.rawBytes)} kept out over ${plural(session.events, "tool call")}` : "nothing measured yet"}`,
                ...(estimate ? tokenLines(estimate) : ["          Claude Code's record of this session was not found, so no token counts."]).map((line) => `          ${line.trimStart()}`),
              ]
            : []),
        ].join("\n") + "\n",
      );
      return 0;
    }

    case "purge": {
      const chosen = [values.expired, values.all, values.source !== undefined, values.session !== undefined].filter(Boolean).length;
      if (chosen !== 1) throw new UsageError("purge needs exactly one of --expired, --source <id>, --session <id>, --all");
      if (values.all && !values.yes) throw new UsageError("purge --all deletes every source of this project; add --yes to confirm");
      const removed = withStore((store) => {
        if (values.expired) return store.purge({ expired: true });
        if (values.all) return store.purge({ all: true });
        if (values.source !== undefined) return store.purge({ sourceId: parseId(values.source, "--source needs a number") });
        return store.purge({ sessionId: values.session! });
      });
      io.stdout(values.json ? `${JSON.stringify({ removed })}\n` : `Deleted ${removed} source${removed === 1 ? "" : "s"}.\n`);
      return 0;
    }

    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

const CUT_NOTES: Record<NonNullable<StdinText["cut"]>, string> = {
  size: `first ${humanBytes(MAX_CAPTURE_BYTES)} only`,
  signal: "until it was stopped",
};

/**
 * `contunium capture`: the end of the pipe the Claude Code hook builds around
 * a test, build or lint command. Short output passes through unchanged; long
 * output is indexed and a summary is printed in its place. Whatever goes
 * wrong, the output itself still gets through, and capture exits 0 so the
 * command's own exit status (carried by pipefail) is what the agent sees.
 * With `--head n` or `--tail n` (the agent's own `| tail -150`) output that
 * passes through is cut as the agent asked; the summary replaces the cut.
 */
async function capture(argv: string[], io: CliIO): Promise<number> {
  // Read first, even with bad arguments: stopping early would kill the command with SIGPIPE.
  const input = await io.readStdin({ maxBytes: MAX_CAPTURE_BYTES, stopOnSignal: true });
  const home = contuniumHome(io.env);
  let cut: LineCut | undefined;
  try {
    const { values } = parseArgs({
      args: argv,
      strict: true,
      options: { project: { type: "string" }, session: { type: "string" }, label: { type: "string" }, head: { type: "string" }, tail: { type: "string" } },
    });
    cut = lineCut(values.head, values.tail);
    const config = loadConfig(home);
    const text = normalizeOutput(input.text);
    if (byteLength(text) <= config.inlineOutputBytes) {
      io.stdout(cut ? applyCut(input.text, cut) : input.text);
      return 0;
    }
    const label = values.label?.trim() || "piped output";
    const store = ProjectStore.open({ projectRoot: findProjectRoot(resolve(io.cwd, values.project ?? ".")), home, config });
    let summary: string;
    try {
      const indexed = store.index({
        kind: "output",
        label: truncateBytes(label, 100),
        origin: `bash: ${truncateBytes(label, 200)}`,
        content: text,
        sessionId: values.session || undefined,
      });
      summary = outputSummary({
        text,
        sourceId: indexed.sourceId,
        redactions: indexed.redactions,
        budget: config.replyBytes,
        note: [input.cut ? CUT_NOTES[input.cut] : undefined, cut ? `in place of its ${cut.end === "head" ? "first" : "last"} ${cut.lines}` : undefined].filter(Boolean).join(", ") || undefined,
        command: label,
        config,
      });
    } finally {
      store.close();
    }
    io.stdout(`${summary}\n`);
    return 0;
  } catch (error) {
    logFailure(home, "capture", error);
    io.stdout(cut ? applyCut(input.text, cut) : input.text);
    return 0;
  }
}

/** `--head 200` or `--tail 150`: a positive line count, one of the two. */
function lineCut(head: string | undefined, tail: string | undefined): LineCut | undefined {
  if (head === undefined && tail === undefined) return undefined;
  const lines = Number(head ?? tail);
  if ((head !== undefined && tail !== undefined) || !Number.isInteger(lines) || lines < 1) throw new Error("--head or --tail takes one line count");
  return { end: head !== undefined ? "head" : "tail", lines };
}

function report(io: CliIO, json: boolean | undefined, results: Array<{ input: string; sourceId: number; chunks: number; storedBytes: number; redactions: number; reused: boolean; replaced: number }>): void {
  if (json) {
    io.stdout(`${JSON.stringify(results, null, 2)}\n`);
    return;
  }
  for (const r of results) {
    const notes = [
      r.reused ? "unchanged, kept" : `${r.chunks} chunk${r.chunks === 1 ? "" : "s"}`,
      humanBytes(r.storedBytes),
      r.redactions ? `${r.redactions} secret${r.redactions === 1 ? "" : "s"} masked` : "",
      r.replaced ? "replaced older copy" : "",
    ].filter(Boolean);
    io.stdout(`#${r.sourceId} ${r.input}: ${notes.join(", ")}\n`);
  }
}

function formatHit(hit: SearchHit, index: number): string {
  const where = hit.heading ? `${hit.label} › ${hit.heading}` : hit.label;
  const body = hit.snippet
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  return `[${index + 1}] ${where}  (${hit.kind} #${hit.sourceId}, chunk ${hit.seq})\n${body}`;
}

function formatSource(source: SourceRecord): string {
  const when = new Date(source.updatedAt).toISOString().replace("T", " ").slice(0, 16);
  return `#${String(source.id).padEnd(5)} ${source.kind.padEnd(6)} ${when}  ${humanBytes(source.storedBytes).padStart(8)}  ${source.label}`;
}

function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError("--limit needs a whole number, 1 or more");
  return n;
}

function parseKind(value: string | undefined): SourceKind | undefined {
  if (value === undefined) return undefined;
  if (!(SOURCE_KINDS as readonly string[]).includes(value)) throw new UsageError(`--kind must be one of ${SOURCE_KINDS.join(", ")}`);
  return value as SourceKind;
}

function parseId(value: string | undefined, message: string): number {
  const n = Number(value);
  if (value === undefined || !Number.isInteger(n) || n < 1) throw new UsageError(message);
  return n;
}
