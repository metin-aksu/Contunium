import { wrapTriggers } from "./wrap.ts";

// The plugin's hooks/hooks.json, described here so that the PreToolUse
// filters follow the command tables in wrap.ts. `pnpm hooks` writes the file;
// test/plugin.test.ts fails while it is out of date.

const COMMAND = 'node "${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs"';
/** Seconds. A hook that takes longer is cancelled and the call goes on unchanged. */
const TIMEOUT = 15;

interface Handler {
  type: "command";
  if?: string;
  command: string;
  timeout: number;
}

const handler = (rule?: string): Handler => ({ type: "command", ...(rule ? { if: rule } : {}), command: COMMAND, timeout: TIMEOUT });

export function pluginHooks() {
  return {
    hooks: {
      // Every Bash call would start a Node process; only commands that may get wrapped do.
      PreToolUse: [{ matcher: "Bash", hooks: wrapTriggers().map(handler) }],
      // Any command or read can produce long output.
      PostToolUse: [{ matcher: "Bash|Read", hooks: [handler()] }],
      // A wrapped command's failure is measured; one that could have been wrapped and was not may get a
      // note. One handler with no filter: a wrapped command also matches its own tool's filter, and two
      // matching handlers both run, which would measure it twice.
      PostToolUseFailure: [{ matcher: "Bash", hooks: [handler()] }],
    },
  };
}
