import { existsSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../src/mcp/server.ts";
import { type ExecuteInput, executeTool } from "../src/mcp/tools.ts";
import type { RuleSet } from "../src/permissions/rules.ts";
import { FAILED_OUTPUT_BYTES, PERSISTED_PREVIEW_BYTES } from "../src/shared/bash-output.ts";
import { DEFAULT_CONFIG } from "../src/shared/config.ts";
import { ProjectStore } from "../src/store/store.ts";
import { sandbox } from "./helpers.ts";

let http: Server;
let baseUrl: string;

beforeAll(async () => {
  http = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><head><title>API Docs</title></head><body><h1>Auth</h1><p>Use a bearer header.</p><h2>Refresh</h2><p>Tokens expire hourly.</p></body></html>");
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(() => {
  http.closeAllConnections();
  http.close();
});

describe("MCP server", () => {
  let box: ReturnType<typeof sandbox>;
  let store: ProjectStore;
  let client: Client;
  const config = { ...DEFAULT_CONFIG, allowPrivateFetch: true };

  beforeEach(async () => {
    box = sandbox();
    store = ProjectStore.open({ projectRoot: box.project, home: box.home, config });
    const server = createServer({ store, projectRoot: box.project, workDir: box.project, sessionId: "test-session", config });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
  });
  afterEach(async () => {
    await client.close();
    store.close();
    box.cleanup();
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: result.content.map((c) => c.text).join("\n"), isError: result.isError === true };
  };

  it("lists its tools and gives the agent instructions", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["execute", "fetch", "index", "purge", "read", "search", "stats"]);
    expect(client.getInstructions()).toContain("keeps large output out of the context window");
    // Claude Code passes on at most 2,048 characters of a server's instructions.
    expect(client.getInstructions()!.length).toBeLessThanOrEqual(2048);
  });

  it("returns short output as is", async () => {
    const { text } = await call("execute", { language: "shell", code: "echo hello" });
    expect(text).toMatch(/^hello\n\[exit 0 · \d+ ms\]$/);
  });

  it("indexes long output and returns the parts matching the intent", async () => {
    const code = `for i in $(seq 1 3000); do echo "ok test number $i passed"; done; echo "FAIL src/refund.test.ts expected 100 received 0"`;
    const { text } = await call("execute", { language: "shell", code, intent: "refund failure" });
    expect(text).toMatch(/indexed as source #1/);
    expect(text).toContain("FAIL src/refund.test.ts expected 100 received 0");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(config.replyBytes + 200);

    const search = await call("search", { queries: ["refund"] });
    expect(search.text).toContain("#1");
    expect(search.text).toContain("received 0");
  });

  it("shows the start, the end and stderr of a long failing run without an intent", async () => {
    const code = `for i in $(seq 1 2000); do echo "line $i"; done; echo "fatal: disk full" >&2; exit 2`;
    const { text } = await call("execute", { language: "shell", code });
    expect(text).toMatch(/^\[exit 2 ·/);
    expect(text).toContain("Start:\nline 1\n");
    expect(text).toContain("End of stderr:\nfatal: disk full");
    expect(text).toContain("line 2000");
  });

  it("shows long output masked, as it is stored", async () => {
    const token = ["gh", "p_", "0123456789abcdefghijABCDEFGHIJ012345"].join("");
    const code = `for i in $(seq 1 1000); do echo "line $i"; done; echo "pushing with ${token}"; echo "fatal: ${token} rejected" >&2; exit 1`;
    const { text } = await call("execute", { language: "shell", code });
    expect(text).toContain("(2 secrets masked)");
    expect(text).toContain("pushing with [REDACTED:github-token]");
    expect(text).toContain("fatal: [REDACTED:github-token] rejected");
    expect(text).not.toContain(token);
  });

  it("shortens Vitest output with the Vitest compressor, stderr included", async () => {
    const fixture = new URL("./fixtures/output/vitest-large.txt", import.meta.url).pathname;
    const code = `cat '${fixture}' >&2; exit 1`; // Vitest prints its failures on stderr
    const { text } = await call("execute", { language: "shell", code });
    expect(text).toMatch(/^\[exit 1 ·/);
    expect(text).toContain("⎯⎯⎯ Failed Tests 7 ⎯⎯⎯");
    expect(text).toContain(" ❯ src/orders/pricing.ts:11:102");
    expect(text).not.toContain("End of stderr:");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(config.replyBytes);

    // An intent does not replace the view: matching parts would leave out failures the view keeps.
    for (const intent of ["kubernetes", "failing tests and their errors"]) {
      const withIntent = await call("execute", { language: "shell", code, intent });
      expect(withIntent.text).toContain("⎯⎯⎯ Failed Tests 7 ⎯⎯⎯");
      expect(withIntent.text).not.toContain("Parts matching");
      expect(withIntent.text).not.toContain("Nothing matched");
    }
  });

  it("indexes a file and reads it back page by page", async () => {
    const doc = Array.from({ length: 40 }, (_, i) => `## Section ${i}\n\n${"text ".repeat(200)}\n`).join("\n");
    writeFileSync(join(box.project, "guide.md"), `# Guide\n\n${doc}`);
    const indexed = await call("index", { path: "guide.md" });
    expect(indexed.text).toMatch(/^Indexed guide\.md as source #1: /);
    expect(indexed.text).toContain("Sections: Guide · Section 0 · Section 1");

    const page = await call("read", { source: 1, maxBytes: 4096 });
    expect(page.text).toMatch(/^\[source #1 · file · guide\.md · chunks 0–\d+ of \d+/);
    expect(page.text).toMatch(/\[continues: read\(source: 1, from: \d+\)\]$/);
  });

  it("reads the newest source of the session when the number is left out", async () => {
    expect((await call("read", {})).text).toBe("Nothing is stored for this project yet.");
    store.index({ kind: "output", label: "npm test", content: "test output\n", sessionId: "test-session" });
    store.index({ kind: "output", label: "other session", content: "other output\n", sessionId: "someone-else" });
    // An agent that has not loaded the schema guesses its own parameters; they are ignored.
    expect((await call("read", { intent: "all errors" })).text).toMatch(/^\[source #1 · output · npm test · .*\]\ntest output$/);
    store.close();
    store = ProjectStore.open({ projectRoot: box.project, home: box.home, config });
    const lone = createServer({ store, projectRoot: box.project, workDir: box.project, sessionId: "new-session", config });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await lone.connect(serverSide);
    const other = new Client({ name: "test", version: "0" });
    await other.connect(clientSide);
    // A session with nothing stored reads the project's newest source.
    const result = (await other.callTool({ name: "read", arguments: {} })) as { content: Array<{ text: string }> };
    expect(result.content[0]!.text).toContain("other session");
    await other.close();
  });

  it("rejects bad input with an error the agent can act on", async () => {
    expect((await call("index", { path: "a", content: "b" })).isError).toBe(true);
    expect((await call("read", { source: 99 })).text).toContain("no source #99");
    expect((await call("purge", { scope: "source" })).isError).toBe(true);
    expect((await call("index", { path: "missing.txt" })).isError).toBe(true);
  });

  it("searches several queries at once", async () => {
    await call("index", { content: "alpha deploy notes", label: "a" });
    await call("index", { content: "beta rollback notes", label: "b" });
    const { text } = await call("search", { queries: ["deploy", "rollback", "zebra"] });
    expect(text).toContain("## deploy\n[#1 a · chunk 0]");
    expect(text).toContain("## rollback\n[#2 b · chunk 0]");
    expect(text).toContain("## zebra\n(no matches)");
  });

  it("fetches a page into the index", async () => {
    const { text } = await call("fetch", { url: `${baseUrl}/docs` });
    expect(text).toContain('Fetched http://127.0.0.1');
    expect(text).toContain('("API Docs") as source #1');
    expect(text).toContain("Sections: Auth · Refresh");
    expect((await call("search", { queries: ["expire hourly"] })).text).toContain("Tokens expire hourly.");
  });

  it("masks a key in the URL it repeats", async () => {
    const token = ["gh", "p_", "0123456789abcdefghijABCDEFGHIJ012345"].join("");
    const { text } = await call("fetch", { url: `${baseUrl}/docs?access_token=${token}` });
    expect(text).toContain("access_token=[REDACTED:github-token]");
    expect(text).not.toContain(token);
  });

  it("counts savings against what the Bash tool would have shown, and keeps within its 2 KB preview past 30,000 characters", async () => {
    const lines = (n: number, end = "") => `seq 1 ${n} | while read i; do printf 'row %095d\\n' $i; done${end}`; // 100 bytes a line
    const last = () => store.stats("test-session").savings;
    let before = { rawBytes: 0, contextBytes: 0 };
    const counted = () => {
      const now = last();
      const delta = { rawBytes: now.rawBytes - before.rawBytes, contextBytes: now.contextBytes - before.contextBytes };
      before = now;
      return delta;
    };

    // 20,000 bytes: the Bash tool would have shown all of it.
    await call("execute", { language: "shell", code: lines(200) });
    expect(counted().rawBytes).toBe(20_000);

    // 40,000 bytes: the Bash tool would have shown a 2 KB preview, and the reply is no longer.
    const long = await call("execute", { language: "shell", code: lines(400) });
    expect(Buffer.byteLength(long.text)).toBeLessThanOrEqual(PERSISTED_PREVIEW_BYTES);
    expect(counted()).toEqual({ rawBytes: PERSISTED_PREVIEW_BYTES, contextBytes: Buffer.byteLength(long.text) });

    // A failing command: the Bash tool would have shown its output cut to about 10,000 characters.
    const failed = await call("execute", { language: "shell", code: lines(400, "; exit 1") });
    expect(failed.text).toMatch(/^\[exit 1 ·/);
    expect(counted().rawBytes).toBe(FAILED_OUTPUT_BYTES);
  });

  it("reports savings for the session", async () => {
    await call("execute", { language: "shell", code: "for i in $(seq 1 2500); do echo row $i; done" }); // 22 KB, under Bash's 30,000
    const { text } = await call("stats");
    expect(text).toMatch(/This session: [89]\d(\.\d)?% of \d+(\.\d)? KB kept out of context over 1 tool call\b/);
  });

  it("purges what this session indexed", async () => {
    await call("index", { content: "temporary", label: "t" });
    expect((await call("purge", { scope: "session" })).text).toBe("Deleted 1 source. This cannot be undone.");
  });
});

describe("execute and the user's permission rules", () => {
  let box: ReturnType<typeof sandbox>;
  let store: ProjectStore;

  beforeEach(() => {
    box = sandbox();
    store = ProjectStore.open({ projectRoot: box.project, home: box.home, config: DEFAULT_CONFIG });
  });
  afterEach(() => {
    store.close();
    box.cleanup();
  });

  const run = (code: string, partial: Partial<RuleSet>, language: ExecuteInput["language"] = "shell") =>
    executeTool(
      {
        store,
        projectRoot: box.project,
        workDir: box.project,
        sessionId: "s1",
        config: DEFAULT_CONFIG,
        permissions: () => ({ allow: [], ask: [], deny: [], ...partial }),
      },
      { language, code },
    );

  it("refuses shell code a deny rule covers, without running any of it", async () => {
    const reply = await run("touch ran && rm -rf build", { deny: ["Bash(rm *)"] });
    expect(reply).toEqual({ text: 'Not run: "rm -rf build" matches the deny rule Bash(rm *) in your Claude Code settings.', isError: true });
    expect(existsSync(join(box.project, "ran"))).toBe(false);
  });

  it("refuses shell code an ask rule covers, and says where it can be approved", async () => {
    const reply = await run("git status\ngit push origin main", { ask: ["Bash(git push *)"] });
    expect(reply.isError).toBe(true);
    expect(reply.text).toBe(
      'Not run: "git push origin main" matches the ask rule Bash(git push *) in your Claude Code settings, so it needs your approval. Claude Code asks for it when the command runs through its Bash tool.',
    );
  });

  it("runs shell code no rule restricts, and does not check other languages", async () => {
    expect((await run("echo fine", { deny: ["Bash(rm *)"], allow: ["Bash(echo *)"] })).text).toMatch(/^fine\n\[exit 0/);
    expect((await run("console.log('rm -rf build')", { deny: ["Bash(rm *)", "Bash"] }, "javascript")).text).toMatch(/^rm -rf build\n\[exit 0/);
  });
});
