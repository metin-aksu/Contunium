import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyCut, isSummarizable, isWrapped, lineCutOf, planWrap, shellQuote, shellWords, type WrapPlan, wrapCommand } from "../src/hooks/wrap.ts";
import { DEFAULT_CONFIG } from "../src/shared/config.ts";
import { ProjectStore } from "../src/store/store.ts";
import { sandbox } from "./helpers.ts";

const words = (command: string) => shellWords(command)!;

describe("which commands get wrapped", () => {
  it.each([
    "pnpm test",
    "npm test",
    "npm t",
    "npm run build",
    "yarn lint",
    "bun test",
    "pnpm run test:unit -- --reporter verbose",
    "pnpm typecheck",
    "CI=1 pnpm test",
    "npx vitest run src/store",
    "pnpm vitest run",
    "pnpm exec tsc --noEmit",
    "bun x jest",
    "vitest",
    "jest -t 'refunds the order'",
    "tsc --noEmit",
    "./node_modules/.bin/eslint src",
    "pytest -x tests/test_api.py",
    "python -m pytest",
    "python3.12 -m mypy src",
    "uv run pytest",
    "ruff check .",
    "cargo test -- --nocapture",
    "cargo clippy --all-targets",
    "go test ./...",
    "go vet ./...",
    "make test",
    "make -j8 build",
    "./gradlew test",
    "mvn -q verify",
    "dotnet test",
    "swift build",
    "bundle exec rspec",
    "pnpm install",
    "pnpm add zod",
    "npm ci",
    "npm i -D vitest",
    "yarn add left-pad",
    "bun install",
  ])("wraps %s", (command) => {
    expect(isSummarizable(words(command))).toBe(true);
  });

  it.each([
    "ls -la",
    "git status",
    "cat package.json",
    "pnpm dev",
    "npm start",
    "pnpm run dev",
    "vitest watch",
    "jest --watchAll",
    "pnpm test --watch",
    "tsc -w",
    "cargo run",
    "go run .",
    "make install",
    "make",
    "python script.py",
    "npx create-next-app",
    "node build.js",
    // Run by a path the plugin's hook filters do not list.
    "../gradlew test",
    "tools/bin/pytest",
    "/usr/local/bin/pytest",
  ])("leaves %s alone", (command) => {
    expect(isSummarizable(words(command))).toBe(false);
  });
});

describe("planWrap", () => {
  it("accepts one simple command, an optional cd below and a trailing 2>&1", () => {
    expect(planWrap("  pnpm test  ")).toEqual({ cd: null, command: "pnpm test", written: "pnpm test", label: "pnpm test" });
    expect(planWrap("cd app && pnpm test 2>&1")).toEqual({ cd: "app", command: "pnpm test", written: "pnpm test 2>&1", label: "cd app && pnpm test 2>&1" });
    expect(planWrap("cd packages/api&&go test ./...")).toMatchObject({ cd: "packages/api", command: "go test ./..." });
  });

  it("takes over a blind cut with head or tail, of at least 30 lines", () => {
    expect(planWrap("npx jest 2>&1 | tail -150")).toEqual({
      cd: null,
      command: "npx jest",
      written: "npx jest 2>&1 | tail -150",
      label: "npx jest 2>&1 | tail -150",
      cut: { end: "tail", lines: 150 },
    });
    expect(planWrap("cd app && npm run lint 2>&1 | head -n 200")).toMatchObject({ cd: "app", command: "npm run lint", written: "npm run lint 2>&1 | head -n 200", cut: { end: "head", lines: 200 } });
    expect(planWrap("pnpm test | tail -50")).toMatchObject({ command: "pnpm test", cut: { end: "tail", lines: 50 } });
    expect(planWrap("tsc --noEmit|tail -n80")?.cut).toEqual({ end: "tail", lines: 80 });
    expect(planWrap("vitest run | tail --lines=100")?.cut).toEqual({ end: "tail", lines: 100 });
    expect(planWrap("vitest run | head --lines 30")?.cut).toEqual({ end: "head", lines: 30 });
    expect(planWrap("jest -t 'a | b' | tail -60")).toMatchObject({ command: "jest -t 'a | b'", cut: { end: "tail", lines: 60 } });
  });

  it.each([
    "pnpm test | tail -5",
    "pnpm test 2>&1 | tail -29",
    "pnpm test | tail -n +50",
    "pnpm test | head -n -50",
    "pnpm test | head -c 4000",
    "pnpm test | tail -f",
    "pnpm test | tail",
    "pnpm test | tail -50 2>&1",
    "pnpm test | tail -50 | grep FAIL",
    "pnpm test | grep FAIL",
    "pnpm test | tee out.txt | tail -50",
    "ls -la | tail -50",
    "pnpm test > out.txt",
    "pnpm test && pnpm build",
    "pnpm test; echo done",
    "pnpm test &",
    "pnpm test $(cat args)",
    "pnpm test `cat args`",
    'pnpm test -t "$NAME"',
    "pnpm test # all of them",
    "pnpm test\npnpm build",
    "(pnpm test)",
    "cd /tmp && pnpm test",
    "cd ~/x && pnpm test",
    "cd ../x && pnpm test",
    "cd a/../../x && pnpm test",
    "cd $DIR && pnpm test",
    "pnpm test 'unclosed",
  ])("refuses %j", (command) => {
    expect(planWrap(command)).toBeNull();
  });
});

describe("shellWords", () => {
  it("removes quotes and keeps quoted spaces", () => {
    expect(shellWords(`jest -t 'refunds the order' --reporter="dot"`)).toEqual(["jest", "-t", "refunds the order", "--reporter=dot"]);
    expect(shellWords("a  b\tc")).toEqual(["a", "b", "c"]);
  });
});

describe("wrapCommand", () => {
  it("quotes every value it adds and is recognized afterwards", () => {
    const plan = planWrap("jest -t 'it works'")!;
    const command = wrapCommand(plan, { node: "/opt/my node/bin/node", cli: "/plugins/it's/cli.mjs", projectRoot: "/repo", sessionId: "s 1" });
    expect(command).toBe(
      `set -o pipefail; jest -t 'it works' 2>&1 | '/opt/my node/bin/node' '/plugins/it'\\''s/cli.mjs' capture --project '/repo' --session 's 1' --label 'jest -t '\\''it works'\\'''`,
    );
    expect(isWrapped(command)).toBe(true);
    expect(isWrapped("pnpm test")).toBe(false);
    expect(isWrapped("set -o pipefail; pnpm test | tee out.txt")).toBe(false);
    expect(planWrap(command)).toBeNull();
    expect(lineCutOf(command)).toBeUndefined();
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });

  it("hands a cut to capture, without pipefail: the pipeline exits as the agent's would have", () => {
    const plan = planWrap("npx jest 2>&1 | tail -150")!;
    const command = wrapCommand(plan, { node: "/usr/bin/node", cli: "/p/cli.mjs", projectRoot: "/repo", sessionId: "s1" });
    expect(command).toBe(`npx jest 2>&1 | '/usr/bin/node' '/p/cli.mjs' capture --project '/repo' --session 's1' --tail 150 --label 'npx jest 2>&1 | tail -150'`);
    expect(isWrapped(command)).toBe(true);
    expect(lineCutOf(command)).toEqual({ end: "tail", lines: 150 });
    expect(planWrap(command)).toBeNull();
    // An agent's own pipe into capture without a cut is not one of ours.
    expect(isWrapped(`npx jest 2>&1 | '/usr/bin/node' '/p/cli.mjs' capture --project '/repo' --label 'x'`)).toBe(false);
  });
});

describe("applyCut", () => {
  it("keeps what head -n and tail -n print", () => {
    expect(applyCut("a\nb\nc\nd\n", { end: "tail", lines: 2 })).toBe("c\nd\n");
    expect(applyCut("a\nb\nc\nd", { end: "tail", lines: 2 })).toBe("c\nd");
    expect(applyCut("a\nb\nc\nd\n", { end: "head", lines: 2 })).toBe("a\nb\n");
    expect(applyCut("a\nb\n", { end: "head", lines: 5 })).toBe("a\nb\n");
    expect(applyCut("", { end: "tail", lines: 5 })).toBe("");
    for (const text of ["1\n2\n3\n4\n5\n", "1\n2\n3\n4\n5"]) {
      for (const end of ["head", "tail"] as const) {
        const real = spawnSync(end, ["-n", "3"], { input: text, encoding: "utf8" }).stdout;
        expect(applyCut(text, { end, lines: 3 })).toBe(real);
      }
    }
  });
});

describe("a wrapped command in a real shell", () => {
  let box: ReturnType<typeof sandbox>;
  beforeEach(() => {
    box = sandbox();
    writeFileSync(
      join(box.project, "fail.mjs"),
      `for (let i = 0; i < 3000; i++) console.log(i === 1500 ? "FAIL src/refund.test.ts > refunds the order" : "ok test " + i);\nconsole.error("1 failed");\nprocess.exit(3);\n`,
    );
    writeFileSync(join(box.project, "pass.mjs"), `console.log("12 passed");\n`);
  });
  afterEach(() => box.cleanup());

  const shells = ["bash", "zsh"].filter((shell) => spawnSync(shell, ["-c", "true"]).status === 0);
  const run = (shell: string, script: string, cut?: WrapPlan["cut"]) => {
    const command = wrapCommand(
      { cd: null, command: `node ${script}`, written: `node ${script}`, label: `node ${script}`, ...(cut ? { cut } : {}) },
      { node: process.execPath, cli: resolve("src/cli/main.ts"), projectRoot: box.project, sessionId: "s1" },
    );
    return spawnSync(shell, ["-c", command], { cwd: box.project, encoding: "utf8", env: { ...process.env, CONTUNIUM_HOME: box.home } });
  };

  it.each(shells)("keeps the exit status and prints the summary in %s", (shell) => {
    const result = run(shell, "fail.mjs");
    expect(result.status).toBe(3);
    expect(result.stdout).toMatch(/^\[contunium\] Output was \d+ KB \(3001 lines\); the full text is indexed as source #1\./);
    expect(result.stdout).toContain("FAIL src/refund.test.ts > refunds the order");
    expect(result.stdout).toContain("1 failed"); // stderr went through the pipe too
    expect(result.stderr).toBe("");
    const store = ProjectStore.open({ projectRoot: box.project, home: box.home, config: DEFAULT_CONFIG });
    try {
      expect(store.getSource(1)).toMatchObject({ label: "node fail.mjs", sessionId: "s1" });
      expect(store.readSource(1)!.text).toContain("ok test 2999\n1 failed");
    } finally {
      store.close();
    }
  }, 20_000);

  it.each(shells)("with the agent's tail, exits as its pipeline would have and shows the view in place of the cut in %s", (shell) => {
    const result = run(shell, "fail.mjs", { end: "tail", lines: 150 });
    expect(result.status).toBe(spawnSync(shell, ["-c", "node fail.mjs 2>&1 | tail -150"], { cwd: box.project }).status);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^\[contunium\] Output was \d+ KB \(3001 lines, in place of its last 150\); the full text is indexed as source #1\./);
    expect(result.stdout).toContain("FAIL src/refund.test.ts > refunds the order"); // line 1500: the tail would have cut it
  }, 20_000);

  it.each(shells)("cuts short output as the agent asked in %s", (shell) => {
    writeFileSync(join(box.project, "short.mjs"), `for (let i = 1; i <= 50; i++) console.log("line " + i);\nprocess.exit(1);\n`);
    const result = run(shell, "short.mjs", { end: "head", lines: 30 });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
  }, 20_000);

  it.each(shells)("passes short output through with exit 0 in %s", (shell) => {
    const result = run(shell, "pass.mjs");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("12 passed\n");
  }, 20_000);
});
