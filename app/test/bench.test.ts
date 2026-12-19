import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dependenciesOf, measure, plan, report, setUp, writeSources } from "../scripts/bench.ts";
import { SCENARIOS } from "../scripts/bench-scenarios.ts";
import { sandbox } from "./helpers.ts";

const scenario = (name: string) => SCENARIOS.find((s) => s.name === name)!;
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "output", name), "utf8");

describe("benchmark", () => {
  let box: ReturnType<typeof sandbox>;
  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  it("sets up a project from the ones the fixtures were recorded in, with their tool versions", () => {
    const sources = join(box.base, "sources");
    writeSources(sources);
    const checkup = scenario("checkup");
    expect(dependenciesOf(checkup, sources)).toEqual({ "@eslint/js": "10.0.1", eslint: "10.17.0", globals: "17.15.0", typescript: "7.0.2", vitest: "5.1.2" });

    const modules = join(box.base, "modules");
    mkdirSync(join(modules, ".bin"), { recursive: true });
    writeFileSync(join(modules, "marker"), "installed");
    const project = join(box.base, "dev", "store");
    setUp(checkup, project, sources, modules);
    const json = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    expect(json).toMatchObject({ name: "store", type: "module", scripts: checkup.scripts, devDependencies: dependenciesOf(checkup, sources) });
    for (const path of ["src/catalog/search.test.ts", "src/orders/order1.ts", "src/handlers/handler1.js", "eslint.config.js", "worker.py", "config.json", "node_modules/marker"]) {
      expect(existsSync(join(project, path)), path).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(project, "tsconfig.json"), "utf8")).exclude).toEqual(["src/**/*.test.ts"]);
    // The log names the project's own folder.
    const log = readFileSync(join(project, "logs", "worker.log"), "utf8");
    expect(log).toBe(fixture("log-python.txt").replaceAll("/home/dev/app", project));
    expect(spawnSync("git", ["log", "--oneline"], { cwd: project, encoding: "utf8" }).stdout).toMatch(/Initial commit/);
    expect(spawnSync("git", ["status", "--porcelain"], { cwd: project, encoding: "utf8" }).stdout).toBe("");

    // A Python worker's folder has no package.json and no node_modules.
    const worker = join(box.base, "dev", "python");
    setUp(scenario("log"), worker, sources, null);
    expect(existsSync(join(worker, "package.json"))).toBe(false);
    expect(existsSync(join(worker, "worker.py"))).toBe(true);
  });

  it("every fact of a scenario is in its recorded output", () => {
    for (const s of SCENARIOS) {
      const output = [...(s.recorded ?? []), ...Object.values(s.copies ?? {})].map(fixture).join("\n");
      // Counts are the answer's own sums; the rest is in the output word for word.
      const missing = s.facts.filter((f) => !f.pattern.test(output) && !/^\d|\d$/.test(f.name));
      expect(missing.map((f) => `${s.name}: ${f.name}`)).toEqual([]);
    }
  });

  const stream = (answer: string) =>
    [
      { type: "system", subtype: "init", model: "claude-haiku-5-5" },
      { type: "assistant", message: { id: "m1", usage: { input_tokens: 2, cache_creation_input_tokens: 20_000, cache_read_input_tokens: 10_000 }, content: [{ type: "tool_use", name: "Bash" }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(3000) }] } },
      { type: "assistant", message: { id: "m2", usage: { input_tokens: 2, cache_creation_input_tokens: 2000, cache_read_input_tokens: 30_000 }, content: [{ type: "text", text: answer }] } },
      { type: "result", num_turns: 2, duration_ms: 12_500, result: answer, usage: { input_tokens: 4, cache_creation_input_tokens: 22_000, cache_read_input_tokens: 40_000, output_tokens: 900 } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");

  it("measures a run from its stream and checks the answer for every fact", () => {
    const answer = "102 errors in all. 60 x TS2339, 24 x TS2305, TS18048 possibly undefined, TS2307 cannot find module.";
    expect(measure(scenario("tsc"), "on", 1, stream(answer))).toEqual({
      scenario: "tsc",
      mode: "on",
      n: 1,
      model: "claude-haiku-5-5",
      ok: true,
      facts: { found: 7, of: 7, missing: [] },
      toolCalls: 1,
      wentBack: 0,
      toolResultBytes: 3000,
      peakContext: 32_002,
      inputTokens: 62_004,
      outputTokens: 900,
      turns: 2,
      seconds: 12.5,
      answer,
    });
    const short = measure(scenario("tsc"), "off", 2, stream("There are 102 errors, mostly TS2339."));
    expect(short.ok).toBe(false);
    expect(short.facts).toEqual({ found: 2, of: 7, missing: ["60 missing properties", "24 missing exports", "TS2305", "TS18048", "TS2307"] });
  });

  it("counts the calls that go back for an output after a shortened view of it", () => {
    const events = [
      ["Bash", { command: "ls logs && wc -l logs/worker.log" }, "logs/worker.log is 331 lines"],
      ["Bash", { command: "cat logs/worker.log" }, "[contunium] Output was 20 KB (336 lines); the full text is indexed as source #1."],
      ["Read", { file_path: "/p/logs/worker.log" }, "1\t[contunium] Summary of the whole file"],
      ["Bash", { command: "grep -n ERROR logs/worker.log" }, "45:ERROR"],
      ["mcp__plugin_contunium_contunium__read", { source: 1 }, "[source #1 · output]"],
      ["Bash", { command: "npm run lint" }, "<persisted-output>\nOutput too large (30.3KB). Full output saved to: /c/tool-results/b1.txt\n"],
      ["Bash", { command: "grep -c warning /c/tool-results/b1.txt" }, "160"],
      ["Bash", { command: "git status" }, "clean"],
    ].flatMap(([name, input, result], i) => [
      { type: "assistant", message: { id: `m${i}`, usage: {}, content: [{ type: "tool_use", id: `t${i}`, name, input }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: result }] } },
    ]);
    const run = measure(scenario("checkup"), "on", 1, events.map((event) => JSON.stringify(event)).join("\n"));
    // The Read, the grep and the read of source 1 after the cat's view; the grep of the saved lint output.
    expect(run.wentBack).toBe(4);
  });

  it("reports medians per scenario and mode, and what each run missed", () => {
    const runs = [measure(scenario("tsc"), "off", 1, stream("102")), measure(scenario("tsc"), "on", 1, stream("102 60 24 TS2339 TS2305 TS18048 TS2307"))];
    const text = report(runs, { model: "haiku", runs: 1 });
    expect(text).toContain("| Contunium off | 0/1 (1/7 facts) | 0/1 | 2.9 KB | 32.0k | 62.0k | 0.9k | 2 | 13 s |");
    expect(text).toContain("| Contunium on | 1/1 (7/7 facts) |");
    expect(text).toContain("- off #1 missed: 60 missing properties, 24 missing exports, TS2339, TS2305, TS18048, TS2307");
  });

  it("does not count a run that hit a usage limit", () => {
    const limit = JSON.stringify({ type: "result", subtype: "success", is_error: true, num_turns: 1, duration_ms: 500, result: "You've hit your 5-hour limit", usage: {} });
    const failed = measure(scenario("tsc"), "off", 2, limit);
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe("the session ended with an error: You've hit your 5-hour limit");
    const text = report([measure(scenario("tsc"), "off", 1, stream("102 60 24 TS2339 TS2305 TS18048 TS2307")), failed], { model: "haiku", runs: 2 });
    expect(text).toContain("| Contunium off | 1/1 (7/7 facts) |");
    expect(text).toContain("- off #2 did not finish and is not counted: the session ended with an error: You've hit your 5-hour limit");
  });

  it("plans the runs round by round, so a usage limit midway leaves each scenario and mode the same number", () => {
    const [tsc, log] = [SCENARIOS.find((s) => s.name === "tsc")!, SCENARIOS.find((s) => s.name === "log")!];
    const order = plan([tsc, log], ["on", "off"], 2).map((job) => `${job.scenario.name}-${job.mode}-${job.n}`);
    expect(order).toEqual(["tsc-on-1", "tsc-off-1", "log-on-1", "log-off-1", "tsc-on-2", "tsc-off-2", "log-on-2", "log-off-2"]);
  });
});
