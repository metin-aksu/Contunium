import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { loadPermissionRules } from "../permissions/settings.ts";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "../shared/config.ts";
import { logFailure } from "../shared/errorlog.ts";
import { contuniumHome, findProjectRoot } from "../shared/paths.ts";
import { ProjectStore } from "../store/store.ts";
import { createServer } from "./server.ts";
import { transcriptPath } from "../usage/transcript.ts";

// stdout carries the MCP protocol: anything else written there breaks the
// connection, so diagnostics go to stderr only.

const env = process.env;
const workDir = resolve(env.CONTUNIUM_PROJECT_DIR || env.CLAUDE_PROJECT_DIR || process.cwd());
const projectRoot = findProjectRoot(workDir);
const home = contuniumHome(env);

let store: ProjectStore;
try {
  const config = loadConfig(home);
  store = ProjectStore.open({ projectRoot, home, config });
  const server = createServer({
    store,
    projectRoot,
    workDir,
    // Claude Code 2.1.154 and later name the session; hooks record its savings under the same id.
    sessionId: env.CONTUNIUM_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || `mcp-${randomUUID()}`,
    transcriptOf: (sessionId) => transcriptPath(sessionId, env),
    config,
    permissions: () => loadPermissionRules({ env, projectDir: workDir, home: homedir() }),
  });
  await server.connect(new StdioServerTransport());
} catch (error) {
  logFailure(home, "MCP server", error);
  process.stderr.write(`contunium: could not start the MCP server: ${(error as Error).message}\n`);
  process.exit(1);
}

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);
