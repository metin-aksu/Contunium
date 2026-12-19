import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pluginHooks } from "../src/hooks/plugin.ts";
import { planWrap, wrapTriggers } from "../src/hooks/wrap.ts";
import { restriction } from "../src/permissions/rules.ts";

// Claude Code matches a hook's `if` the way it matches a deny or ask rule:
// each part of a compound command, past `VAR=value` and wrappers (seen in
// Claude Code 2.1.348). `restriction` reads rules the same way.
const matches = (rule: string, command: string) => restriction({ allow: [], ask: [rule], deny: [] }, { command }) !== null;
const triggered = (command: string) => wrapTriggers().filter((rule) => matches(rule, command));

describe("plugin hooks", () => {
  it("hooks.json is what src/hooks/plugin.ts describes", () => {
    const written = JSON.parse(readFileSync(new URL("../plugin/hooks/hooks.json", import.meta.url), "utf8"));
    expect(written, "plugin/hooks/hooks.json is out of date: run pnpm hooks").toEqual(pluginHooks());
  });

  it("gives every rule its own handler, and no rule twice", () => {
    const rules = wrapTriggers();
    expect(new Set(rules).size).toBe(rules.length);
    expect(pluginHooks().hooks.PreToolUse[0]!.hooks.map((handler) => handler.if)).toEqual(rules);
  });

  it.each([
    "pnpm test",
    "npm t",
    "npm run build",
    "yarn lint",
    "bun test",
    "pnpm run test:unit -- --reporter verbose",
    "CI=1 pnpm test",
    "cd app && pnpm test 2>&1",
    "npx vitest run src/store",
    "pnpm vitest run",
    "pnpm exec tsc --noEmit",
    "bun x jest",
    "bunx vitest",
    "vitest",
    "tsc --noEmit",
    "./node_modules/.bin/eslint src",
    "node_modules/.bin/vitest run",
    "vendor/bin/phpunit",
    "bin/rspec spec/models",
    "pytest -x tests/test_api.py",
    "python -m pytest",
    "python3 -m unittest",
    "python3.12 -m mypy src",
    "uv run pytest",
    "poetry run pytest",
    "pipenv run pytest",
    "ruff check .",
    "cargo test -- --nocapture",
    "go test ./...",
    "make -j8 build",
    "./gradlew test",
    "./mvnw verify",
    "mvn -q verify",
    "dotnet test",
    "bundle exec rspec",
    "deno test",
  ])("starts the hook for %s, once", (command) => {
    expect(planWrap(command)).not.toBeNull();
    expect(triggered(command)).toHaveLength(1);
  });

  it.each(["ls -la", "git status", "git diff HEAD~1", "cat package.json", "rg refund src", "node build.js", "python script.py", "echo done", "docker ps", "curl -s https://example.com", "sed -n 1,20p README.md"])(
    "starts no hook for %s",
    (command) => {
      expect(triggered(command)).toEqual([]);
    },
  );

  it("runs one failure hook for every failed Bash command: a wrapped command matches its tool's filter too, and two matching handlers both run", () => {
    const failure = pluginHooks().hooks.PostToolUseFailure;
    expect(failure).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: expect.stringContaining("hook.mjs"), timeout: expect.any(Number) }] }]);
  });
});
