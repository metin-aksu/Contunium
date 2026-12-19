import { runCli } from "./run.ts";
import { readInput } from "./stdin.ts";

process.exitCode = await runCli(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readStdin: async (options = {}) => {
    if (process.stdin.isTTY) return { text: "" };
    return readInput(process.stdin, { maxBytes: options.maxBytes, signals: options.stopOnSignal ? process : undefined });
  },
  cwd: process.cwd(),
  env: process.env,
});
