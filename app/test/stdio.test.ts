import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandbox } from "./helpers.ts";

// Starts the real server process the way an agent does: over stdio, with the
// project given by CLAUDE_PROJECT_DIR. Runs the TypeScript source directly.
describe("MCP server over stdio", () => {
  let box: ReturnType<typeof sandbox>;
  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  it("starts, answers tool calls for the agent's project and shuts down", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["src/mcp/main.ts"],
      cwd: process.cwd(),
      // Run from Claude Code, the tests would otherwise report on the session that runs them.
      env: { ...(process.env as Record<string, string>), CONTUNIUM_HOME: box.home, CLAUDE_PROJECT_DIR: box.project, CLAUDE_CODE_SESSION_ID: "" },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "0" });
    await client.connect(transport);

    const result = (await client.callTool({ name: "execute", arguments: { language: "shell", code: "pwd" } })) as {
      content: Array<{ text: string }>;
    };
    expect(result.content[0]!.text.split("\n")[0]).toMatch(/project$/);

    await client.close();
  }, 20_000);
});
