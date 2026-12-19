// Claude Code's Bash permission rules, read the way its documentation
// describes them (permissions.md, 2026-12-16): `Bash`, `Bash(<command
// pattern>)` and, for deny and ask, `Bash(<parameter>:<value>)`.
//
// Two directions, two levels of care:
// - deny and ask rules are matched generously, against every part of a
//   script and against forms with wrappers and variable assignments taken
//   off. Matching too much only makes Contunium leave a command to Claude
//   Code, or refuse to run it in `execute`.
// - allow rules are matched strictly, against one command as it was written.
//   Matching too much would let a command run that Claude Code would have
//   asked about.

export interface RuleSet {
  allow: string[];
  ask: string[];
  deny: string[];
}

export type Restriction = "deny" | "ask";

export interface Verdict {
  kind: Restriction;
  /** The rule as the settings file spells it. */
  rule: string;
  /** The part of the command that matched. */
  command: string;
}

interface BashRule {
  /** The whole tool: `Bash`, `Bash(*)` or a tool-name glob such as `*`. */
  all?: true;
  /** A parameter rule such as `Bash(run_in_background:true)`. */
  param?: { name: string; value: string };
  /** A command pattern; `*` stands for any text. */
  pattern?: string;
}

/** Bash input fields a parameter rule can name; `command` is ignored by Claude Code. */
const BASH_PARAMS = new Set(["timeout", "description", "run_in_background", "dangerouslyDisableSandbox"]);

function parseRule(text: string, kind: Restriction | "allow"): BashRule | null {
  const match = /^([^()]+?)\s*(?:\(([\s\S]*)\))?$/.exec(text.trim());
  if (!match) return null;
  const [, tool, specifier] = match as unknown as [string, string, string | undefined];
  if (tool !== "Bash") {
    // Deny and ask rules accept tool-name globs (`*`); allow rules do not.
    if (kind === "allow" || !tool.includes("*") || !globMatches(tool, "Bash")) return null;
  }
  const spec = specifier?.trim();
  if (!spec || spec === "*") return { all: true };
  const param = /^(\w+)\s*:\s*([\s\S]*)$/.exec(spec);
  if (param && param[1] === "command") return null;
  if (param && kind !== "allow" && BASH_PARAMS.has(param[1]!)) return { param: { name: param[1]!, value: param[2]! } };
  // `ls:*` is the older spelling of `ls *`.
  return { pattern: spec.endsWith(":*") ? `${spec.slice(0, -2)} *` : spec };
}

function globMatches(glob: string, text: string): boolean {
  return new RegExp(`^${glob.split("*").map(escapeRegExp).join("[\\s\\S]*")}$`).test(text);
}

/**
 * Whether a command pattern matches one command. No `*`: the exact command.
 * `*` stands for any text, spaces included; a trailing ` *` that is the only
 * wildcard also matches the bare command (`ls *` matches `ls`, not `lsof`).
 */
export function commandMatches(pattern: string, command: string): boolean {
  if (!pattern.includes("*")) return command === pattern;
  if (pattern.endsWith(" *") && pattern.indexOf("*") === pattern.length - 1) {
    const prefix = pattern.slice(0, -2);
    return command === prefix || command.startsWith(`${prefix} `);
  }
  return globMatches(pattern, command);
}

/**
 * The first deny rule, then ask rule, that a Bash call matches: the whole
 * tool, one of its parameters, or any part of its command.
 */
export function restriction(rules: RuleSet, call: { command: string; params?: Record<string, unknown> }): Verdict | null {
  let parts: string[] | undefined;
  for (const kind of ["deny", "ask"] as const) {
    for (const text of rules[kind]) {
      const rule = parseRule(text, kind);
      if (!rule) continue;
      if (rule.all) return { kind, rule: text, command: call.command.trim() };
      if (rule.param) {
        const value = call.params?.[rule.param.name];
        if (value !== undefined && globMatches(rule.param.value, String(value))) return { kind, rule: text, command: call.command.trim() };
        continue;
      }
      parts ??= subcommands(call.command);
      for (const part of parts) {
        if (matchForms(part).some((form) => commandMatches(rule.pattern!, form))) return { kind, rule: text, command: part };
      }
    }
  }
  return null;
}

/**
 * The allow rule that approves one simple command exactly as written, if any.
 * Anything that splits into more than that command (`&&`, `$(…)`) gets none:
 * `Bash(pnpm test *)` must not approve `pnpm test && rm -rf build`.
 * A trailing `2>&1` writes no file and is not part of what the rule must
 * match: Claude Code 2.1.302 ran `npm test 2>&1` under `Bash(npm test)`.
 */
export function allowingRule(rules: RuleSet, command: string): string | null {
  const written = command.trim();
  const parts = subcommands(written);
  if (parts.length !== 1 || parts[0] !== written) return null;
  const forms = [written, written.replace(/\s+2>&1$/, "")];
  for (const text of rules.allow) {
    const rule = parseRule(text, "allow");
    if (rule?.all || (rule?.pattern !== undefined && forms.some((form) => commandMatches(rule.pattern!, form)))) return text;
  }
  return null;
}

// ---------------------------------------------------------------- forms of one command

const ASSIGNMENTS = /^(?:[A-Za-z_]\w*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|\S*)\s+)+/;
/** Wrappers Claude Code strips before matching, plus `xargs`; their options are taken off too. */
const WRAPPER = new RegExp(
  "^(?:" +
    [
      String.raw`timeout(?:\s+(?:-[sk]\s*\S+|-\S+))*\s+\S+`, // options, then the duration
      String.raw`time(?:\s+-p)?`,
      String.raw`nice(?:\s+-n\s*\S+|\s+-\d+)?`,
      "nohup",
      String.raw`stdbuf(?:\s+(?:-[ioe]\s*\S+|--\S+))+`,
      "command",
      "builtin",
      "noglob",
      "exec",
      String.raw`xargs(?:\s+(?:-[nPLsIEda]\s*\S+|-\S+))*`,
    ].join("|") +
    String.raw`)\s+`,
);
const REDIRECT = /\s*(?:\d*>>?|&>>?|\d*<(?!<))\s*(?:&\d+|&-|[^\s;&|]+)/g;

/** The command as written, and as it reads with assignments, wrappers and redirections taken off. */
function matchForms(command: string): string[] {
  const forms = new Set<string>();
  let current = command.trim();
  for (let i = 0; i < 8; i++) {
    forms.add(current);
    const next = peel(current);
    if (!next || next === current) break;
    current = next;
  }
  for (const form of [...forms]) {
    const bare = form.replace(REDIRECT, "").trim();
    if (bare) forms.add(bare);
  }
  return [...forms];
}

/**
 * One simple command with every leading assignment and wrapper and every
 * redirection taken off: `CI=1 timeout 60 pnpm test 2>&1` reads `pnpm test`.
 */
export function strippedCommand(command: string): string {
  let current = command.trim();
  for (let i = 0; i < 8; i++) {
    const next = peel(current);
    if (!next || next === current) break;
    current = next;
  }
  return current.replace(REDIRECT, "").trim() || current;
}

function peel(command: string): string {
  return command.replace(ASSIGNMENTS, "").replace(WRAPPER, "").trim();
}

// ---------------------------------------------------------------- splitting a script

/** Words that start a clause without being the command. */
const LEADING_KEYWORD = /^(?:if|then|else|elif|do|while|until|!)\s+/;
/** Clauses that are no command at all: block ends and loop or case headers. */
const NOT_A_COMMAND = /^(?:fi|done|esac|then|else|do|in)$|^(?:for|select|case|function)\s/;

/**
 * Every simple command in a shell script, the way Claude Code checks deny
 * and ask rules: split at `&&`, `||`, `;`, `|`, `&`, newlines and groups,
 * with commands inside `$(…)` and backticks as parts of their own. Comments
 * and here-document bodies are skipped. Generous rather than exact: a part
 * that is not really a command only makes a match more likely.
 */
export function subcommands(script: string): string[] {
  const parts: string[] = [];
  splitInto(script, parts);
  return parts;
}

function splitInto(text: string, parts: string[]): void {
  let current = "";
  const heredocs: { delimiter: string; tabs: boolean }[] = [];
  const flush = () => {
    let part = current.trim();
    current = "";
    while (LEADING_KEYWORD.test(part)) part = part.replace(LEADING_KEYWORD, "");
    if (part && !NOT_A_COMMAND.test(part)) parts.push(part);
  };

  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === "\\") {
      current += text.slice(i, i + 2);
      i += 2;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end === -1 ? text.length : end + 1;
      current += text.slice(i, stop);
      i = stop;
    } else if (c === '"') {
      const stop = scanDoubleQuoted(text, i, parts);
      current += text.slice(i, stop);
      i = stop;
    } else if ((c === "$" || c === "<" || c === ">") && next === "(") {
      // $(…), and process substitution <(…) >(…)
      const end = closingParen(text, i + 1);
      splitInto(text.slice(i + 2, end), parts);
      current += text.slice(i, end + 1);
      i = end + 1;
    } else if (c === "`") {
      const end = text.indexOf("`", i + 1);
      const stop = end === -1 ? text.length : end;
      splitInto(text.slice(i + 1, stop), parts);
      current += text.slice(i, stop + 1);
      i = stop + 1;
    } else if (c === "$" && next === "{") {
      const end = text.indexOf("}", i);
      const stop = end === -1 ? text.length : end + 1;
      current += text.slice(i, stop);
      i = stop;
    } else if (c === "#" && (current === "" || /\s$/.test(current))) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
    } else if (c === "<" && next === "<" && text[i + 2] !== "<") {
      const heredoc = /^<<(-?)\s*(['"]?)([^\s'"<>|;&()]+)\2/.exec(text.slice(i));
      if (heredoc) heredocs.push({ delimiter: heredoc[3]!, tabs: heredoc[1] === "-" });
      const length = heredoc ? heredoc[0].length : 2;
      current += text.slice(i, i + length);
      i += length;
    } else if (c === "\n") {
      flush();
      i++;
      for (const { delimiter, tabs } of heredocs.splice(0)) {
        // Skip the body, up to and including the line that closes it.
        while (i < text.length) {
          const end = text.indexOf("\n", i);
          const line = text.slice(i, end === -1 ? text.length : end);
          i = end === -1 ? text.length : end + 1;
          if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
        }
      }
    } else if (c === "&" && (/[<>]$/.test(current) || next === ">")) {
      current += c; // 2>&1, &>file
      i++;
    } else if (";&|()".includes(c) || ((c === "{" || c === "}") && standsAlone(text, i, current))) {
      flush();
      i++;
    } else {
      current += c;
      i++;
    }
  }
  flush();
}

/** Index just past a double-quoted string; substitutions inside become parts of their own. */
function scanDoubleQuoted(text: string, start: number, parts: string[]): number {
  let j = start + 1;
  while (j < text.length && text[j] !== '"') {
    if (text[j] === "\\") {
      j += 2;
    } else if (text[j] === "$" && text[j + 1] === "(") {
      const end = closingParen(text, j + 1);
      splitInto(text.slice(j + 2, end), parts);
      j = end + 1;
    } else if (text[j] === "`") {
      const end = text.indexOf("`", j + 1);
      const stop = end === -1 ? text.length : end;
      splitInto(text.slice(j + 1, stop), parts);
      j = stop + 1;
    } else {
      j++;
    }
  }
  return Math.min(j + 1, text.length);
}

/** Index of the `)` closing the `(` at `open`, skipping quoted text; the end of the text if none. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "'") i = text.indexOf("'", i + 1) === -1 ? text.length : text.indexOf("'", i + 1);
    else if (c === '"') i = scanDoubleQuoted(text, i, []) - 1;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return text.length;
}

/** `{` and `}` group commands only as words of their own. */
function standsAlone(text: string, i: number, before: string): boolean {
  const after = text[i + 1];
  return (before.trim() === "" || /\s$/.test(before)) && (after === undefined || /[\s;]/.test(after));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
