import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
// @ts-expect-error: a plain build script, without types.
import { bundledPackages, thirdPartyLicenses } from "../scripts/licenses.mjs";

let base: string;
beforeEach(() => (base = mkdtempSync(join(tmpdir(), "contunium-licenses-"))));
afterEach(() => rmSync(base, { recursive: true, force: true }));

function pkg(name: string, json: Record<string, unknown>, files: Record<string, string> = {}): string {
  const root = join(base, "node_modules", ".pnpm", "x", "node_modules", name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, version: "1.0.0", ...json }));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
  return root;
}

it("finds each bundled package once, scoped ones too", () => {
  const metafile = {
    inputs: {
      "src/mcp/main.ts": {},
      "node_modules/.pnpm/zod@4/node_modules/zod/v4/index.js": {},
      "node_modules/.pnpm/zod@4/node_modules/zod/v4/core.js": {},
      "node_modules/.pnpm/sdk@1/node_modules/@modelcontextprotocol/sdk/dist/server.js": {},
    },
  };
  expect(bundledPackages(metafile).sort()).toEqual(["node_modules/.pnpm/sdk@1/node_modules/@modelcontextprotocol/sdk", "node_modules/.pnpm/zod@4/node_modules/zod"]);
});

it("writes each package's own license file, sorted by name", () => {
  const text: string = thirdPartyLicenses([pkg("zod", { license: "MIT" }, { LICENSE: "MIT License\n\nCopyright (c) Colin McDonnell\n" }), pkg("he", { license: "MIT" }, { "LICENSE-MIT.txt": "Copyright Mathias Bynens\n" })]);
  expect(text.indexOf("he 1.0.0 (MIT)")).toBeLessThan(text.indexOf("zod 1.0.0 (MIT)"));
  expect(text).toContain("Copyright (c) Colin McDonnell");
  expect(text).toContain("Copyright Mathias Bynens");
});

it("writes the standard text under the author when a package ships no license file, and stops when it cannot", () => {
  const text: string = thirdPartyLicenses([pkg("boolbase", { license: "ISC", author: "Felix Boehm <me@example.com>" })]);
  expect(text).toContain("ISC License\n\nCopyright (c) Felix Boehm\n");
  expect(text).toContain("(boolbase ships no license file; this is the standard ISC text under the author its package.json names.)");
  expect(text).not.toContain("example.com");
  expect(thirdPartyLicenses([pkg("nhm", { license: "MIT", author: { name: "Ron S." } })])).toContain("Copyright (c) Ron S.");
  expect(() => thirdPartyLicenses([pkg("odd", { license: "Apache-2.0", author: "Someone" })])).toThrow("odd 1.0.0 ships no license file");
  expect(() => thirdPartyLicenses([pkg("anon", { license: "MIT" })])).toThrow("anon 1.0.0 ships no license file");
});
