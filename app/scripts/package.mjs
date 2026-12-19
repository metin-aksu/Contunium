// Makes the npm package, which is also the Claude Code plugin: a marketplace
// entry with an npm source installs this package and loads it as a plugin,
// so the plugin's files sit at its root. It needs no dependencies (the
// bundles carry them), so its package.json lists none, and `npm install -g`
// gives the `contunium` command. Publishes nothing: the result is
// pack/contunium-<version>.tgz, for `npm publish <file>`.
import { execFileSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const app = JSON.parse(await readFile("package.json", "utf8"));
const plugin = JSON.parse(await readFile("plugin/.claude-plugin/plugin.json", "utf8"));
const pack = resolve("pack");
const stage = resolve(pack, "contunium");
// Everything in the plugin folder, so a part added to the plugin cannot be left out of the package.
const files = (await readdir("plugin")).filter((name) => name !== ".DS_Store").sort();
for (const needed of [".claude-plugin", ".mcp.json", "README.md", "dist", "hooks", "skills"]) if (!files.includes(needed)) throw new Error(`plugin/${needed} is missing (run pnpm build first?)`);

await rm(pack, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
for (const entry of files) await cp(`plugin/${entry}`, `${stage}/${entry}`, { recursive: true });
await cp("../LICENSE", `${stage}/LICENSE`);

const manifest = {
  name: app.name,
  version: app.version,
  description: plugin.description,
  keywords: ["claude-code", "claude-code-plugin", ...plugin.keywords],
  license: app.license,
  author: app.author,
  ...(app.repository ? { repository: app.repository, homepage: app.homepage, bugs: app.bugs } : {}),
  type: "module",
  bin: { contunium: "dist/cli.mjs" },
  engines: app.engines,
  files: [...files, "LICENSE"],
};
await writeFile(`${stage}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`);
execFileSync("npm", ["pack", "--pack-destination", pack], { cwd: stage, stdio: "inherit" });
