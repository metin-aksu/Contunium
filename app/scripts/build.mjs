// Bundles each entry point into one self-contained ESM file in dist/, then
// copies them into plugin/dist/ for the Claude Code plugin.
// Agents install plugins by copying files, with no `npm install` step,
// so nothing in dist/ may need node_modules at run time.
import { build } from "esbuild";
import { chmod, copyFile, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { bundledPackages, thirdPartyLicenses } from "./licenses.mjs";

const entries = {
  cli: "src/cli/main.ts",
  server: "src/mcp/main.ts",
  hook: "src/hooks/main.ts",
};

await rm("dist", { recursive: true, force: true });
const { metafile } = await build({
  entryPoints: entries,
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  // Some bundled dependencies are CommonJS and call require().
  banner: { js: '#!/usr/bin/env node\nimport { createRequire as __contuniumRequire } from "node:module";\nconst require = __contuniumRequire(import.meta.url);' },
  logLevel: "info",
  metafile: true,
});
for (const name of Object.keys(entries)) await chmod(`dist/${name}.mjs`, 0o755);
// The bundles carry other packages' code with their comments stripped: their notices go beside them, with Contunium's own.
await copyFile("../LICENSE", "dist/LICENSE");
await writeFile("dist/THIRD_PARTY_LICENSES.txt", thirdPartyLicenses(bundledPackages(metafile)));

// The plugin folder is what Claude Code copies on install: manifest, hooks,
// MCP definition, these bundles and their licenses, nothing else. A running session may start
// a hook or `contunium capture` from plugin/dist at any moment (this repo's
// local install reads it in place), so each bundle is replaced in one step:
// a copy under a temporary name, renamed over the old file. A capture that
// finds its file missing would lose the command's output.
await mkdir("plugin/dist", { recursive: true });
const bundles = [...Object.keys(entries).map((name) => `${name}.mjs`), "LICENSE", "THIRD_PARTY_LICENSES.txt"];
for (const file of bundles) {
  await copyFile(`dist/${file}`, `plugin/dist/${file}.tmp`);
  await rename(`plugin/dist/${file}.tmp`, `plugin/dist/${file}`);
}
for (const file of await readdir("plugin/dist")) {
  if (!bundles.includes(file)) await rm(`plugin/dist/${file}`, { recursive: true, force: true });
}
