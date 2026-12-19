import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { classifyOutput, type OutputKind } from "../src/compress/classify.ts";
import { normalizeOutput } from "../src/store/normalize.ts";

const FIXTURES = new URL("./fixtures/output/", import.meta.url);
const fixture = (name: string) => normalizeOutput(readFileSync(new URL(name, FIXTURES), "utf8"));

/**
 * Every fixture, the command that printed it, and its kind with that command
 * and without one. Short outputs whose only mark is an error code need the
 * command; nothing else does.
 */
const CASES: Array<{ file: string; command: string; kind: OutputKind; alone?: OutputKind }> = [
  { file: "vitest-agent-failing.txt", command: "vitest run", kind: "vitest" },
  { file: "vitest-failing.txt", command: "vitest run", kind: "vitest" },
  { file: "vitest-verbose.txt", command: "vitest run --reporter=verbose", kind: "vitest" },
  { file: "vitest-pnpm-test-agent.txt", command: "pnpm test", kind: "vitest" },
  { file: "vitest-repo-check-agent.txt", command: "pnpm check", kind: "vitest" },
  { file: "vitest-repo-passing.txt", command: "pnpm test", kind: "vitest" },
  { file: "vitest-large-agent.txt", command: "vitest run", kind: "vitest" },
  { file: "vitest-large.txt", command: "pnpm test", kind: "vitest" },
  { file: "vitest-large-verbose.txt", command: "vitest run --reporter=verbose", kind: "vitest" },
  { file: "vitest-many-failures-agent.txt", command: "pnpm test", kind: "vitest" },
  { file: "jest-agent-failing.txt", command: "npx jest", kind: "jest" },
  { file: "jest-failing.txt", command: "npx jest", kind: "jest" },
  { file: "jest-verbose.txt", command: "npx jest --verbose", kind: "jest" },
  { file: "jest-npm-test-agent.txt", command: "npm test", kind: "jest" },
  { file: "jest-large-agent.txt", command: "npx jest", kind: "jest" },
  { file: "jest-large.txt", command: "npm test", kind: "jest" },
  { file: "jest-large-verbose.txt", command: "npx jest --verbose", kind: "jest" },
  { file: "jest-many-failures-agent.txt", command: "npm test", kind: "jest" },
  { file: "jest-passing.txt", command: "npx jest src/modules", kind: "jest" },
  { file: "tsc-errors.txt", command: "tsc --noEmit -p .", kind: "tsc" },
  { file: "tsc-errors-pretty.txt", command: "tsc --noEmit -p . --pretty", kind: "tsc" },
  { file: "tsc-large.txt", command: "tsc --noEmit -p .", kind: "tsc" },
  { file: "tsc-large-pretty.txt", command: "tsc --noEmit -p . --pretty", kind: "tsc" },
  { file: "tsc-large-ts5-pretty.txt", command: "npx tsc --noEmit -p . --pretty", kind: "tsc" },
  { file: "coverage-vitest.txt", command: "npx vitest run --coverage", kind: "vitest" },
  { file: "coverage-vitest-agent.txt", command: "npx vitest run --coverage", kind: "vitest" },
  { file: "coverage-jest.txt", command: "npx jest --coverage", kind: "jest" },
  { file: "coverage-jest-agent.txt", command: "npx jest --coverage", kind: "jest" },
  { file: "eslint-problems.txt", command: "npx eslint src", kind: "eslint" },
  { file: "eslint-noconfig.txt", command: "npx eslint src", kind: "eslint" },
  { file: "eslint-large.txt", command: "npx eslint src", kind: "eslint" },
  { file: "install-npm.txt", command: "npm install --save-dev jest eslint @eslint/js globals", kind: "install" },
  { file: "install-npm-gyp.txt", command: "npm install ./native", kind: "install" },
  { file: "install-pnpm-gyp.txt", command: "pnpm add file:native", kind: "install" },
  { file: "install-npm-force.txt", command: "npm install --force react@18", kind: "install" },
  { file: "install-npm-404.txt", command: "npm install --save-dev contunium-no-such-package-zz9", kind: "install", alone: "unknown" },
  { file: "install-pnpm.txt", command: "pnpm add -D vitest typescript @types/node", kind: "install" },
  { file: "install-pnpm-404.txt", command: "pnpm add -D contunium-no-such-package-zz9", kind: "install", alone: "unknown" },
  { file: "install-bun.txt", command: "bun add -d left-pad is-number", kind: "install" },
  { file: "log-app.txt", command: "cat logs/app.log", kind: "log" },
  { file: "log-compose.txt", command: "docker compose logs", kind: "log" },
  { file: "log-nginx-access.txt", command: "tail -n 200 /var/log/nginx/access.log", kind: "log" },
  { file: "log-python.txt", command: "python3 worker.py", kind: "log" },
  { file: "log-java.txt", command: "java Worker.java", kind: "log" },
  { file: "log-go.txt", command: "go run main.go", kind: "log" },
  { file: "log-node.txt", command: "node server.mjs", kind: "log" },
  { file: "log-compose-postgres.txt", command: "docker compose logs --no-color", kind: "log" },
  { file: "other-npm-build-failing.txt", command: "npm run build", kind: "unknown" },
  { file: "other-pnpm-build-failing.txt", command: "pnpm run build", kind: "unknown" },
  { file: "other-git-log.txt", command: "git log --format='%h %ad %s' --date=iso -60", kind: "unknown" },
  { file: "other-find.txt", command: "find src test -type f", kind: "unknown" },
];

describe("classifyOutput on real output", () => {
  test("every fixture has a case", () => {
    const files = readdirSync(FIXTURES).filter((name) => name.endsWith(".txt"));
    expect(files.sort()).toEqual(CASES.map((c) => c.file).sort());
  });

  test.each(CASES)("$file is $kind", ({ file, command, kind, alone }) => {
    const text = fixture(file);
    expect(classifyOutput(text, command)).toBe(kind);
    expect(classifyOutput(text)).toBe(alone ?? kind);
  });

  test("source code is unknown, though it is full of words like error and test", () => {
    for (const file of ["../src/compress/classify.ts", "../src/hooks/handlers.ts", "./hook.test.ts"]) {
      expect(classifyOutput(readFileSync(new URL(file, import.meta.url), "utf8"), `cat ${file}`)).toBe("unknown");
    }
  });
});

describe("classifyOutput: the command helps, the output decides", () => {
  test("output wins over a command that names another tool", () => {
    expect(classifyOutput(fixture("jest-failing.txt"), "npx vitest run")).toBe("jest");
    expect(classifyOutput(fixture("vitest-failing.txt"), "npx jest")).toBe("vitest");
  });

  test("a command alone decides nothing", () => {
    const config = JSON.stringify({ compilerOptions: { strict: true, target: "es2024" }, files: ["a.ts", "b.ts"] }, null, 2);
    expect(classifyOutput(config, "tsc --showConfig")).toBe("unknown");
    expect(classifyOutput("", "vitest run")).toBe("unknown");
  });

  test("a single mark is enough when the command names the tool", () => {
    const tail = " ✓ src/util1.test.ts (8 tests) 3ms\n ✓ src/util2.test.ts (8 tests) 2ms\n";
    expect(classifyOutput(tail)).toBe("unknown");
    expect(classifyOutput(tail, "npx vitest run")).toBe("vitest");
  });

  test("the command is read through wrappers, assignments, runners, redirections and pipes", () => {
    const tail = "\nDone in 4.4s using pnpm v12.29.0\n";
    expect(classifyOutput(tail)).toBe("unknown");
    expect(classifyOutput(`devDependencies:\n+ vitest 5.1.2\n${tail}`)).toBe("install"); // enough marks on its own
    for (const command of [
      "pnpm add -D vitest",
      "cd app && CI=1 timeout 120 pnpm install 2>&1 | tail -5",
      "pnpm -C app install",
      "pnpm --filter web add react",
    ]) {
      expect(classifyOutput(tail, command), command).toBe("install");
    }
    for (const command of ["pnpm run build", "pnpm test", "npm run add"]) {
      expect(classifyOutput(tail, command), command).toBe("unknown");
    }
  });

  test("tools run through npx, pnpm exec, npm x, yarn dlx and node_modules/.bin are recognized", () => {
    const one = "src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.\n";
    expect(classifyOutput(one)).toBe("tsc"); // decisive on its own
    const weak = "  4:10  error  Expected '===' and instead saw '=='  eqeqeq\n";
    expect(classifyOutput(weak)).toBe("unknown");
    for (const command of ["eslint .", "npx eslint .", "pnpm exec eslint src", "npm x eslint src", "yarn dlx eslint .", "./node_modules/.bin/eslint src", "pnpm eslint ."]) {
      expect(classifyOutput(weak, command), command).toBe("eslint");
    }
  });

  test("when two tools printed, the one with more marks wins", () => {
    const both = `${fixture("install-pnpm.txt")}\n${fixture("vitest-agent-failing.txt")}`;
    expect(classifyOutput(both, "pnpm install && pnpm test")).toBe("vitest");
  });

  test("jest printing TypeScript errors stays jest", () => {
    const text = `${fixture("jest-agent-failing.txt")}\n  src/a.ts:1:7 - error TS2322: Type 'string' is not assignable to type 'number'.\n`;
    expect(classifyOutput(text, "npx jest")).toBe("jest");
  });
});

describe("classifyOutput: logs", () => {
  const records = Array.from({ length: 6 }, (_, i) => `2026-12-16T14:0${i}:00.000Z INFO request ${i} done`);
  const noise = Array.from({ length: 20 }, (_, i) => `    at handler${i} (/srv/app/src/h.ts:${i}:1)`);

  test("a few records among many other lines are a log only when the command prints logs", () => {
    const text = [...records, ...noise].join("\n");
    expect(classifyOutput(text)).toBe("unknown");
    expect(classifyOutput(text, "docker compose logs api")).toBe("log");
    expect(classifyOutput(text, "kubectl logs deploy/api --since=1h")).toBe("log");
    expect(classifyOutput(text, "tail -n 500 server.log")).toBe("log");
    expect(classifyOutput(text, "less logs/app.log.1")).toBe("log");
    expect(classifyOutput(text, "node -e 'console.log(1)'")).toBe("unknown");
  });

  test("common record formats count", () => {
    const formats = [
      "2026/12/16 14:03:22 listening on :8080",
      "14:03:22.123 [main] started",
      "Dec 16 14:03:22 host sshd[42]: Accepted publickey",
      "WARNING: low disk space",
      "[ERROR] connection reset",
      "I, [2026-12-16T14:03:22.123456 #42]  INFO -- : Started GET /",
      "I1216 14:03:22.123456       1 main.go:42] ready",
      '{"severity":"INFO","message":"ok"}',
      "level=info msg=ok",
      "web-1  | 2026-12-16 14:03:22 UTC LOG:  ok",
    ];
    const text = Array.from({ length: 40 }, (_, i) => formats[i % formats.length]).join("\n");
    expect(classifyOutput(text)).toBe("log");
  });
});

describe("classifyOutput: size", () => {
  test("a huge output is read from its ends", () => {
    const head = " RUN  v5.1.2 /home/dev/app\n\n";
    const middle = "console output from a test\n".repeat(800_000); // ~21 MB
    const tail = "\n Test Files  1 failed | 18 passed (19)\n      Tests  1 failed | 339 passed (340)\n";
    expect(classifyOutput(head + middle + tail)).toBe("vitest");
  });

  test("a minified one-line file is unknown", () => {
    expect(classifyOutput(`{"a":"${"x".repeat(2_000_000)}"}`)).toBe("unknown");
  });
});
