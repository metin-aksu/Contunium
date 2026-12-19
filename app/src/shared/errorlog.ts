import { appendFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../store/redact.ts";
import { ensurePrivateDir } from "./paths.ts";

const MAX_LOG_BYTES = 1024 * 1024;

/**
 * Records a failure on the agent's path (a hook, `contunium capture`), which
 * has to stay silent towards the agent: one line in `<home>/hook-errors.log`
 * with when, where and what went wrong. Never the tool's input or output;
 * the message is masked too. The log turns over at 1 MB.
 */
export function logFailure(home: string, where: string, error: unknown): void {
  try {
    ensurePrivateDir(home);
    const file = join(home, "hook-errors.log");
    try {
      if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
    } catch {
      // No log yet.
    }
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const line = `${new Date().toISOString()} ${where}: ${redactSecrets(message).text.replace(/\s+/g, " ").slice(0, 300)}\n`;
    appendFileSync(file, line, { mode: 0o600 });
  } catch {
    // Nowhere left to report; stay silent.
  }
}
