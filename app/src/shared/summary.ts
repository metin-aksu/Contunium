import { compressed } from "../compress/index.ts";
import { byteLength } from "../store/chunker.ts";
import { redactSecrets } from "../store/redact.ts";
import type { ContuniumConfig } from "./config.ts";
import { excerpt } from "./excerpt.ts";
import { humanBytes } from "./format.ts";

export interface OutputSummaryInput {
  /** The output as it was indexed. */
  text: string;
  sourceId: number;
  redactions: number;
  /** Upper bound for the whole summary, in UTF-8 bytes. */
  budget: number;
  /** Why only part of the output is there, such as "first part only". */
  note?: string;
  /** The command that printed it; helps tell which tool's output it is. */
  command?: string;
  /** The output is a file's text as it is, from `cat <file>`: a log's view can give each line's number in the file. */
  wholeFile?: boolean;
  config: ContuniumConfig;
}

/**
 * What the agent reads in place of long command output that was indexed:
 * size, source number, a shortened view, and how to get the rest. The view
 * comes from the compressor for the output's kind (test runner, compiler…),
 * or else is the start, lines that look like problems, and the end. The Bash
 * hook and `contunium capture` both print it; `indexedSourceIn` finds the
 * source number in it again.
 */
export function outputSummary(input: OutputSummaryInput): string {
  const lines = input.text.replace(/\n$/, "").split("\n").length;
  const header =
    `[contunium] Output was ${humanBytes(byteLength(input.text))} (${lines} lines${input.note ? `, ${input.note}` : ""}); ` +
    `the full text is indexed as source #${input.sourceId}${redactionNote(input.redactions)}.`;
  const footer = `More: the contunium search tool (source: ${input.sourceId}) finds any part; its read tool returns it whole.`;
  const text = forAgent(input.text, input.config);
  // The numbers hold while each line of the text is the same line of the file; a secret masked over several lines moves them.
  const lineNumbers = input.wholeFile === true && !input.note && text.split("\n").length === input.text.split("\n").length;
  const room = input.budget - byteLength(header) - (lineNumbers ? byteLength(NUMBERED) : 0) - byteLength(footer) - 4;
  const view = compressed(text, input.command, room, { lineNumbers });
  const body = view?.text ?? excerpt(text, room);
  return `${header}${lineNumbers && view?.kind === "log" ? NUMBERED : ""}\n\n${body}\n\n${footer}`;
}

/** What a log's view of a file says about its lines; the Read hook's says the same. */
export const NUMBERED = ` The view below shows the file's own lines, each after its line number in the file ("45: "), and counts those it leaves out.`;

const INDEXED_SOURCE = /\[contunium\] Output was [^\n]*?; the full text is indexed as source #(\d+)/;

/** The source number an output summary names, if the text holds one. */
export function indexedSourceIn(text: string): number | undefined {
  const match = INDEXED_SOURCE.exec(text);
  return match ? Number(match[1]) : undefined;
}

/** The agent sees the same masked text that went to disk. */
export function forAgent(text: string, config: ContuniumConfig): string {
  return config.redactSecrets ? redactSecrets(text).text : text;
}

export function redactionNote(redactions: number): string {
  return redactions ? ` (${redactions} secret${redactions === 1 ? "" : "s"} masked)` : "";
}
