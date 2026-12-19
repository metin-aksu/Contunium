// The license texts the build ships with the bundles: Contunium's own, and
// one for each package whose code esbuild put into a bundle (their licenses
// ask for their notices to travel with every copy). A package that ships no
// license file gets the standard text of the license its package.json names,
// under its author's name; for any other license without a file the build stops.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const TEMPLATES = {
  MIT: (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`,
  ISC: (holder) => `ISC License

Copyright (c) ${holder}

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
`,
};

/** The folder of each package that has a file in the bundles, from esbuild's metafile. */
export function bundledPackages(metafile) {
  const roots = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const at = input.lastIndexOf("node_modules/");
    if (at < 0) continue;
    const [scope, name] = input.slice(at + "node_modules/".length).split("/");
    roots.add(input.slice(0, at + "node_modules/".length) + (scope.startsWith("@") ? `${scope}/${name}` : scope));
  }
  return [...roots];
}

/** THIRD_PARTY_LICENSES.txt: each bundled package with its version, license and license text. */
export function thirdPartyLicenses(roots) {
  const packages = roots.map((root) => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const license = typeof pkg.license === "string" ? pkg.license : pkg.license?.type;
    const files = readdirSync(root).filter((file) => /^(licen[cs]e|copying)/i.test(file)).sort();
    let text = files.map((file) => readFileSync(join(root, file), "utf8").trim()).join("\n\n");
    if (!text) {
      const author = typeof pkg.author === "string" ? pkg.author.replace(/\s*[<(].*$/, "") : pkg.author?.name;
      if (!TEMPLATES[license] || !author) throw new Error(`${pkg.name} ${pkg.version} ships no license file and its license (${license}) or author is not one the build can write out`);
      text = `${TEMPLATES[license](author).trim()}\n\n(${pkg.name} ships no license file; this is the standard ${license} text under the author its package.json names.)`;
    }
    return { name: pkg.name, version: pkg.version, license, text };
  });
  packages.sort((a, b) => a.name.localeCompare(b.name));
  const head = "Contunium's bundled files (cli.mjs, hook.mjs, server.mjs) include code from the packages below. Their licenses follow.\n";
  return [head, ...packages.map((p) => `${"=".repeat(72)}\n${p.name} ${p.version} (${p.license})\n${"=".repeat(72)}\n\n${p.text}\n`)].join("\n");
}
