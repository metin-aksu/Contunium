import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compressInstall } from "../src/compress/install.ts";
import { byteLength } from "../src/store/chunker.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));
const INSTALL = readdirSync(FIXTURES).filter((name) => name.startsWith("install-") && name.endsWith(".txt"));

/** Without npm's or pnpm's prefix. */
const body = (line: string) => line.replace(/^npm (?:error|ERR!|warn|WARN)(?: |$)|^\S*node_modules\/\S+ (?:pre|post)?install(?:\$ |: ?)/, "");
const lines = (text: string, pattern: RegExp) => text.split("\n").filter((line) => pattern.test(body(line)));
const counted = (view: string, what: string) =>
  [...view.matchAll(new RegExp(`^… (\\d+) more ${what} not shown$`, "gm"))].reduce((sum, match) => sum + Number(match[1]), 0);

const ERROR = /^\S.*?:\d+:\d+: error: /;
const WARNING = /^\S.*?:\d+:\d+: warning: /;
const PEER = /^ERESOLVE overriding peer dependency$/;
const DEPRECATED = /^deprecated /;
/** What the install did and what failed: these never go. */
const KEPT = /^(?:added \d|\d+ packages are looking|\d+ moderate|Packages: |Done in |\d+ packages installed|code |path |command |A complete log|\d+ warnings? and \d+ errors? generated|make: \*\*\*|gyp ERR! (?:build error|stack Error)|Error: ERR_PNPM_|Failed$)/;

describe("install compressor on real output", () => {
  test("the fixtures cover npm and pnpm: installs, a missing package, a native build that fails, overridden peers", () => {
    expect(INSTALL.length).toBeGreaterThanOrEqual(8);
  });

  describe.each([4096, 2300, 1024])("at %i bytes", (budget) => {
    test.each(INSTALL)("%s: fits, keeps the outcome, and shows or counts every error and warning", (file) => {
      const text = fixture(file);
      const view = compressInstall(text, budget)!;
      expect(view).not.toBeNull();
      expect(byteLength(view)).toBeLessThanOrEqual(budget);
      for (const line of lines(text, KEPT)) expect(view).toContain(line);

      for (const [pattern, what] of [
        [ERROR, "errors?"],
        [WARNING, "compiler warnings?"],
        [PEER, "peer dependency overrides?"],
        [DEPRECATED, "deprecated packages?"],
      ] as const) {
        expect(lines(view, pattern).length + counted(view, what), what).toBe(lines(text, pattern).length);
      }
      // Compiler errors keep the compiler's order.
      const errors = lines(text, ERROR);
      const shown = lines(view, ERROR);
      expect(errors.filter((line) => shown.includes(line))).toEqual(shown);
    });
  });

  test.each(INSTALL.filter((file) => byteLength(fixture(file)) <= 4096))("%s: short output stays as it is", (file) => {
    const text = fixture(file);
    expect(compressInstall(text, 4096)).toBe(text.trim());
  });
});

describe("install compressor: a native build that fails", () => {
  test.each(["install-npm-gyp.txt", "install-pnpm-gyp.txt"])("%s: every compiler error is shown, node-gyp's steps are counted", (file) => {
    const view = compressInstall(fixture(file), 4096)!;
    expect(lines(view, ERROR)).toHaveLength(13);
    expect(view).not.toMatch(/gyp info /);
    expect(view).toMatch(/^… \d+ lines of build steps not shown$/m);
  });

  test("each error keeps the line of code it is about before any note goes in", () => {
    const view = compressInstall(fixture("install-npm-gyp.txt"), 4096)!.split("\n");
    view.forEach((line, i) => {
      if (ERROR.test(body(line))) expect(body(view[i + 1]!), line).toMatch(/^\s+\d+ \| /);
    });
    // With room, the notes come back under their errors.
    const whole = compressInstall(fixture("install-npm-gyp.txt"), 100_000)!;
    expect(whole).toContain(
      "npm error ../src/hash.cc:21:42: error: too few arguments to function call, single argument 'context' was not specified\nnpm error    21 |   Local<String> text = args[0]->ToString();\nnpm error       |                        ~~~~~~~~~~~~~~~~~ ^\nnpm error /home/dev/Library/Caches/node-gyp/24.22.0/include/node/v8-value.h:399:44: note: 'ToString' declared here",
    );
  });

  test("pnpm: the script that ran, how it ended, pnpm's error, and its last progress line stay", () => {
    const view = compressInstall(fixture("install-pnpm-gyp.txt"), 1024)!;
    expect(view).toContain(".../node_modules/native-hash install$ node-gyp rebuild");
    expect(view).toContain(".../node_modules/native-hash install: Failed");
    expect(view).toContain("Error: ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED\n\n  × adding a new package\n  ╰─▶ native-hash@file:native install: `node-gyp rebuild` exited with exit status: 1");
    expect(view).toContain("Progress: resolved 1, reused 0, downloaded 0, added 1, done");
  });

  test("errors left out are counted; the compiler's own count stays", () => {
    const view = compressInstall(fixture("install-npm-gyp.txt"), 1024)!;
    expect(view).toMatch(/^… \d+ more errors not shown$/m);
    expect(view).toContain("npm error 1 warning and 13 errors generated.");
  });
});

describe("install compressor: npm --force", () => {
  test("each overridden peer is shown by its key lines; a block with nothing under its first line is only counted", () => {
    const text = fixture("install-npm-force.txt");
    const view = compressInstall(text, 4096)!;
    for (const line of text.split("\n").filter((line) => /^npm warn (?:While resolving|Could not resolve dependency|peer |Conflicting peer)/.test(line))) {
      expect(view).toContain(line);
    }
    const shown = view.split("\n");
    shown.forEach((line, i) => {
      if (line === "npm warn ERESOLVE overriding peer dependency") expect(shown[i + 1]).toMatch(/^npm warn While resolving: /);
    });
    expect(view).toMatch(/^… 6 more peer dependency overrides not shown$/m);
    expect(view).toContain("added 277 packages, and audited 278 packages in 11s");
  });
});

describe("install compressor: what it leaves alone", () => {
  test("a script's own output that is not a build stays, as other output", () => {
    const text = [
      "npm error code 1",
      "npm error path /home/dev/app/node_modules/sharp",
      "npm error command failed",
      "npm error command sh -c node install/check.js",
      ...Array.from({ length: 40 }, (_, i) => `npm error sharp: checking libvips step ${i}`),
      "npm error sharp: Error: libvips 8.17 is required, found 8.12",
      "npm error A complete log of this run can be found in: /home/dev/.npm/_logs/debug-0.log",
    ].join("\n");
    const view = compressInstall(text, 1024)!;
    expect(view).toContain("npm error command sh -c node install/check.js");
    expect(view).toContain("npm error sharp: Error: libvips 8.17 is required, found 8.12");
    expect(view).not.toContain("checking libvips step 20");
    // npm's prefix is on every line: it does not make every line look like a problem.
    expect(view).not.toContain("Lines that look like problems");
  });

  test("text with nothing of an installer's is left to the caller", () => {
    expect(compressInstall("hello\nworld\n", 4096)).toBeNull();
  });

  test("a huge build is shortened quickly", () => {
    const one = fixture("install-npm-gyp.txt");
    const errors = one.split("\n").filter((line) => line.startsWith("npm error ../src/") || /^npm error\s+\S*\s*\| /.test(line) || line.includes(": note: "));
    const text = [...one.split("\n").slice(0, 40), ...Array.from({ length: 200 }, () => errors).flat(), ...one.split("\n").slice(-14)].join("\n"); // ~2 MB
    const started = performance.now();
    const view = compressInstall(text, 4096)!;
    expect(performance.now() - started).toBeLessThan(2000);
    expect(byteLength(view)).toBeLessThanOrEqual(4096);
    expect(lines(view, ERROR).length + counted(view, "errors?")).toBe(lines(text, ERROR).length);
  });
});
