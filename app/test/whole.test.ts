import { describe, expect, it } from "vitest";
import { isBulkFile, isPatch, shapedByAgent } from "../src/hooks/whole.ts";

describe("shapedByAgent", () => {
  it.each([
    // Reads of code and docs, whole or in part, as the Read hook leaves them.
    "cat src/store/store.ts",
    "sed -n 80,249p src/hooks/wrap.ts",
    "cd app && sed -n 33,86p docs/DECISIONS.md | cut -c1-260",
    "cat docs/ROADMAP.md && echo '=====' && cat docs/DECISIONS.md",
    "head -n 400 src/store/store.ts 2>/dev/null",
    "nl -ba Makefile",
    "for f in src/a.ts src/b.ts; do sed -n 1,80p $f; done",
    "S=/tmp/x; sed -n 3583,3646p $S/docs/hooks.md; sed -n 1340,1420p $S/docs/hooks.md | cut -c1-400",
    "export LC_ALL=C && set -e && cat src/a.ts",
    // Any file with a range: the agent picked the lines.
    "tail -n 200 logs/app.log",
    "sed -n '1000,1400p' server.log",
    "cat server.log | tail -300",
    // A search of a log or data file picks its lines too.
    "grep -n ERROR logs/worker.log",
    "grep -n -v -E 'INFO \\[orders\\] processed|DEBUG \\[cache\\]' logs/worker.log",
    "grep -C 3 -e timeout -e refused server.log data.jsonl | cut -c1-200",
    "cd logs && grep -v INFO worker.log",
    "cat server.log | grep ERROR",
    // Code the agent wrote into the command, filtered or not.
    "python3 -c 'import json; print(json.dumps({}))'",
    "cd /tmp/x && python3 - <<'EOF'\nimport sys\nprint(open('a.log').read())\nEOF",
    "npx eslint -f json . 2>/dev/null | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d)'",
    "node -e \"console.log(1)\" | head -50",
    "node -p 'process.versions'",
    "awk 'NR>=83 && NR<=96' docs/ROADMAP.md | cut -c1-260",
    "cat big.log | awk '{print $1}' | sort | uniq -c",
    "jq -r '.items[] | .name' data.json",
    "jq --arg id 7 '.[] | select(.id == $id)' data.json",
    "perl -ne 'print if /x/' a.txt",
    "ruby -rjson -e 'puts 1'",
    "deno eval 'console.log(1)'",
  ])("leaves %j whole", (command) => {
    expect(shapedByAgent(command)).toBe(true);
  });

  it.each([
    // A whole log or data file: the summary is what it is for.
    "cat server.log",
    "cat logs/*.log",
    "cat data.json",
    "cat src/a.ts server.log",
    "jq . data.json",
    "cat data.json | jq",
    "python3 -m json.tool data.json",
    // Tools Contunium knows, even trimmed or filtered.
    "pnpm test",
    "pnpm test 2>&1 | tail -80",
    "pnpm test | grep FAIL",
    "cat src/a.ts; pnpm test",
    // Searches and listings.
    "grep -rn refund src",
    "grep -n refund src/a.ts server.log",
    "grep -rn ERROR logs",
    "find . -name '*.ts'",
    "ls -la",
    // Scripts in files: the project's or the agent's, no telling which.
    "node scripts/build.mjs",
    "python3 worker.py",
    "python3 -m pytest",
    "cat > x.ts <<'EOF'\nconsole.log(1)\nEOF\nnode x.ts",
    "bash -c 'cat src/a.ts'",
    // Writes.
    "cat src/a.ts > copy.ts",
    "sed -i '' 's/a/b/' src/a.ts && cat src/a.ts",
    "",
  ])("summarizes %j", (command) => {
    expect(shapedByAgent(command)).toBe(false);
  });
});

describe("isPatch", () => {
  it("knows patches", () => {
    expect(isPatch("git diff")).toBe(true);
    expect(isPatch("cd app && git --no-pager show HEAD")).toBe(true);
    expect(isPatch("git log --stat -p")).toBe(true);
    expect(isPatch("git log --oneline")).toBe(false);
  });
});

describe("isBulkFile", () => {
  it("tells logs and data from code and docs", () => {
    expect(isBulkFile("/home/dev/shop/server.log")).toBe(true);
    expect(isBulkFile("pnpm-lock.yaml")).toBe(true);
    expect(isBulkFile("dist/app.min.js")).toBe(true);
    expect(isBulkFile("src/store.ts")).toBe(false);
    expect(isBulkFile("docs/README.md")).toBe(false);
  });
});
