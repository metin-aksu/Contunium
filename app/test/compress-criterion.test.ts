import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { classifyOutput } from "../src/compress/classify.ts";
import { parseLog } from "../src/compress/log.ts";
import { PERSISTED_PREVIEW_BYTES } from "../src/shared/bash-output.ts";
import { DEFAULT_CONFIG } from "../src/shared/config.ts";
import { outputSummary } from "../src/shared/summary.ts";
import { byteLength } from "../src/store/chunker.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

// v0.4 is done when the shortened output of every fixture keeps its failed
// tests and its errors. Each different error must be in the summary the
// hook gives the agent, at the budget the hook uses: 4 KB, or Claude Code's
// own 2.3 KB preview for output past 30,000 characters. Repeats of an error
// may be counted instead of shown; a failure may be named without its error
// only if the summary says how many are.

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const NAMES = readdirSync(FIXTURES).filter((name) => name.endsWith(".txt"));
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));
const lines = (text: string) => text.split("\n");
const unique = <T,>(items: T[]) => [...new Set(items)];

/** The different errors of an output, each as text that must be in the summary. */
const ERRORS: Record<string, (text: string) => string[]> = {
  vitest: (text) => unique(lines(text).filter((line) => /^(?:[A-Z]\w*)?(?:Error|Exception): /.test(line))),
  jest: (text) => unique(lines(text).filter((line) => /^ {4}(?:[A-Z]\w*(?:Error|Exception): |thrown: |Cannot find module )/.test(line))),
  tsc: (text) => unique(lines(text).flatMap((line) => /error TS\d+: .*/.exec(line)?.[0] ?? [])),
  eslint: (text) => unique(lines(text).flatMap((line) => /^\s+\d+:\d+\s+error\s+.*?\s{2,}(\S+)$/.exec(line)?.[1] ?? [])),
  install: (text) => unique(lines(text).flatMap((line) => /^\S.*?:\d+:\d+: (?:fatal )?error: .*/.exec(line.replace(/^npm (?:error|ERR!) |^\S*node_modules\/\S+ install: /, ""))?.[0] ?? [])),
  log: (text) => unique(parseLog(text).flatMap((item) => ("record" in item && item.record.level === "error" ? [item.record.lines[0]!] : []))),
};

/** Errors of a kind that a log shows once: the same but for numbers. */
const shownLog = (view: string, line: string) => lines(view).some((shown) => shown.replace(/\d+/g, "#").startsWith(line.replace(/\d+/g, "#")));

describe("v0.4: the hook's summary keeps every different error", () => {
  for (const name of NAMES) {
    const text = fixture(name);
    const kind = classifyOutput(text, undefined);
    const errors = ERRORS[kind]?.(text) ?? [];
    if (!errors.length || byteLength(text) <= DEFAULT_CONFIG.inlineOutputBytes) continue;

    test(`${name} (${kind})`, () => {
      const budget = text.length > 30_000 ? PERSISTED_PREVIEW_BYTES : DEFAULT_CONFIG.replyBytes;
      const view = outputSummary({ text, sourceId: 1, redactions: 0, budget, config: DEFAULT_CONFIG });
      expect(byteLength(view)).toBeLessThanOrEqual(budget);
      const missing = errors.filter((error) => (kind === "log" ? !shownLog(view, error) : !view.includes(error)));
      const unexplained = Number(/^… (\d+) failures? named above (?:is|are) shown without/m.exec(view)?.[1] ?? 0);
      expect(missing.length).toBeLessThanOrEqual(unexplained);
    });
  }
});
