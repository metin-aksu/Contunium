import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { MIN_CLAUDE_CODE, VERSION } from "../src/version.ts";

test("VERSION matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(VERSION).toBe(pkg.version);
});

test("the plugin manifest has the same version", () => {
  const plugin = JSON.parse(readFileSync(new URL("../plugin/.claude-plugin/plugin.json", import.meta.url), "utf8")) as { version: string; engines: { "claude-code": string } };
  expect(plugin.version).toBe(VERSION);
  expect(plugin.engines["claude-code"]).toBe(`>=${MIN_CLAUDE_CODE}`);
});

test("the package, the plugin and the repository say the same license", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { license: string };
  const plugin = JSON.parse(readFileSync(new URL("../plugin/.claude-plugin/plugin.json", import.meta.url), "utf8")) as { license: string };
  const license = readFileSync(new URL("../../LICENSE", import.meta.url), "utf8");
  expect([pkg.license, plugin.license]).toEqual(["MIT", "MIT"]);
  expect(license.split("\n").slice(0, 3)).toEqual(["MIT License", "", "Copyright (c) 2026 Metin Aksu"]);
});
