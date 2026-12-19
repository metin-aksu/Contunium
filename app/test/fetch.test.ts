import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchPage } from "../src/fetch/fetch.ts";

const page = `<!doctype html><html><head><title>Guide &amp; Notes</title><style>.x{}</style>
<script>console.log("tracking")</script></head><body><nav>Home | Docs</nav>
<h1>Install</h1><p>Run <code>pnpm add contunium</code>.</p><h2>macOS</h2><p>Use Node 24.</p>
<footer>© footer text</footer></body></html>`;

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    switch (req.url) {
      case "/page":
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(page);
      case "/gzip":
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        return res.end(gzipSync("compressed body"));
      case "/json":
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"a":1,"b":[1,2]}');
      case "/redirect":
        res.writeHead(302, { location: "/page" });
        return res.end();
      case "/loop":
        res.writeHead(302, { location: "/loop" });
        return res.end();
      case "/image":
        res.writeHead(200, { "content-type": "image/png" });
        return res.end(Buffer.alloc(10));
      case "/big":
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end("x".repeat(200_000));
      case "/slow":
        return; // never answers
      default:
        res.writeHead(404, { "content-type": "text/plain" });
        return res.end("missing");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const get = (path: string, options = {}) => fetchPage(`${base}${path}`, { allowPrivate: true, ...options });

describe("fetchPage", () => {
  it("turns HTML into Markdown without scripts, styles, navigation and footers", async () => {
    const result = await get("/page");
    expect(result.title).toBe("Guide & Notes");
    expect(result.format).toBe("markdown");
    expect(result.text).toContain("# Install");
    expect(result.text).toContain("## macOS");
    expect(result.text).toContain("`pnpm add contunium`");
    expect(result.text).not.toMatch(/tracking|footer text|Home \| Docs|\.x\{\}/);
  });

  it("follows redirects and reports the final URL", async () => {
    const result = await get("/redirect");
    expect(result.finalUrl).toBe(`${base}/page`);
  });

  it("stops redirect loops", async () => {
    await expect(get("/loop")).rejects.toThrow(/Too many redirects/);
  });

  it("decompresses gzip and pretty-prints JSON", async () => {
    expect((await get("/gzip")).text).toBe("compressed body");
    expect((await get("/json")).text).toBe('{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}');
  });

  it("refuses binary content, errors, oversized and slow pages", async () => {
    await expect(get("/image")).rejects.toThrow(/image\/png, not text/);
    await expect(get("/nope")).rejects.toThrow(/HTTP 404/);
    await expect(get("/big", { maxBytes: 100_000 })).rejects.toThrow(/larger than/);
    await expect(get("/slow", { timeoutMs: 300 })).rejects.toThrow(/in time|too long/);
  });

  it("refuses the same local server when private addresses are not allowed", async () => {
    await expect(fetchPage(`${base}/page`)).rejects.toThrow(/local or private/);
  });
});
