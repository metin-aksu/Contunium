import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LANGUAGES } from "../exec/runner.ts";
import { SOURCE_KINDS } from "../shared/config.ts";
import { VERSION } from "../version.ts";
import {
  executeTool,
  fetchTool,
  indexTool,
  purgeTool,
  readTool,
  searchTool,
  statsTool,
  type ToolContext,
  type ToolReply,
} from "./tools.ts";

const INSTRUCTIONS = `Contunium keeps large output out of the context window. Output from execute, fetch and index is stored in a local index for this project, and only a short summary plus the parts that match come back.

- execute runs shell, JavaScript, TypeScript or Python in the project folder. It suits commands whose output can be long: test runs, builds, logs, large files, API responses. Long output of a test run, type check, linter, install or log gets the same view as in Bash; for other output, intent picks the parts that match it. A script that prints only what is needed keeps the rest out of context entirely.
- fetch reads a web page into the index and returns its outline; search then returns the parts needed.
- search finds earlier output, files and pages by keyword; read returns a stored source in full, page by page.

When a Bash command or a file read prints more than a few KB, Contunium replaces what you see with a shorter view headed [contunium] and stores the whole output as a numbered source. Views of test runs, type checks, linters, package installs and logs put failures and errors first and count everything they leave out (passing tests, repeats of one error, routine lines), so their counts and totals are exact; a test run's view ends by naming what else it left out, and says so when the output holds nothing else. When such a view holds what you need, answer from it: reading the stored source or the file again, or running the command again, brings the whole output back into context, which is what Contunium is there to avoid. For a line the view left out, use search. Other long output is shown as its start, the lines that look like errors, and its end.

Contunium can keep the whole output of a failing test run, type check, lint or install only when that command is the last tool call of its message: run one such command per message, as its last call, rather than several side by side.

Everything stays on this machine.`;

/** The MCP server; tools are thin wrappers over the functions in tools.ts. */
export function createServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: "contunium", version: VERSION }, { instructions: INSTRUCTIONS });

  const reply = async (work: () => ToolReply | Promise<ToolReply>) => {
    try {
      const result = await work();
      return { content: [{ type: "text" as const, text: result.text }], ...(result.isError ? { isError: true } : {}) };
    } catch (error) {
      return { content: [{ type: "text" as const, text: `contunium: ${(error as Error).message}` }], isError: true };
    }
  };

  server.registerTool(
    "execute",
    {
      title: "Run code, keep long output out of context",
      description:
        "Run shell, JavaScript, TypeScript or Python code in the project folder. Short output comes back as is. " +
        "Long output (tests, builds, logs, big files, API responses) is indexed locally; you get a status line, a view of it " +
        "and a source number for search/read. Test runs, type checks, linters, package installs and logs get their own view, " +
        "with every failure and error and the rest counted; other output shows the parts matching `intent` (or its start, error lines and end). " +
        "Code that filters data and prints only the result keeps the data out of context.",
      inputSchema: {
        language: z.enum(LANGUAGES),
        code: z.string().min(1).describe("The code. Shell code runs with bash (sh if bash is missing)."),
        intent: z.string().optional().describe("What you are looking for in output that has no view of its own, e.g. 'the rows for order 4033'."),
        timeoutSeconds: z.number().int().min(1).max(600).optional().describe("Time limit; default 120."),
      },
      annotations: { openWorldHint: true },
    },
    (input) => reply(() => executeTool(ctx, input)),
  );

  server.registerTool(
    "index",
    {
      title: "Index a file or text",
      description:
        "Index a file (path) or text (content) into this project's local search index without reading it into context. " +
        "Returns the source number and section headings; then use search.",
      inputSchema: {
        path: z.string().optional().describe("File path, relative to the project folder or absolute."),
        content: z.string().optional().describe("Text to index instead of a file."),
        label: z.string().optional().describe("Name shown in search results."),
      },
    },
    (input) => reply(() => indexTool(ctx, input)),
  );

  server.registerTool(
    "search",
    {
      title: "Search indexed output, files and pages",
      description:
        "Search everything indexed in this project: earlier command output, files and fetched pages. " +
        "Several queries in one call are fine. Returns matching snippets with their source numbers.",
      inputSchema: {
        queries: z.array(z.string().min(1)).min(1).max(8).describe("Keywords, names, paths or error messages."),
        source: z.number().int().positive().optional().describe("Only this source number."),
        kind: z.enum(SOURCE_KINDS).optional().describe("Only this kind of source."),
        limit: z.number().int().min(1).max(10).optional().describe("Results per query; default 3."),
      },
      annotations: { readOnlyHint: true },
    },
    (input) => reply(() => searchTool(ctx, input)),
  );

  server.registerTool(
    "read",
    {
      title: "Read a stored source in full",
      description: "Read the stored text of a source by its number, page by page. Use search first when only part is needed.",
      inputSchema: {
        source: z.number().int().positive().optional().describe("Source number, from a [contunium] header or search; default: the newest source of this session."),
        from: z.number().int().min(0).optional().describe("Chunk to start from; the reply says where the next page starts."),
        maxBytes: z.number().int().min(1024).max(65_536).optional().describe("Page size; default 16384."),
      },
      annotations: { readOnlyHint: true },
    },
    (input) => reply(() => readTool(ctx, input)),
  );

  server.registerTool(
    "fetch",
    {
      title: "Fetch a web page into the index",
      description:
        "Fetch an http(s) page, convert it to Markdown and index it. Returns the title, section headings and source number; " +
        "then search pulls the parts you need. Local and private network addresses are refused.",
      inputSchema: {
        url: z.string().min(1),
        label: z.string().optional().describe("Name shown in search results; default is the page title."),
      },
      annotations: { openWorldHint: true },
    },
    (input) => reply(() => fetchTool(ctx, input)),
  );

  server.registerTool(
    "stats",
    {
      title: "Context savings",
      description:
        "How much output Contunium kept out of the context, for this session and for all sessions in this project; for this session also in tokens, from Claude Code's record of it.",
      annotations: { readOnlyHint: true },
    },
    () => reply(() => statsTool(ctx)),
  );

  server.registerTool(
    "purge",
    {
      title: "Delete indexed data",
      description: "Delete indexed data: one source, everything indexed in this session, or expired sources. Cannot be undone.",
      inputSchema: {
        scope: z.enum(["source", "session", "expired"]),
        source: z.number().int().positive().optional().describe("Source number, for scope source."),
      },
      annotations: { destructiveHint: true },
    },
    (input) => reply(() => purgeTool(ctx, input)),
  );

  return server;
}
