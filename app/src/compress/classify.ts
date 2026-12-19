import { basename } from "node:path";
import { strippedCommand, subcommands } from "../permissions/rules.ts";

/**
 * What printed a long output, as far as shortening it goes. Each kind but
 * "unknown" gets a compressor that knows its format; "unknown" output is
 * left as it is: indexed, and excerpted for the agent.
 */
export type OutputKind = "vitest" | "jest" | "tsc" | "eslint" | "install" | "log" | "unknown";

type ToolKind = Exclude<OutputKind, "log" | "unknown">;

/**
 * Decides the kind from the output's own marks: a tool's header, summary
 * and result lines. The command only helps: a kind it names needs a single
 * mark instead of a decisive one, and wins a tie. A command alone decides
 * nothing (`tsc --showConfig` prints JSON, `pnpm test` may run anything), so
 * output whose format is not recognized stays "unknown".
 *
 * Expects normalized text (`normalizeOutput`): no ANSI codes, no `\r` redraws.
 */
export function classifyOutput(text: string, command = ""): OutputKind {
  const lines = sampleLines(text);
  const hints = commandHints(command);

  let best: ToolKind | null = null;
  let bestScore = 0;
  for (const kind of TOOL_ORDER) {
    const score = scoreOf(MARKS[kind], lines);
    if (score < DECISIVE && !(score > 0 && hints.has(kind))) continue;
    if (score > bestScore || (score === bestScore && hints.has(kind) && !hints.has(best!))) {
      best = kind;
      bestScore = score;
    }
  }
  if (best) return best;
  return looksLikeLog(lines, hints.has("log")) ? "log" : "unknown";
}

// ---------------------------------------------------------------- marks in the output

interface Mark {
  pattern: RegExp;
  weight: number;
  /** How many matching lines count; 1 unless the mark is a line that repeats. */
  max?: number;
}

/** A score that decides the kind without help from the command. */
const DECISIVE = 3;

/** Ties go to the earlier kind. Test runners come first: their output often holds compiler errors too. */
const TOOL_ORDER: ToolKind[] = ["vitest", "jest", "tsc", "eslint", "install"];

const MARKS: Record<ToolKind, Mark[]> = {
  vitest: [
    { pattern: /^\s*RUN\s+v\d+\.\d+\.\d+\s/, weight: 3 }, // " RUN  v5.1.2 /home/dev/app"
    { pattern: /^\s*Test Files\s+\d+ (?:failed|passed|skipped)\b.*\(\d+\)$/, weight: 3 },
    { pattern: /^\s*Tests\s+\d+ (?:failed|passed|skipped|todo)\b.*\(\d+\)$/, weight: 2 },
    { pattern: /⎯{2,} (?:Failed Tests|Failed Suites|Unhandled Errors?|Unhandled Rejection) \d+ ⎯/, weight: 3 },
    { pattern: /^\s*[✓❯×↓] \S+ \(\d+ tests?\b/, weight: 1, max: 3 }, // " ✓ test/a.test.ts (8 tests) 3ms"
    { pattern: /^\s*FAIL\s+\S+ > /, weight: 1, max: 2 },
    { pattern: /^\s*Start at\s+\d\d:\d\d:\d\d$/, weight: 1 },
    { pattern: /^\s*Duration\s+\d+(?:\.\d+)?m?s\b/, weight: 1 },
  ],
  jest: [
    { pattern: /^Test Suites: (?:\d+ \w+, )*\d+ total$/, weight: 3 },
    { pattern: /^Tests:\s+(?:\d+ \w+, )*\d+ total$/, weight: 3 },
    { pattern: /^Snapshots:\s+(?:\d+ \w+, )*\d+ total$/, weight: 2 },
    { pattern: /^Ran all test suites\b/, weight: 2 },
    { pattern: /^\s+● Test suite failed to run$/, weight: 2 },
    { pattern: /^\s+● .+ › /, weight: 1, max: 3 }, // "  ● refund › partial refund keeps the rest paid"
    { pattern: /^(?:PASS|FAIL) {1,2}\S+(?: \(\d+(?:\.\d+)? m?s\))?$/, weight: 1, max: 3 },
  ],
  tsc: [
    // "a.ts(4,9): error TS2322: …", "a.ts:4:9 - error TS2322: …", and errors with no file: "error TS5058: …"
    { pattern: /^\s*(?:\S+(?:\(\d+,\d+\):|:\d+:\d+ -) )?error TS\d{4,5}: /, weight: 3 },
    { pattern: /^(?:\[?\d\d:\d\d:\d\d(?: [AP]M)?\]? - )?Found \d+ errors?\b/, weight: 2 },
    { pattern: /^Errors\s+Files$/, weight: 1 },
  ],
  eslint: [
    { pattern: /^✖ \d+ problems? \(\d+ errors?, \d+ warnings?\)$/, weight: 3 },
    { pattern: /^\s+\d+ errors? and \d+ warnings? potentially fixable with the `--fix` option\.$/, weight: 2 },
    { pattern: /^\s+\d+:\d+\s+(?:error|warning)\s{2,}\S/, weight: 1, max: 3 }, // "  4:10  error  Expected '==='  eqeqeq"
    { pattern: /^Oops! Something went wrong! :\($/, weight: 2 },
    { pattern: /^ESLint: \d+\.\d+\.\d+$/, weight: 2 },
  ],
  install: [
    // npm
    { pattern: /^added \d+ packages?\b.* in \d/, weight: 3 },
    { pattern: /^(?:up to date|removed \d+ packages?|changed \d+ packages?), audited \d+ packages? in \d/, weight: 3 },
    { pattern: /^\d+ packages? (?:is|are) looking for funding$/, weight: 2 },
    { pattern: /^found \d+ vulnerabilities$/, weight: 2 },
    { pattern: /^\d+ (?:low|moderate|high|critical) severity vulnerabilit/, weight: 1 },
    { pattern: /^npm (?:warn|WARN) deprecated /, weight: 1, max: 2 },
    { pattern: /^npm (?:error|ERR!) code E(?!LIFECYCLE$)[A-Z0-9]+$/, weight: 2 }, // E404, ERESOLVE; not a failed script
    // node-gyp building a native addon, alone or as a dependency's install script under npm or pnpm
    { pattern: /^(?:npm (?:error|ERR!) |\S*node_modules\/\S+ (?:pre|post)?install: )?gyp info it worked if it ends with ok$/, weight: 3 },
    { pattern: /^(?:npm (?:error|ERR!) |\S*node_modules\/\S+ (?:pre|post)?install: )?gyp ERR! (?:build|configure) error\b/, weight: 2 },
    // pnpm
    { pattern: /^Progress: resolved \d+, reused \d+, downloaded \d+, added \d+/, weight: 3 },
    { pattern: /^Packages: [+-]\d+/, weight: 3 },
    { pattern: /^Lockfile is up to date, resolution step is skipped$/, weight: 3 },
    { pattern: /^Done in [\d.]+m?s using pnpm v/, weight: 2 },
    { pattern: /ERR_PNPM_(?!RECURSIVE_)[A-Z_]+/, weight: 2 }, // not a failed `pnpm -r run`
    { pattern: /^(?:dev|optional|peer)?[dD]ependencies:$/, weight: 1 },
    { pattern: /^[+-] \S+ \d+\.\d+\.\d+/, weight: 1, max: 2 },
    // yarn
    { pattern: /^\[\d+\/\d+\] (?:Resolving|Fetching|Linking|Building|Validating|Auditing) /, weight: 3 },
    { pattern: /^success (?:Saved lockfile|Already up-to-date)\.?$/, weight: 2 },
    { pattern: /^➤ YN\d{4}: /, weight: 1, max: 3 },
    // bun
    { pattern: /^bun (?:install|add|remove|update) v\d+\.\d+/, weight: 3 },
    { pattern: /^\d+ packages? installed \[/, weight: 3 },
  ],
};

function scoreOf(marks: Mark[], lines: string[]): number {
  let score = 0;
  for (const mark of marks) {
    const max = mark.max ?? 1;
    let count = 0;
    for (const line of lines) {
      if (mark.pattern.test(line) && ++count >= max) break;
    }
    score += mark.weight * count;
  }
  return score;
}

// ---------------------------------------------------------------- logs

/** Line starts that make a line a log record: a timestamp, a level, or a structured record. */
const LOG_LINE = [
  /^\[?\d{4}[-/]\d\d[-/]\d\d[T ]\d\d:\d\d:\d\d/, // ISO 8601, Go's log package
  /^\[?\d\d:\d\d:\d\d(?:[.,]\d+)?\]?\s/,
  /^\[?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d\d:\d\d:\d\d\s/, // syslog
  /^\S+ \S+ \S+ \[\d\d\/\w{3}\/\d{4}:\d\d:\d\d:\d\d [+-]\d{4}\] "/, // web server access log
  /^\[?(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|SEVERE|FATAL|CRITICAL)\]?(?::|\s)/,
  /^[DIWEF], \[\d{4}-\d\d-\d\dT/, // Ruby's Logger
  /^[IWEF]\d{4} \d\d:\d\d:\d\d/, // klog
  /^\{"(?:level|lvl|severity|time|timestamp|ts|@timestamp|msg|message)"\s*:/, // JSON lines
  /^(?:time|ts|level|lvl)=\S/, // logfmt
  /^\d+:[XCSM] \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d\.\d+ [.*#-] /, // Redis
];
/** `docker compose logs` puts the service name before each line. */
export const SERVICE_PREFIX = /^[\w.-]+\s*\|(?: |$)/;

/** The line, after any service prefix, starts a log record. */
export function logRecordLine(line: string): boolean {
  return LOG_LINE.some((pattern) => pattern.test(line));
}

/**
 * Most lines are log records. Stack traces and wrapped messages are not, so
 * the share asked for is under half. A command that prints logs lowers it.
 */
function looksLikeLog(lines: string[], hinted: boolean): boolean {
  let records = 0;
  let nonEmpty = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    nonEmpty++;
    if (logRecordLine(line.replace(SERVICE_PREFIX, ""))) records++;
  }
  if (!nonEmpty) return false;
  const share = records / nonEmpty;
  return hinted ? records >= 5 && share >= 0.2 : records >= 20 && share >= 0.4;
}

// ---------------------------------------------------------------- the command

const TOOLS = new Map<string, ToolKind>([
  ["vitest", "vitest"],
  ["jest", "jest"],
  ["tsc", "tsc"],
  ["vue-tsc", "tsc"],
  ["eslint", "eslint"],
]);
/** Subcommands that install, update or remove packages. Bare `yarn` installs too. */
const INSTALLS = new Map<string, RegExp>([
  ["npm", /^(?:install|i|in|isntall|add|ci|clean-install|install-clean|update|up|upgrade|uninstall|remove|rm|un)$/],
  ["pnpm", /^(?:install|i|add|update|up|upgrade|remove|rm|un|uninstall)$/],
  ["yarn", /^(?:install|add|upgrade|up|remove)$/],
  ["bun", /^(?:install|i|add|a|remove|rm|update)$/],
]);
const RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** `<runner> <word> <tool>` runs the tool: `pnpm exec vitest`, `npm x jest`, `yarn dlx eslint`. */
const RUN_VIA = new Set(["exec", "x", "dlx"]);
const LOG_COMMAND = /^(?:(?:docker|podman) (?:compose |container )?logs|docker-compose logs|kubectl logs|journalctl|heroku logs)\b/;
/** A file argument such as `server.log` or `logs/app.log.1`; not `console.log(…)` in a script. */
const LOG_FILE = /(?:^|\s)['"]?[^\s'"()]*\.log(?:\.\d+)?['"]?(?:\s|$)/;

/** The kinds the command's parts point to: any part of `cd app && pnpm install && pnpm test`. */
function commandHints(command: string): Set<ToolKind | "log"> {
  const hints = new Set<ToolKind | "log">();
  if (!command.trim()) return hints;
  for (const part of subcommands(command)) {
    const bare = strippedCommand(part);
    if (LOG_COMMAND.test(bare) || LOG_FILE.test(bare)) hints.add("log");
    const kind = toolOf(bare.split(/\s+/).map(unquote));
    if (kind) hints.add(kind);
  }
  return hints;
}

function toolOf(words: string[]): ToolKind | null {
  let rest = words;
  if (["npx", "bunx", "pnpx"].includes(rest[0] ?? "")) rest = rest.slice(1).filter((word) => !word.startsWith("-"));
  else if (RUNNERS.has(rest[0] ?? "") && RUN_VIA.has(rest[1] ?? "")) rest = rest.slice(2).filter((word) => !word.startsWith("-"));
  const [first = "", second] = rest;
  const name = basename(first);

  const tool = TOOLS.get(name);
  if (tool) return tool;
  if (RUNNERS.has(name) && second !== undefined && TOOLS.has(second)) return TOOLS.get(second)!; // pnpm vitest
  const installs = INSTALLS.get(name);
  if (installs) {
    const action = actionOf(rest.slice(1));
    if (action === undefined ? name === "yarn" : installs.test(action)) return "install";
  }
  return null;
}

/** Options of npm, pnpm and yarn that take a value before the subcommand: `pnpm -C app install`. */
const VALUE_OPTIONS = new Set(["-C", "--dir", "--prefix", "--cwd", "--filter", "-F", "--workspace"]);

/** The first word that is neither an option nor an option's value. */
function actionOf(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (VALUE_OPTIONS.has(args[i]!)) i++;
    else if (!args[i]!.startsWith("-")) return args[i];
  }
  return undefined;
}

function unquote(word: string): string {
  return word.replace(/^(['"])(.*)\1$/, "$2");
}

// ---------------------------------------------------------------- reading a sample

/** Characters read from each end of a long output; marks sit in the header and the summary. */
const SAMPLE_CHARS = 128 * 1024;
/** Characters of a line that patterns see: marks are near the start, and minified lines are huge. */
const LINE_CHARS = 400;

function sampleLines(text: string): string[] {
  const clip = (line: string) => (line.length > LINE_CHARS ? line.slice(0, LINE_CHARS) : line);
  if (text.length <= 2 * SAMPLE_CHARS) return text.split("\n").map(clip);
  const head = text.slice(0, SAMPLE_CHARS).split("\n");
  head.pop(); // cut mid-line
  const tail = text.slice(-SAMPLE_CHARS).split("\n");
  tail.shift();
  return [...head, ...tail].map(clip);
}
