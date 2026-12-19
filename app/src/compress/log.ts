import { byteLength } from "../store/chunker.ts";
import { layout } from "./assemble.ts";
import { Builder, plural, Rank, type Marker } from "./builder.ts";
import { logRecordLine, SERVICE_PREFIX } from "./classify.ts";

// A log, from a file or `docker compose logs`, `kubectl logs`, `journalctl`:
//
//   2026-12-17 02:06:58,138 ERROR [orders] charge failed for order 4033   a record: a line that
//   Traceback (most recent call last):                                     starts with a time or
//     File "/home/dev/app/worker.py", line 44, in <module>                 a level, and the lines
//       charge(order)                                                      after it that do not
//   PaymentError: card_declined for order 4033
//   2026-12-17 02:06:58,143 INFO [orders] processed order 4034 in 87ms
//
// Records that differ only in numbers and ids are of one kind. The view
// shows each kind once, where it first came, followed by a count of the
// others and the spread of the numbers that differ ("… 28 more like it
// (30 in all; took 1012–1987ms), the last at …"): first the errors, then the
// warnings, the other records of errors, the kinds that repeat, the rest.
// Stack frames inside libraries (node_modules, the JDK, site-packages, Go's
// own packages) are counted, not shown, and named when they take more than a
// line each. The last few records are always shown. Kinds left out are
// counted at the end, so every record is shown or counted. The first line
// counts the records by level, as the log names them, and says so when every
// error is in the view: what an agent would otherwise count with grep. For a
// file, each line can start with its line number in it ("45: …").

type Level = "error" | "warning" | "other";

export interface LogRecord {
  /** The service in a `docker compose logs` prefix ("api-1  | "), or "". */
  service: string;
  /** As in the output, prefixes included. */
  lines: string[];
  /** Each line's number in the text, from 1. */
  numbers: number[];
  /** The first line without the prefix. */
  head: string;
  level: Level;
  /** The level as the log writes it ("ERROR", "WARN", "HTTP 5xx"), for the count of records by level. */
  name: string;
}

type Item = { record: LogRecord } | { line: string; number: number };

/** PostgreSQL's lines that belong to the record before them: "… [85] STATEMENT:  SELECT …". */
const CONTINUED = /^.{0,60}?\] (?:DETAIL|HINT|STATEMENT|CONTEXT|QUERY|LOCATION): {2}/;
/** A crash printed with no time: Python, Go, Java, Rust, Node ("node:fs:483", "file:///…/server.mjs:49"). */
const CRASH = /^(?:Traceback \(most recent call last\):|panic: |fatal error: |Exception in thread "|thread '[^']*' panicked at |(?:node:[\w/]+|file:\/\/\S+|\/\S+\.[cm]?[jt]s):\d+$)/;

const ACCESS = /^\S+ \S+ \S+ \[[^\]]+\] "([^"]*)" (\d{3}) /;
const REDIS = /^\d+:[XCSM] \d\d [A-Z][a-z]{2} \d{4} [\d:.]+ ([.*#-]) /;
/** klog ("E1217 02:07:00.281") and Ruby's Logger ("E, [2026-…"). */
const LETTER = /^([DIWEF])(?:\d{4} |, \[)/;
const FIELD = /(?:^|[\s{,])"?(?:level|lvl|severity|levelname)"?\s*[=:]\s*"?(\w+)/i;
const WORD = /(?:^|[\s[(|])(TRACE|DEBUG|FINEST|FINER|FINE|CONFIG|INFO|NOTICE|LOG|WARN|WARNING|ERROR|ERR|SEVERE|FATAL|CRITICAL|CRIT|PANIC|ALERT|EMERG)(?=[\s\]|):]|$)/;
const ERRORS = new Set(["ERROR", "ERR", "SEVERE", "FATAL", "CRITICAL", "CRIT", "PANIC", "ALERT", "EMERG", "EMERGENCY"]);
const WARNINGS = new Set(["WARN", "WARNING"]);
const LETTER_NAMES: Record<string, string> = { D: "DEBUG", I: "INFO", W: "WARNING", E: "ERROR", F: "FATAL" };
const REDIS_NAMES: Record<string, string> = { ".": "DEBUG", "-": "VERBOSE", "*": "NOTICE", "#": "WARNING" };
/** pino's and bunyan's numbers. */
const NUMBER_NAMES: Record<string, string> = { "10": "TRACE", "20": "DEBUG", "30": "INFO", "40": "WARN", "50": "ERROR", "60": "FATAL" };
const CRASH_NAME = "crash printed without a time";
/** More level names than this, and the first line counts errors, warnings and others. */
const NAMES = 8;

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b(?:0x[0-9a-f]+|(?=[0-9a-f]*\d)[0-9a-f]{6,})\b/gi;

const TIMES: RegExp[] = [
  /^\[?(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d| UTC)?)/,
  /^\S+ \S+ \S+ \[([^\]]+)\]/,
  /^\d+:[XCSM] (\d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d\.\d+)/,
  /^\[?((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d\d:\d\d:\d\d)/,
  /^[IWEF](\d{4} \d\d:\d\d:\d\d\.\d+)/,
  /^[DIWEF], \[(\S+)/,
  /^\[?(\d\d:\d\d:\d\d(?:[.,]\d+)?)/,
  /\b(?:time|ts|timestamp)="?([^\s"]+)/,
  /"(?:time|timestamp|ts|@timestamp)"\s*:\s*"([^"]+)"/,
  /"(?:time|timestamp|ts)"\s*:\s*(\d{10,13})\b/,
];

/** A frame inside Node, node_modules, the JDK and common JVM and .NET libraries, or a gem. */
const LIBRARY_AT =
  /^\s+(?:at (?:.*(?:\bnode:|node_modules[/\\]|\(<anonymous>\)$|\(internal\/|<anonymous>$)|(?:[\w.-]*(?:@[\w.-]+)?\/{1,2})?(?:java|javax|jdk|sun|com\.sun|kotlin|kotlinx|scala|groovy|org\.springframework|org\.apache|org\.hibernate|org\.junit|org\.eclipse|io\.netty|io\.undertow|io\.micronaut|io\.quarkus|io\.grpc|reactor|com\.fasterxml|com\.google|okhttp3|retrofit2|System|Microsoft)\.)|(?:from )?\S*\/gems\/\S+:\d+:in )/;
const PYTHON_FILE = /^(\s+)File "([^"]+)", line \d+/;
const PYTHON_LIBRARY = /site-packages|dist-packages|[/\\]lib[/\\]python\d|<frozen /i;
const GO_PLACE = /^\t(\S+\.go):\d+/;
const GO_LIBRARY = /\/(?:go|libexec)\/src\/|\/pkg\/mod\//;

/** A record's lines past this many, library frames aside, are counted. */
const RECORD_LINES = 30;
/** The last records shown always: at most this many, in at most an eighth of the budget. */
const TAIL = 3;

/** `lineNumbers`: each line starts with its number in `text` ("45: …"), for a file the agent can read by line. */
export function compressLog(text: string, budget: number, lineNumbers = false): string | null {
  const items = parseLog(text);
  const records = items.filter((item): item is { record: LogRecord } => "record" in item).map((item) => item.record);
  if (records.length < 3) return null;

  const view = new LogView(budget, lineNumbers);
  // The tally says what is all there: a record of each kind, every error. Agents grepped the log for both. The layout
  // makes room for the longest claim; a shorter one, or none, takes its place when the view holds less.
  const tally = tallyLine(records);
  const errors = records.filter((record) => record.level === "error").length;
  const claim = (everyKind: boolean, everyError: boolean) => `${tally}${told(errors, everyKind, everyError)}`;
  view.add(view.piece(Rank.Always), [claim(true, true)]);
  const tail = lastRecords(records, budget, (record) => byteLength(view.lines(record).join("\n")) + 1);
  const tailPiece = view.piece(Rank.Always);
  const kinds = new Map<string, Kind>();
  for (const item of items) {
    if ("line" in item) {
      view.other(view.show(item.line, item.number));
      continue;
    }
    const record = item.record;
    const key = kindOf(record);
    const kind = kinds.get(key);
    if (tail.has(record)) {
      view.add(tailPiece, view.lines(record));
      // Counted with its kind too: "195 in all" saves adding up the fold and the end.
      if (kind) kind.saw(record);
      continue;
    }
    if (kind) {
      view.add(kind.repeats, [view.repeat(record, kind.body)]);
      kind.more++;
      kind.saw(record);
      continue;
    }
    const first = view.record(record);
    const repeats = view.piece(REPEATS[record.level], { needs: first });
    const fold = view.add(repeats, [], { marker: foldMarker(kinds.size, 0, 0, "") });
    kinds.set(key, new Kind(record, first, repeats, fold));
  }
  view.finish();

  let id = 0;
  for (const kind of kinds.values()) {
    kind.fold.marker = foldMarker(id++, kind.more, kind.total, kind.spread(), kind.lastTime, lineNumbers ? kind.lastLine : undefined);
    // The kinds most of the log is made of go in first: between Details and Frames, by how often they came.
    if (kind.level === "other") view.pieces[kind.first]!.rank = kind.more ? Rank.Details + 1 / (kind.more + 1) : Rank.Frames;
  }

  /** Every error record in the view: each kind's first, and the others of the kind, the last records of the log aside. */
  const allErrors = (shown: boolean[]) => [...kinds.values()].every((kind) => kind.level !== "error" || (shown[kind.first] && (!kind.more || shown[kind.repeats])));
  const tell = (text: string, shown: boolean[]) => text.replace(claim(true, true), claim(!hidden(kinds, shown).kinds, allErrors(shown)));

  const full = layout(view.segments, view.pieces, budget);
  if (!hidden(kinds, full.shown).kinds) return tell(full.text, full.shown);
  // Room for the count of kinds left out, as long as it can get.
  const room = byteLength(hiddenLine({ kinds: kinds.size, error: records.length, warning: records.length, other: records.length })) + 1;
  const shorter = layout(view.segments, view.pieces, budget - room);
  return `${tell(shorter.text, shorter.shown)}\n${hiddenLine(hidden(kinds, shorter.shown))}`;
}

class Kind {
  readonly level: Level;
  readonly first: number;
  readonly repeats: number;
  readonly fold: { marker?: Marker };
  /** The lines under the first record's first line. */
  readonly body: string[];
  /** Records of the kind after the first, the last records of the log aside. */
  more = 0;
  /** Records of the kind, the last records of the log included. */
  total = 1;
  lastTime?: string;
  lastLine: number;
  /** The numbers of the first line, its time aside, and their values in each record of the kind; null when they do not line up. */
  private readonly slots: Slot[] | null;
  private values: string[][] | null;

  constructor(record: LogRecord, first: number, repeats: number, fold: { marker?: Marker }) {
    this.level = record.level;
    this.first = first;
    this.repeats = repeats;
    this.fold = fold;
    this.body = bodyOf(record);
    this.lastTime = timeOf(record.head);
    this.lastLine = record.numbers[0]!;
    this.slots = numbersOf(record.head);
    this.values = this.slots?.map((slot) => [slot.value]) ?? null;
  }

  saw(record: LogRecord): void {
    this.total++;
    this.lastTime = timeOf(record.head) ?? this.lastTime;
    this.lastLine = record.numbers[0]!;
    const values = numbersOf(record.head);
    if (!values || values.length !== this.values?.length) this.values = null;
    else values.forEach((slot, i) => this.values![i]!.push(slot.value));
  }

  /**
   * The numbers that differ between the records of the kind, each after the word before it: "took 1012–1987ms",
   * "order 4000–4199 but not 4033, 4070". What an agent would otherwise work out with grep and sort.
   */
  spread(): string {
    if (!this.slots || !this.values || this.total < 2) return "";
    const parts: string[] = [];
    this.slots.forEach((slot, i) => {
      const values = this.values![i]!;
      if (!slot.word || values.every((value) => value === values[0])) return;
      const numbers = values.map(Number).sort((a, b) => a - b);
      const low = numbers[0]!;
      const high = numbers.at(-1)!;
      const text = (n: number) => values.find((value) => Number(value) === n)!;
      let part = `${slot.word}${slot.equals ? "=" : " "}${text(low)}–${text(high)}${slot.unit}`;
      if (numbers.every(Number.isInteger) && new Set(numbers).size === numbers.length && numbers.length >= MISSING_FROM) {
        const missing = high - low + 1 - numbers.length;
        if (missing >= 1 && missing <= MISSING) {
          const have = new Set(numbers);
          const gaps: number[] = [];
          for (let n = low; n <= high; n++) if (!have.has(n)) gaps.push(n);
          part += ` but not ${gaps.join(", ")}`;
        }
      }
      parts.push(part);
    });
    const text = parts.slice(0, SLOTS).join("; ");
    return text.length <= SPREAD ? text : "";
  }
}

/** A number in a record's first line: the word before it and the unit after it, the same in every record of the kind. */
interface Slot {
  value: string;
  word: string;
  /** "ms=96": the range keeps the form, "ms=10–99". */
  equals: boolean;
  unit: string;
}

/** At most this many numbers are spread, in at most this many characters. */
const SLOTS = 3;
const SPREAD = 160;
/** Numbers that run from one to another, each once, with at most this many missing, name those missing: ids, mostly. */
const MISSING = 5;
const MISSING_FROM = 10;
/** A number; with more than one dot it is an address or a version. */
const NUMBER = /\d+(?:\.\d+)*/g;
/** The word before a number, apart from it: "order 4000", "ms=96"; not "RedisJSON_V1" nor "user42", which are names. */
const WORD_BEFORE = /([A-Za-z_]\w*)([^\w\n]{1,2})$/;
/** "96ms", "3.2 ms"; not the next field's name ("4000 ms=96"). */
const UNIT_AFTER = /^(?:[A-Za-zµ]{1,3}\b|%| (?:ms|us|µs|ns|s|sec|secs|seconds|[KMGT]i?B|bytes)\b)(?![=:])/;

/** The numbers in a record's first line, its time, ids and addresses aside; null for an access log, whose kinds are by path. */
function numbersOf(head: string): Slot[] | null {
  if (ACCESS.test(head)) return null;
  const time = timeSpan(head);
  const blank = (match: string) => " ".repeat(match.length);
  const text = head.replace(UUID, blank).replace(HEX, (match) => (/[a-f]|^0x/i.test(match) ? blank(match) : match));
  const slots: Slot[] = [];
  for (const match of text.matchAll(NUMBER)) {
    const start = match.index;
    const end = start + match[0].length;
    if (time && start < time[1] && end > time[0]) continue;
    const value = match[0];
    const after = text.slice(end, end + 9);
    const dotted = value.split(".").length > 2;
    const before = dotted ? null : WORD_BEFORE.exec(text.slice(Math.max(time?.[1] ?? 0, start - 30), start));
    slots.push({ value, word: before?.[1] ?? "", equals: before?.[2] === "=", unit: UNIT_AFTER.exec(after)?.[0] ?? "" });
  }
  return slots;
}

/** Where a record's time is in its first line. */
function timeSpan(head: string): [number, number] | undefined {
  for (const pattern of TIMES) {
    const match = pattern.exec(head);
    if (!match) continue;
    const start = match.index + match[0].indexOf(match[1]!);
    return [start, start + match[1]!.length];
  }
  return undefined;
}

/** Where a kind's first record goes in; other kinds get theirs when all are read: the most repeated first. */
const FIRST: Record<Level, Rank> = { error: Rank.Names, warning: Rank.Shared, other: Rank.Details };
const REPEATS: Record<Level, Rank> = { error: Rank.Essentials, warning: Rank.Frames, other: Rank.Rest };

class LogView extends Builder {
  private readonly width: number;
  private readonly numbered: boolean;

  constructor(budget: number, numbered: boolean) {
    super();
    this.width = Math.max(200, Math.floor(budget / 8));
    this.numbered = numbered;
  }

  /** A line longer than an eighth of the budget is cut. */
  clip = (line: string): string => (line.length <= this.width ? line : `${line.slice(0, this.width)} … [${line.length - this.width} more characters]`);

  /** A line of the log as the view shows it: clipped, after its number when the view gives them. */
  show(line: string, number: number | undefined): string {
    return this.numbered && number !== undefined ? `${number}: ${this.clip(line)}` : this.clip(line);
  }

  lines(record: LogRecord): string[] {
    return record.lines.map((line, i) => this.show(line, record.numbers[i]));
  }

  /**
   * A later record of a kind: its first line. What its other lines have that the first record's do not is said when it
   * is short ("apart from 4070"): "apart from numbers and ids" alone read to agents as ids hidden, and they read the log.
   */
  repeat(record: LogRecord, first: string[]): string {
    const more = record.lines.length - 1;
    const head = this.show(record.lines[0]!, record.numbers[0]);
    if (!more) return head;
    const differ = differences(first, bodyOf(record));
    const apart = differ === null ? " apart from numbers and ids" : differ.length ? ` apart from ${differ.join(", ")}` : "";
    return `${head} … [${plural(more, "more line")}, the same as the first one's${apart}]`;
  }

  /** A kind's first record: its lines, library frames counted, lines past `RECORD_LINES` counted. */
  record(record: LogRecord): number {
    const piece = this.piece(FIRST[record.level]);
    const shown = this.lines(record);
    this.add(piece, [shown[0]!], { recognized: true });
    const rests = record.lines.map((line) => withoutPrefix(line, record.service));
    let own = 0;
    let frames: number | undefined;
    let overflow: number | undefined;
    for (let i = 1; i < record.lines.length; ) {
      const span = libraryFrame(rests, i);
      if (span) {
        // Frames in a row are one segment, whose marker names them when they take more than a line each.
        const names: string[] = [];
        let end = i;
        for (let next = span; next; next = end < rests.length ? libraryFrame(rests, end) : 0) {
          names.push(frameName(rests.slice(end, end + next)));
          end += next;
        }
        frames ??= this.piece(Rank.Rest, { needs: piece });
        this.add(frames, shown.slice(i, end), { marker: framesMarker(names, end - i > names.length) });
        i = end;
        continue;
      }
      if (own++ < RECORD_LINES) this.add(piece, [shown[i]!]);
      else {
        overflow ??= this.piece(Rank.Rest, { needs: piece });
        this.add(overflow, [shown[i]!], { marker: recordLinesMarker(1) });
      }
      i++;
    }
    return piece;
  }
}

/** The output as records, and the lines before any record of their service. */
export function parseLog(text: string): Item[] {
  const items: Item[] = [];
  const open = new Map<string, LogRecord>();
  for (const [index, line] of text.split("\n").entries()) {
    const number = index + 1;
    const prefix = SERVICE_PREFIX.exec(line)?.[0];
    const service = prefix ? prefix.replace(/\s*\|\s?$/, "") : "";
    const rest = prefix ? line.slice(prefix.length) : line;
    const current = open.get(service);
    let level: { level: Level; name: string } | undefined;
    if (logRecordLine(rest) && !(current && CONTINUED.test(rest))) level = readLevel(rest);
    // A traceback after an error record is its own (Python's logger.exception); after any other, a crash.
    else if (CRASH.test(rest) && current?.level !== "error") level = { level: "error", name: CRASH_NAME };
    if (level) {
      const record: LogRecord = { service, lines: [line], numbers: [number], head: rest, ...level };
      open.set(service, record);
      items.push({ record });
    } else if (current) {
      current.lines.push(line);
      current.numbers.push(number);
    } else if (rest.trim()) items.push({ line, number });
  }
  for (const item of items) {
    if (!("record" in item)) continue;
    const { lines, numbers } = item.record;
    while (lines.length > 1 && !withoutPrefix(lines[lines.length - 1]!, item.record.service).trim()) {
      lines.pop();
      numbers.pop();
    }
  }
  return items;
}

function withoutPrefix(line: string, service: string): string {
  if (!service) return line;
  const prefix = SERVICE_PREFIX.exec(line)?.[0];
  return prefix ? line.slice(prefix.length) : line;
}

export function levelOf(head: string): Level {
  return readLevel(head).level;
}

function readLevel(head: string): { level: Level; name: string } {
  const access = ACCESS.exec(head);
  if (access) {
    const status = access[2]!;
    return { level: status >= "500" ? "error" : status >= "400" ? "warning" : "other", name: `HTTP ${status[0]}xx` };
  }
  const redis = REDIS.exec(head);
  if (redis) return { level: redis[1] === "#" ? "warning" : "other", name: REDIS_NAMES[redis[1]!]! };
  const letter = LETTER.exec(head);
  if (letter) return named(LETTER_NAMES[letter[1]!]!);
  const start = head.slice(0, 120);
  const field = FIELD.exec(start);
  if (field) {
    const value = field[1]!;
    if (/^\d+$/.test(value)) {
      // pino, bunyan
      const level = Number(value) >= 50 ? "error" : Number(value) >= 40 ? "warning" : "other";
      return { level, name: NUMBER_NAMES[value] ?? `level ${value}` };
    }
    return named(value.toUpperCase());
  }
  const word = WORD.exec(start);
  return word ? named(word[1]!) : { level: "other", name: "with no level" };
}

function named(name: string): { level: Level; name: string } {
  return { level: ERRORS.has(name) ? "error" : WARNINGS.has(name) ? "warning" : "other", name };
}

/** Records of a kind differ only in numbers and ids, in all their lines; an access log's only in who asked and the size. */
function kindOf(record: LogRecord): string {
  const access = ACCESS.exec(record.head);
  const head = access ? `${access[1]!.replace(/\?\S*/, "")} ${access[2]}` : record.head;
  const lines = [head, ...record.lines.slice(1).map((line) => withoutPrefix(line, record.service))];
  return `${record.service}\0${record.level}\0${lines.map(masked).join("\n")}`;
}

function bodyOf(record: LogRecord): string[] {
  return record.lines.slice(1).map((line) => withoutPrefix(line, record.service));
}

/** What `masked` turns into "#". */
const VARYING = new RegExp(`${UUID.source}|${HEX.source}|\\d+`, "gi");

/** The values in `lines` that differ from those at the same place in `first`, once each; null when too many or too long to say. */
function differences(first: string[], lines: string[]): string[] | null {
  if (first.length !== lines.length) return null;
  const differ = new Set<string>();
  lines.forEach((line, i) => {
    const before = first[i]!.match(VARYING) ?? [];
    (line.match(VARYING) ?? []).forEach((value, j) => {
      if (value !== before[j]) differ.add(value);
    });
  });
  const values = [...differ];
  return values.length <= 3 && values.join(", ").length <= 40 ? values : null;
}

function masked(line: string): string {
  return line.replace(UUID, "#").replace(HEX, "#").replace(/\d+/g, "#");
}

function timeOf(head: string): string | undefined {
  for (const pattern of TIMES) {
    const match = pattern.exec(head);
    if (!match) continue;
    const time = match[1]!;
    if (!/^\d{10,13}$/.test(time)) return time;
    const date = new Date(time.length === 13 ? Number(time) : Number(time) * 1000);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

/** How many lines from `i` make one frame inside a library; 0 when the line starts none. */
function libraryFrame(lines: string[], i: number): number {
  const line = lines[i]!;
  if (LIBRARY_AT.test(line)) return 1;
  const python = PYTHON_FILE.exec(line);
  if (python) {
    if (!PYTHON_LIBRARY.test(python[2]!)) return 0;
    let end = i + 1;
    while (end < lines.length && lines[end]!.trim() && indent(lines[end]!) > python[1]!.length) end++;
    return end - i;
  }
  const place = GO_PLACE.exec(lines[i + 1] ?? "");
  if (place && !/^\s/.test(line) && GO_LIBRARY.test(place[1]!)) return 2;
  return 0;
}

function indent(line: string): number {
  return line.length - line.trimStart().length;
}

/** The last few small records, skipping big ones: a crash at the end goes in with the errors. */
function lastRecords(records: LogRecord[], budget: number, sizeOf: (record: LogRecord) => number): Set<LogRecord> {
  const tail = new Set<LogRecord>();
  let room = Math.floor(budget / 8);
  for (let i = records.length - 1; i >= 0 && i >= records.length - 2 * TAIL && tail.size < TAIL; i--) {
    const size = sizeOf(records[i]!);
    if (size > room) continue;
    room -= size;
    tail.add(records[i]!);
  }
  return tail;
}

function count(records: LogRecord[]): Record<Level, number> {
  const levels = { error: 0, warning: 0, other: 0 };
  for (const record of records) levels[record.level]++;
  return levels;
}

function levels({ error, warning, other }: Record<Level, number>, all: boolean): string {
  const parts = [plural(error, "error"), plural(warning, "warning"), `${other} other`];
  return all ? parts.join(", ") : parts.filter((part) => !part.startsWith("0 ")).join(", ");
}

/** "; one record of each kind is below, and all 7 errors", "; all 7 errors are below", "; one record of each kind is below", or "". */
function told(errors: number, everyKind: boolean, everyError: boolean): string {
  const which = errors === 1 ? "the error" : errors === 2 ? "both errors" : `all ${errors} errors`;
  const all = errors > 0 && everyError;
  if (everyKind) return all ? `; one record of each kind is below, and ${which}` : "; one record of each kind is below";
  return all ? `; ${which} ${errors === 1 ? "is" : "are"} below` : "";
}

/** "258 log records from … to …: 6 ERROR, 1 crash printed without a time, 24 WARNING, 209 INFO, 18 DEBUG". */
function tallyLine(records: LogRecord[]): string {
  const times = records.map((record) => timeOf(record.head)).filter((time) => time !== undefined);
  const span = !times.length ? "" : times.length === 1 || times[0] === times.at(-1) ? ` at ${times[0]}` : ` from ${times[0]} to ${times.at(-1)}`;
  return `… ${plural(records.length, "log record")}${span}: ${byName(records) ?? levels(count(records), true)}; records that differ only in numbers and ids are shown once, with a count`;
}

/** The records counted by the level the log names, errors first, then warnings, the most frequent first; null when there are too many names. */
function byName(records: LogRecord[]): string | null {
  const names = new Map<string, { level: Level; count: number }>();
  for (const record of records) {
    const name = names.get(record.name);
    if (name) name.count++;
    else names.set(record.name, { level: record.level, count: 1 });
  }
  if (names.size > NAMES) return null;
  const order: Record<Level, number> = { error: 0, warning: 1, other: 2 };
  return [...names]
    .sort(([, a], [, b]) => order[a.level] - order[b.level] || b.count - a.count)
    .map(([name, { count }]) => `${count} ${name === CRASH_NAME && count > 1 ? "crashes printed without a time" : name}`)
    .join(", ");
}

function hidden(kinds: Map<string, Kind>, shown: boolean[]): { kinds: number } & Record<Level, number> {
  const left = { kinds: 0, error: 0, warning: 0, other: 0 };
  for (const kind of kinds.values()) {
    if (shown[kind.first]) continue;
    left.kinds++;
    left[kind.level] += 1 + kind.more;
  }
  return left;
}

function hiddenLine(left: { kinds: number } & Record<Level, number>): string {
  const records = left.error + left.warning + left.other;
  const which = left.error || left.warning ? ` (${levels(left, false)})` : "";
  return `… ${plural(left.kinds, "other kind")} of record not shown: ${plural(records, "record")}${which}`;
}

/**
 * Its own key: the counts of two kinds never add up. "In all" counts the records of the kind among the last
 * of the log too, which are shown; the spread is of them all:
 * "… 192 more like it (195 in all; order 4000–4199 but not 4033; in 30–98ms), the last on line 329 at …".
 */
function foldMarker(id: number, count: number, total: number, spread: string, time?: string, line?: number): Marker {
  const about = [total > count + 1 ? `${total} in all` : "", spread].filter(Boolean).join("; ");
  const all = about ? ` (${about})` : "";
  const last = line !== undefined ? `, the last on line ${line}${time ? ` at ${time}` : ""}` : time ? `, the last at ${time}` : "";
  return { key: `fold ${id}`, count, text: (n) => `… ${n} more like it${all}${last}` };
}

/**
 * Frames of more than a line each (Python's, Go's) are named: "… 3 library frames not shown: json/__init__.py:352 in
 * loads, …". A count alone sent agents to the lines, to see what was in them.
 */
function framesMarker(names: string[], named: boolean): Marker {
  const list = names.join(", ");
  const say = named && names.length <= FRAME_NAMES && list.length <= FRAME_LIST ? `: ${list}` : "";
  return {
    key: say ? `frames ${list}` : "frames",
    count: names.length,
    text: (n) => `… ${plural(n, "library frame")} not shown${n === names.length ? say : ""}`,
  };
}

/** At most this many frames are named, in at most this many characters. */
const FRAME_NAMES = 4;
const FRAME_LIST = 200;
const PYTHON_FRAME = /File "([^"]+)", line (\d+)(?:, in (.+))?$/;
const PYTHON_INSIDE = /(?:site-packages|dist-packages|lib[/\\]python[\d.]*)[/\\](.+)$/;

/** A library frame, short: Python's file inside the library, its line and function; Go's function. */
function frameName(lines: string[]): string {
  const first = lines[0]!.trim();
  const python = PYTHON_FRAME.exec(first);
  if (!python) return first.replace(/^(?:at|from) /, "").replace(/\([^()]*\)$/, "");
  const path = python[1]!;
  const inside = PYTHON_INSIDE.exec(path)?.[1] ?? path.split(/[/\\]/).at(-1)!;
  return `${inside}:${python[2]}${python[3] ? ` in ${python[3]}` : ""}`;
}

function recordLinesMarker(count: number): Marker {
  return { key: "record", count, text: (n) => `… ${plural(n, "more line")} of this record not shown` };
}
