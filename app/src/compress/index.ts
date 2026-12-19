import { classifyOutput, type OutputKind } from "./classify.ts";
import { compressEslint } from "./eslint.ts";
import { compressInstall } from "./install.ts";
import { compressJest } from "./jest.ts";
import { compressLog } from "./log.ts";
import { compressTsc } from "./tsc.ts";
import { compressVitest } from "./vitest.ts";

/**
 * A view of a long output made by the compressor for its kind, in at most
 * `budget` bytes; null when no compressor knows the output, so the caller
 * falls back to a plain excerpt. Expects normalized text. A compressor that
 * fails on output it did not expect gives null too: the excerpt loses less
 * than an error does.
 */
export function compress(text: string, command: string | undefined, budget: number, options: CompressOptions = {}): string | null {
  return compressed(text, command, budget, options)?.text ?? null;
}

export interface CompressOptions {
  /** A log's lines start with their number in `text` ("45: …"): for a file, which the agent can read by line. */
  lineNumbers?: boolean;
}

/** The view, and the kind of output it was made for. */
export function compressed(text: string, command: string | undefined, budget: number, options: CompressOptions = {}): { kind: OutputKind; text: string } | null {
  try {
    const kind = classifyOutput(text, command);
    const view = byKind(kind, text, budget, options);
    return view === null ? null : { kind, text: view };
  } catch {
    return null;
  }
}

function byKind(kind: OutputKind, text: string, budget: number, options: CompressOptions): string | null {
  switch (kind) {
    case "vitest":
      return compressVitest(text, budget);
    case "jest":
      return compressJest(text, budget);
    case "tsc":
      return compressTsc(text, budget);
    case "eslint":
      return compressEslint(text, budget);
    case "install":
      return compressInstall(text, budget);
    case "log":
      return compressLog(text, budget, options.lineNumbers);
    default:
      return null;
  }
}
