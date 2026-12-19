import { assemble, type Segment } from "./assemble.ts";
import { Builder, type Marker, plural, Rank } from "./builder.ts";

// Package installs (npm 11, pnpm 12; npm 6, yarn and bun only by their summary
// lines). A successful install is short: what was added, what is deprecated,
// what is vulnerable. It gets long when a dependency's install script fails,
// mostly node-gyp building a native addon, and when `--force` overrides peer
// dependencies:
//
//   npm error code 1                                    npm's own lines, then
//   npm error path /home/dev/app/native                 the script's output under
//   npm error command sh -c node-gyp rebuild            its own prefix
//   npm error gyp info spawn args [ …                   node-gyp's steps (noise)
//   npm error ../src/hash.cc:16:21: error: no matching constructor …    a compiler error,
//   npm error    16 |   String::Utf8Value input(args[0]);                its code,
//   npm error /…/v8-primitive.h:658:5: note: candidate constructor …     and its notes
//   npm error 1 warning and 13 errors generated.
//   npm error gyp ERR! build error
//
//   .../node_modules/native-hash install: gyp info …    pnpm: the same, each line under
//   Error: ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED     the package and the script
//
// What failed always stays: the outcome of the install, npm's and pnpm's
// errors, the compiler's count, make's and node-gyp's last word. Then the
// compiler errors in order, their code, warnings (the compiler's, npm's peer
// overrides by their key lines, deprecations), the notes under errors, and
// the rest. node-gyp's own steps are counted, not shown.

const NPM_ERROR = /^npm (?:error|ERR!)(?: |$)/;
const NPM_WARN = /^npm (?:warn|WARN)(?: |$)/;
/** pnpm's prefix on a dependency's script: "…/node_modules/native-hash install$ node-gyp rebuild", then "… install: <line>". */
const PNPM_SCRIPT = /^\S*node_modules\/(?:@[^/\s]+\/)?[^/\s]+ (?:preinstall|install|postinstall|prepare)(\$ |: ?)/;

/** "../src/hash.cc:16:21: error: …" (clang, gcc), and "fatal error: too many errors emitted" with no place. */
const DIAGNOSTIC = /^(?:\S.*?:\d+:\d+: )?(fatal error|error|warning|note): /;
/** A line of code under a diagnostic, or its squiggles: "   16 |   code", "      |   ^~~". */
const FRAME = /^\s*\d*\s\|(?: |$)/;
const COUNT = /^\d+ (?:warnings?|errors?)(?: and \d+ errors?)? generated\.$/;
const MAKE = /^make(?:\[\d+\])?: \*\*\* /;
/** node-gyp's last word on a failed build. */
const GYP_FAILED = /^gyp ERR! (?:build error|configure error|stack \w*Error\b)/;
/** node-gyp's steps, the environment it prints, and the build steps it runs. */
const BUILD = [
  /^gyp (?:info|http|verb|sill|WARN) /,
  /^gyp ERR! (?:System |command |cwd |node -v |node-gyp -v |\$npm_package_|not ok|stack\s+at )/,
  /^\s*(?:CC|CXX|AR|LINK|SOLINK|SOLINK_MODULE|COPY|ACTION|TOUCH|STAMP)\(target\) /,
  /^make(?:\[\d+\])?: (?:Entering|Leaving) directory /,
  /^\S.*?: In (?:member )?function |^\S.*?: At global scope:$|^In file included from |^\s+from \S.*[:,]$/,
];

/** npm: what the install did. pnpm, yarn and bun: the same. */
const OUTCOME = [
  /^(?:added|removed|changed) \d+ packages?\b/,
  /^(?:up to date|audited \d+ packages?)\b/,
  /^\d+ packages? (?:is|are) looking for funding$/,
  /^found \d+ vulnerabilit(?:y|ies)\b/,
  /^\d+ (?:low |moderate |high |critical )?(?:severity )?vulnerabilit(?:y|ies)\b/,
  /^Packages: [+-]\d+/,
  /^(?:dev|optional|peer)?[dD]ependencies:$/,
  /^✗ \d+ /,
  /^Done in [\d.]+m?s\b/,
  /^Already up to date$/,
  /^Lockfile is up to date\b/,
  /^bun (?:install|add|remove|update) v\d/,
  /^\d+ packages? installed \[/,
  /^success /,
];
/** pnpm's errors: "Error: ERR_PNPM_…" (12), " ERR_PNPM_…  message" (older); the indented lines under it go with it. */
const PNPM_ERROR = /^(?:Error: )?\s*ERR_PNPM_[A-Z_]+/;
const PNPM_WARN = /^(?:\[WARN\]| WARN ) /;
/** pnpm's progress: the last line says how far it got. */
const PROGRESS = /^Progress: resolved \d+/;
/** pnpm's bar of reused and downloaded packages, and where its store is. */
const STORE = [/^[↓+-]+$/, /^Packages are (?:cloned|hard linked|copied|reflinked) from /, /^\s+(?:Content-addressable store|Virtual store) is at:/];
/** A package pnpm or yarn added or removed: "+ vitest 5.1.2". */
const PACKAGE = /^[+-] \S+ \S/;

/** npm --force: a block of warnings for each peer dependency it overrides; its key lines say what conflicts with what. */
const PEER_BLOCK = /^ERESOLVE overriding peer dependency$/;
const PEER_KEY = /^(?:While resolving:|Found:|Could not resolve dependency:|Conflicting peer dependency:|peer \S)/;

/** Where a line came from, and the line without npm's or pnpm's prefix. */
type From = "npm error" | "npm warn" | "script" | "script command" | "plain";

/** A shortened view of package install output that fits in `budget` bytes, or null when nothing in it is an installer's. */
export function compressInstall(text: string, budget: number): string | null {
  const parse = new Parse();
  parse.run(text.replace(/\n+$/, "").split("\n"));
  return parse.recognized ? assemble(parse.segments, parse.pieces, budget) : null;
}

class Parse extends Builder {
  private always = this.piece(Rank.Always);
  /** Between "npm error command sh -c …" and "npm error A complete log …": a script's output. */
  private inScript = false;
  /** Under "Error: ERR_PNPM_…". */
  private inPnpmError = false;
  private diagnostic: { notes: number; frame: number; inNote: boolean } | null = null;
  private peer: { key: number; tree: number | null; keyLines: number } | null = null;
  private packages: number | null = null;
  private progress: Segment | null = null;
  private build: number | null = null;
  /** The line being read comes after a blank one. */
  private spaced = true;

  run(lines: string[]): void {
    for (const line of lines) {
      this.line(line);
      this.spaced = !line.trim();
    }
    this.endPeer();
    // The last progress line says how the install ended.
    if (this.progress) {
      this.pieces[this.progress.piece]!.rank = Rank.Always;
      delete this.progress.marker;
    }
    this.finish();
  }

  private line(line: string): void {
    if (this.inPnpmError && (!line.trim() || /^\s/.test(line))) return void this.add(this.always, [line]);
    this.inPnpmError = false;

    const { from, body } = split(line);
    if (this.peer && from === "npm warn" && !PEER_BLOCK.test(body) && !/^deprecated /.test(body)) return this.peerLine(line, body);
    this.endPeer();
    // A blank line of a script's output, under npm's or pnpm's prefix, goes with the build steps around it.
    const build = BUILD.some((pattern) => pattern.test(body)) || ((from === "script" || (from === "npm error" && this.inScript)) && !body.trim());
    if (!build) this.build = null;
    if (!PACKAGE.test(body)) this.packages = null;

    if (/^fatal error: too many errors emitted/.test(body)) return this.keep(line);
    const diagnostic = DIAGNOSTIC.exec(body);
    if (diagnostic && diagnostic[1] !== "note") return this.startDiagnostic(line, diagnostic[1] === "warning");
    if (this.diagnostic && (diagnostic || FRAME.test(body))) {
      if (diagnostic) this.diagnostic.inNote = true;
      return void this.add(this.diagnostic.inNote ? this.diagnostic.notes : this.diagnostic.frame, [line]);
    }
    this.diagnostic = null;

    if (COUNT.test(body) || MAKE.test(body) || GYP_FAILED.test(body)) return this.keep(line);
    if (build) {
      this.build ??= this.piece(Rank.Rest);
      return void this.add(this.build, [line], { recognized: true, marker: buildMarker(1) });
    }
    if (/^gyp ERR! /.test(body)) return void this.add(this.piece(Rank.Names, { inOrder: true }), [line], { recognized: true, marker: errorsMarker(1) });

    switch (from) {
      case "npm error":
        if (this.inScript) {
          if (/^A complete log of this run can be found in/.test(body)) {
            this.inScript = false;
            return this.keep(line);
          }
          return this.other(line);
        }
        if (/^command (?:sh|bash|cmd(?:\.exe)?) /.test(body)) this.inScript = true;
        return this.keep(line);
      case "npm warn":
        if (PEER_BLOCK.test(body)) return this.startPeer(line);
        if (/^deprecated /.test(body)) return void this.add(this.piece(Rank.Details), [line], { recognized: true, marker: deprecatedMarker(1) });
        return this.warn(line);
      case "script command":
        return this.keep(line);
      case "script":
        if (/^(?:Failed|Done)$/.test(body)) return this.keep(line);
        return this.other(line);
    }

    if (PNPM_ERROR.test(line)) {
      this.inPnpmError = true;
      return this.keep(line);
    }
    if (PNPM_WARN.test(line)) return this.warn(line);
    if (PROGRESS.test(line)) {
      this.progress = this.add(this.piece(Rank.Rest), [line], { recognized: true, marker: progressMarker(1) });
      return;
    }
    if (STORE.some((pattern) => pattern.test(line))) return void this.add(this.piece(Rank.Rest), [line], { recognized: true, marker: progressMarker(1) });
    if (PACKAGE.test(line) && this.last()?.lines.at(-1)?.match(/ependencies:$|^[+-] /)) {
      this.packages ??= this.piece(Rank.Essentials);
      return void this.add(this.packages, [line], { marker: packagesMarker(1) });
    }
    if (OUTCOME.some((pattern) => pattern.test(line))) return this.keep(line);
    this.other(line);
  }

  override other(line: string): void {
    super.other(line, this.spaced);
  }

  /** Every line keeps the blank line before it. */
  override add(piece: number, lines: string[], options: Parameters<Builder["add"]>[2] = {}): Segment {
    return super.add(piece, lines, { spaced: this.spaced, ...options });
  }

  private keep(line: string): void {
    this.add(this.always, [line], { recognized: true });
  }

  private warn(line: string): void {
    this.add(this.piece(Rank.Details), [line], { recognized: true, marker: warningsMarker(1) });
  }

  private startDiagnostic(line: string, warning: boolean): void {
    const header = this.piece(warning ? Rank.Details : Rank.Names, { inOrder: !warning });
    this.add(header, [line], { recognized: true, marker: warning ? compilerWarningsMarker(1) : errorsMarker(1) });
    // An error's code goes in before the notes of any error; a warning's code and notes go in last.
    const frame = this.piece(warning ? Rank.Rest : Rank.Essentials, { inOrder: !warning, needs: header });
    const notes = warning ? frame : this.piece(Rank.Frames, { needs: header });
    this.diagnostic = { frame, notes, inNote: false };
  }

  private startPeer(line: string): void {
    const key = this.piece(Rank.Details);
    this.add(key, [line], { recognized: true, marker: peerMarker(1) });
    this.peer = { key, tree: null, keyLines: 0 };
  }

  private peerLine(line: string, body: string): void {
    const peer = this.peer!;
    if (PEER_KEY.test(body)) {
      peer.keyLines++;
      return void this.add(peer.key, [line]);
    }
    peer.tree ??= this.piece(Rank.Frames, { needs: peer.key });
    this.add(peer.tree, [line]);
  }

  private endPeer(): void {
    // A block with nothing under its first line says nothing: it is counted, never shown (no piece pulls it in).
    if (this.peer && !this.peer.keyLines) this.pieces[this.peer.key]!.pulled = true;
    this.peer = null;
  }
}

function split(line: string): { from: From; body: string } {
  let match = NPM_ERROR.exec(line);
  if (match) return { from: "npm error", body: line.slice(match[0].length) };
  match = NPM_WARN.exec(line);
  if (match) return { from: "npm warn", body: line.slice(match[0].length) };
  match = PNPM_SCRIPT.exec(line);
  if (match) return { from: match[1] === "$ " ? "script command" : "script", body: line.slice(match[0].length) };
  return { from: "plain", body: line };
}

function errorsMarker(count: number): Marker {
  return { key: "errors", count, text: (n) => `… ${plural(n, "more error")} not shown` };
}

function compilerWarningsMarker(count: number): Marker {
  return { key: "compiler warnings", count, text: (n) => `… ${plural(n, "more compiler warning")} not shown` };
}

function warningsMarker(count: number): Marker {
  return { key: "warnings", count, text: (n) => `… ${plural(n, "more warning")} not shown` };
}

function peerMarker(count: number): Marker {
  return { key: "peer", count, text: (n) => `… ${plural(n, "more peer dependency override")} not shown` };
}

function deprecatedMarker(count: number): Marker {
  return { key: "deprecated", count, text: (n) => `… ${plural(n, "more deprecated package")} not shown` };
}

function packagesMarker(count: number): Marker {
  return { key: "packages", count, text: (n) => `… ${plural(n, "more package")} not shown` };
}

function progressMarker(count: number): Marker {
  return { key: "progress", count, text: (n) => `… ${plural(n, "progress line")} not shown` };
}

function buildMarker(count: number): Marker {
  return { key: "build", count, text: (n) => `… ${plural(n, "line")} of build steps not shown` };
}
