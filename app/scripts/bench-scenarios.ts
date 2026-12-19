// The tasks `scripts/bench.ts` gives an agent with Contunium on and off.
//
// Each runs in a fresh project made of the ones the large fixtures were
// recorded in (test/fixtures/output/projects.mjs), with the same tool versions
// installed: the agent runs the real Vitest, Jest, tsc and ESLint, on source
// files that hold what their output names, and any flag it adds works. An
// earlier version printed the recorded output from stand-ins under
// node_modules/.bin: Opus read them, compared the two recorded versions and
// said the results did not come from the project.
//
// A run succeeds when the agent's final answer holds every fact: each is a
// pattern for something only the whole output tells (a failing test's name,
// a count, a cause), matched case-insensitively.

export interface Scenario {
  name: string;
  /** What the run measures, for the report. */
  about: string;
  prompt: string;
  /** Folders projects.mjs writes, merged into the project; their devDependencies are installed. */
  projects: string[];
  /** package.json scripts. */
  scripts?: Record<string, string>;
  /** Tools the agent may call by name (`npx jest`): a call that names one asks for its output again. */
  tools?: string[];
  /** The recorded outputs of those tools (test/fixtures/output): the facts are checked against them. */
  recorded?: string[];
  /** Files written as given, over the projects' own. */
  files?: Record<string, string>;
  /** Other files: path in the project → recorded output to copy there, its /home/dev/<name> made the project's folder. */
  copies?: Record<string, string>;
  facts: { name: string; pattern: RegExp }[];
}

const fact = (name: string, pattern: RegExp = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")) => ({ name, pattern });
const NO_FILES = "Do not edit or open any files.";

export const SCENARIOS: Scenario[] = [
  {
    name: "vitest",
    about: "Vitest run, 154 files, 7 failing tests, a file that cannot load and an unhandled error (agent reporter, 7 KB)",
    prompt: `Run \`npm test\` once and tell me which tests fail and why: for each failing test give its file, its name and the error. Also say if anything else went wrong. ${NO_FILES}`,
    projects: ["vitest/store"],
    scripts: { test: "vitest run" },
    tools: ["vitest"],
    recorded: ["vitest-large-agent.txt"],
    facts: [
      fact("created open with totals"),
      fact("email in time"),
      fact("no coupon"),
      fact("tax rate", /tax uses the rate|sku prefix/i),
      fact("red", /\bred\b/i),
      fact("shoe", /\bshoe\b/i),
      fact("hat", /\bhat\b/i),
      fact("missing csv module", /csv/i),
      fact("unhandled error", /sync worker|connection refused|5432/i),
    ],
  },
  {
    name: "jest",
    about: "Jest run, 154 files, 10 failing tests and a file that cannot load (agent reporter, 19 KB)",
    prompt: `Run \`npx jest\` once and tell me which tests fail and why: for each failing test give its file, its name and the error. ${NO_FILES}`,
    projects: ["jest/store"],
    scripts: { test: "jest" },
    tools: ["jest"],
    recorded: ["jest-large-agent.txt"],
    facts: [
      fact("created open with totals"),
      fact("email in time"),
      fact("pdf header"),
      fact("coupon takes its percent off", /coupon takes its percent|percent off/i),
      fact("no coupon"),
      fact("tax rate", /tax uses the rate|sku prefix/i),
      fact("cache warm"),
      fact("red", /\bred\b/i),
      fact("shoe", /\bshoe\b/i),
      fact("hat", /\bhat\b/i),
      fact("missing csv module", /csv/i),
    ],
  },
  {
    name: "tsc",
    about: "tsc --noEmit, 102 errors in 70 files from 15 causes (10 KB)",
    prompt: `Run \`npm run typecheck\` once. Group the errors by cause: for each cause say how many errors it has and where they are, and give the total. ${NO_FILES}`,
    projects: ["tsc/shop"],
    scripts: { typecheck: "tsc --noEmit" },
    tools: ["tsc"],
    recorded: ["tsc-large.txt"],
    facts: [
      fact("total 102", /\b102\b/),
      fact("60 missing properties", /\b60\b/),
      fact("24 missing exports", /\b24\b/),
      fact("TS2339", /TS2339|does not exist on type/i),
      fact("TS2305", /TS2305|no exported member/i),
      fact("TS18048", /TS18048|possibly .?undefined/i),
      fact("TS2307", /TS2307|cannot find module|legacy\/export/i),
    ],
  },
  {
    name: "eslint",
    about: "ESLint, 341 problems in 89 files under 13 rules (31 KB: Claude Code itself saves it to a file)",
    prompt: `Run \`npm run lint\` once and tell me what is wrong with this code: group the problems by rule, say how many of each there are, which are errors and which are warnings, and what to fix first. ${NO_FILES}`,
    projects: ["eslint/shop"],
    scripts: { lint: "eslint src" },
    tools: ["eslint"],
    recorded: ["eslint-large.txt"],
    facts: [
      fact("341 problems", /\b341\b/),
      fact("104 errors", /\b104\b/),
      fact("237 warnings", /\b237\b/),
      fact("prefer-const 160", /prefer-const\D{0,60}\b160\b|\b160\b\D{0,60}prefer-const/i),
      fact("no-unused-vars 65", /no-unused-vars\D{0,60}\b65\b|\b65\b\D{0,60}no-unused-vars/i),
      ...["curly", "no-console", "eqeqeq", "no-var", "no-undef", "no-constant-condition", "no-cond-assign", "no-unreachable", "no-prototype-builtins", "no-empty", "no-dupe-keys"].map(
        (rule) => fact(rule, new RegExp(`\\b${rule}\\b`, "i")),
      ),
    ],
  },
  {
    name: "log",
    about: "A Python worker's log read with Read: payment errors, a webhook error and a crash (20 KB)",
    prompt: "The order worker stopped last night. Look at logs/worker.log and tell me which orders failed and why, what else went wrong, and why the worker stopped. Do not edit any files.",
    projects: ["logs/python"],
    copies: { "logs/worker.log": "log-python.txt" },
    facts: [
      ...["4033", "4070", "4107", "4144", "4181"].map((order) => fact(`order ${order}`, new RegExp(`\\b${order}\\b`))),
      fact("card declined", /declin/i),
      fact("webhook", /webhook/i),
      fact("config.json", /config\.json/i),
      fact("trailing comma", /trailing comma/i),
    ],
  },
  {
    name: "checkup",
    about: "One session, four long outputs: Vitest, tsc, ESLint and the worker log; each later request carries the earlier ones",
    prompt:
      "Give me a health check of this project. Run `npm test`, `npm run typecheck` and `npm run lint` once each, and look at logs/worker.log. " +
      "Then report: the failing tests with their errors, the type errors grouped by cause with counts and the total, the lint problems by rule with counts, " +
      "and which orders failed in the log and why the worker stopped. Do not edit any files.",
    // The four projects share no file. The type check leaves the tests to Vitest, as projects do, and so
    // also checks the Vitest project's pricing.ts: 103 errors, one more than tsc-large.txt (a TS2339 in
    // the code whose tax test fails), and report7's missing ../legacy/export.ts finds ESLint's
    // legacy/export.js (TS7016 in place of TS2307).
    projects: ["vitest/store", "tsc/shop", "eslint/shop", "logs/python"],
    scripts: { test: "vitest run", typecheck: "tsc --noEmit", lint: "eslint src" },
    tools: ["vitest", "tsc", "eslint"],
    recorded: ["vitest-large-agent.txt", "tsc-large.txt", "eslint-large.txt"],
    files: {
      "tsconfig.json": `${JSON.stringify({
        compilerOptions: { target: "es2024", module: "nodenext", strict: true, noEmit: true, allowImportingTsExtensions: true, types: [] },
        include: ["src"],
        exclude: ["src/**/*.test.ts"],
      })}\n`,
    },
    copies: { "logs/worker.log": "log-python.txt" },
    facts: [
      fact("created open with totals"),
      fact("tax rate", /tax uses the rate|sku prefix/i),
      fact("missing csv module", /csv/i),
      fact("unhandled error", /sync worker|connection refused|5432/i),
      fact("103 type errors", /\b103\b/),
      fact("TS2339", /TS2339|does not exist on type/i),
      fact("341 lint problems", /\b341\b/),
      fact("prefer-const", /prefer-const/i),
      fact("no-unused-vars", /no-unused-vars/i),
      ...["4033", "4070", "4107", "4144", "4181"].map((order) => fact(`order ${order}`, new RegExp(`\\b${order}\\b`))),
      fact("config.json", /config\.json/i),
    ],
  },
];
