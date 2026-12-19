import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPermissionRules } from "../permissions/settings.ts";
import { loadConfig } from "../shared/config.ts";
import { logFailure } from "../shared/errorlog.ts";
import { contuniumHome, findProjectRoot } from "../shared/paths.ts";
import { nodeSupported, OldNodeError } from "../store/sqlite.ts";
import { ProjectStore } from "../store/store.ts";
import { handleHook, type HookPayload } from "./handlers.ts";
import { placeInResponse, transcriptOf } from "./response.ts";

// Claude Code runs this once per hook event: the event arrives as JSON on
// stdin, a reply goes to stdout. Whatever goes wrong, the hook exits 0 with
// no output, so the agent carries on as if Contunium were not installed.

const env = process.env;
const home = contuniumHome(env);
// Bundled next to this file as dist/cli.mjs; absent when running from source.
const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
let payload: HookPayload = {};

try {
  payload = parsePayload(await readStdin());
  // Without node:sqlite there is nothing to do: no wrapping, no summary; the error log tells `contunium doctor` which Node.js ran us.
  if (!nodeSupported()) throw new OldNodeError();
  const workDir = resolve(env.CLAUDE_PROJECT_DIR || (typeof payload.cwd === "string" ? payload.cwd : "") || process.cwd());
  const projectRoot = findProjectRoot(workDir);
  const config = loadConfig(home);
  let store: ProjectStore | undefined;
  try {
    const output = handleHook(payload, {
      config,
      projectRoot,
      store: () => {
        // Opened on demand: most events need no database at all.
        store ??= ProjectStore.open({ projectRoot, home, config });
        return store;
      },
      capture: existsSync(cli) ? { node: process.execPath, cli } : undefined,
      permissions: () => loadPermissionRules({ env, projectDir: workDir, home: homedir() }),
      lastCallOfResponse: (event) => {
        const transcript = transcriptOf(event);
        const place = transcript && typeof event.tool_use_id === "string" ? placeInResponse(transcript, event.tool_use_id) : null;
        return place !== null && place.index === place.count - 1;
      },
    });
    if (output) process.stdout.write(JSON.stringify(output));
  } finally {
    store?.close();
  }
} catch (error) {
  const event = [payload.hook_event_name, payload.tool_name].filter((part) => typeof part === "string").join(" ") || "unknown event";
  logFailure(home, event, error);
}
process.exitCode = 0;

function readStdin(): Promise<string> {
  return new Promise((done, fail) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (text += chunk));
    process.stdin.on("end", () => done(text));
    process.stdin.on("error", fail);
  });
}

function parsePayload(text: string): HookPayload {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's message quotes the input, which may hold tool output.
    throw new Error("stdin is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("stdin is not a JSON object");
  return value as HookPayload;
}
