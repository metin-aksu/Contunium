import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allowingRule, commandMatches, restriction, type RuleSet, strippedCommand, subcommands } from "../src/permissions/rules.ts";
import { loadPermissionRules, type RuleSources } from "../src/permissions/settings.ts";

const rules = (partial: Partial<RuleSet>): RuleSet => ({ allow: [], ask: [], deny: [], ...partial });
const denied = (rule: string, command: string, params?: Record<string, unknown>) => restriction(rules({ deny: [rule] }), { command, params });

describe("command patterns", () => {
  // Examples from Claude Code's permissions documentation.
  it.each([
    ["npm run build", "npm run build", true],
    ["npm run build", "npm run build --prod", false],
    ["npm run test *", "npm run test", true],
    ["npm run test *", "npm run test --watch", true],
    ["npm run test *", "npm run testing", false],
    ["ls *", "ls", true],
    ["ls *", "ls -la", true],
    ["ls *", "lsof", false],
    ["ls*", "lsof", true],
    ["* --version", "node --version", true],
    ["* --version", "node --version --json", false],
    ["git * main", "git push origin main", true],
    ["git * main", "git checkout main", true],
    ["git * main", "git checkout dev", false],
  ])("%s against %s", (pattern, command, expected) => {
    expect(commandMatches(pattern, command)).toBe(expected);
  });
});

describe("deny and ask rules", () => {
  it("names the first deny rule, then ask rule, and the part of the command that matched", () => {
    const set = rules({ ask: ["Bash(git *)"], deny: ["Bash(git push *)"] });
    expect(restriction(set, { command: "git status && git push origin main" })).toEqual({ kind: "deny", rule: "Bash(git push *)", command: "git push origin main" });
    expect(restriction(set, { command: "git status" })).toEqual({ kind: "ask", rule: "Bash(git *)", command: "git status" });
    expect(restriction(set, { command: "ls -la" })).toBeNull();
  });

  it("reads the older `:*` spelling as a word boundary", () => {
    expect(denied("Bash(npm:*)", "npm test")).not.toBeNull();
    expect(denied("Bash(npm:*)", "npm")).not.toBeNull();
    expect(denied("Bash(npm:*)", "npx test")).toBeNull();
  });

  it("covers the whole tool for Bash, Bash(*) and tool-name globs, and ignores other tools", () => {
    for (const rule of ["Bash", "Bash()", "Bash(*)", "*", "Ba*", "*(*)"]) {
      expect(denied(rule, "  ls  "), rule).toEqual({ kind: "deny", rule, command: "ls" });
    }
    for (const rule of ["Read", "Read(*)", "mcp__*", "Bash(command:rm *)", "Bashful", "Bash(rm"]) {
      expect(denied(rule, "rm -rf build"), rule).toBeNull();
    }
  });

  it("matches parameter rules against the call's input", () => {
    expect(denied("Bash(run_in_background:true)", "pnpm dev", { run_in_background: true })).not.toBeNull();
    expect(denied("Bash(run_in_background:true)", "pnpm dev", { run_in_background: false })).toBeNull();
    expect(denied("Bash(run_in_background:true)", "pnpm dev")).toBeNull();
    expect(denied("Bash(timeout:*)", "pnpm test", { timeout: 600_000 })).not.toBeNull();
    expect(denied("Bash(dangerouslyDisableSandbox:true)", "curl x", { dangerouslyDisableSandbox: true })).not.toBeNull();
  });

  it("sees through variable assignments, wrappers and redirections", () => {
    for (const command of [
      "CI=1 npm test",
      "FOO='a b' BAR=\"c d\" npm test",
      "timeout 30 npm test",
      "timeout -s KILL 30 npm test",
      "time npm test",
      "nice -n 10 npm test",
      "nohup npm test",
      "stdbuf -oL npm test",
      "command npm test",
      "exec npm test",
      "CI=1 timeout 30 nice npm test",
      "npm test > out.log",
      "npm test 2>&1",
      "npm test &> all.log",
      "npm test < /dev/null",
    ]) {
      expect(denied("Bash(npm test)", command), command).not.toBeNull();
    }
    for (const command of ["find . | xargs -0 rm", "find . | xargs -n 1 rm", "find . | xargs -I {} rm {}", "timeout --signal=KILL 5s rm x", "stdbuf -o L rm x"]) {
      expect(denied("Bash(rm *)", command), command).not.toBeNull();
    }
    expect(denied("Bash(npm test)", "npm test --coverage")).toBeNull();
  });

  it("finds commands inside substitutions, groups and control structures", () => {
    for (const command of [
      "echo $(rm -rf build)",
      "echo `rm -rf build`",
      'echo "result: $(rm -rf build)"',
      "diff <(rm -rf build) b",
      "(cd x && rm -rf build)",
      "{ rm -rf build; }",
      "if rm -rf build; then echo ok; fi",
      "for f in a b; do rm -rf build; done",
      "while true; do rm -rf build; done",
      "! rm -rf build",
      "ls\nrm -rf build",
      "ls & rm -rf build",
      "ls |& rm -rf build",
      "ls || rm -rf build",
    ]) {
      expect(denied("Bash(rm *)", command), command).not.toBeNull();
    }
  });

  it("leaves quoted text, comments and here-document bodies alone", () => {
    for (const command of [
      "echo 'rm -rf build'",
      'echo "rm -rf build"',
      "ls # rm -rf build",
      "cat <<EOF\nrm -rf build\nEOF\necho done",
      "cat <<-'END'\n\trm -rf build\n\tEND\necho done",
      "echo a#rm",
    ]) {
      expect(denied("Bash(rm *)", command), command).toBeNull();
    }
    expect(denied("Bash(echo done)", "cat <<EOF\nrm -rf build\nEOF\necho done")).not.toBeNull();
  });
});

describe("splitting a script", () => {
  it("returns every simple command, substitutions included", () => {
    expect(subcommands("git add . && git commit -m 'a; b' || echo \"x $(date)\"")).toEqual(["git add .", "git commit -m 'a; b'", "date", 'echo "x $(date)"']);
    expect(subcommands("for f in *.ts; do\n  tsc $f\ndone")).toEqual(["tsc $f"]);
    expect(subcommands("case $x in a) ls ;; esac")).toEqual(expect.arrayContaining(["ls"]));
    expect(subcommands("pnpm test 2>&1")).toEqual(["pnpm test 2>&1"]);
    expect(subcommands("echo ${HOME}/x")).toEqual(["echo ${HOME}/x"]);
  });

  it("strips assignments, wrappers and redirections off one command", () => {
    expect(strippedCommand("CI=1 timeout -s KILL 120 nice -n 5 pnpm test 2>&1")).toBe("pnpm test");
    expect(strippedCommand("FOO='a b' npx vitest run > out.txt")).toBe("npx vitest run");
    expect(strippedCommand("  pnpm install  ")).toBe("pnpm install");
    expect(strippedCommand("2>&1")).toBe("2>&1");
  });
});

describe("allow rules", () => {
  it("approve one command as written, and only that", () => {
    const set = rules({ allow: ["Bash(pnpm test *)", "Bash(cargo build)"] });
    expect(allowingRule(set, "pnpm test")).toBe("Bash(pnpm test *)");
    expect(allowingRule(set, "pnpm test --run")).toBe("Bash(pnpm test *)");
    expect(allowingRule(set, " cargo build ")).toBe("Bash(cargo build)");
    expect(allowingRule(set, "cargo build 2>&1")).toBe("Bash(cargo build)");
    for (const command of ["pnpm testx", "cargo build --release", "cargo build > out.log", "pnpm test && rm -rf build", "pnpm test $(rm -rf build)", "pnpm test; ls", "CI=1 pnpm test"]) {
      expect(allowingRule(set, command), command).toBeNull();
    }
  });

  it("approve everything only as Bash or Bash(*), never through a tool-name glob or a parameter", () => {
    expect(allowingRule(rules({ allow: ["Bash"] }), "pnpm test")).toBe("Bash");
    expect(allowingRule(rules({ allow: ["Bash(*)"] }), "pnpm test")).toBe("Bash(*)");
    for (const rule of ["*", "Ba*", "Bash(command:pnpm *)", "Bash(run_in_background:false)", "Read(*)"]) {
      expect(allowingRule(rules({ allow: [rule] }), "pnpm test"), rule).toBeNull();
    }
  });
});

describe("loading permission rules", () => {
  let base: string;
  let home: string;
  let repo: string;
  let managedDir: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "contunium-perm-"));
    home = join(base, "home");
    repo = join(base, "repo");
    managedDir = join(base, "managed");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(home);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  const permissions = (allow: string[], ask: string[] = [], deny: string[] = []) => ({ permissions: { allow, ask, deny } });
  const trust = (dir: string, file = join(home, ".claude.json")) => write(file, { projects: { [dir]: { hasTrustDialogAccepted: true } } });
  const load = (extra: Partial<RuleSources> = {}) =>
    loadPermissionRules({ env: {}, projectDir: repo, home, managedDir, opaquePolicies: [], isTracked: () => false, ...extra });

  it("finds nothing when there are no settings, and allow rules may still decide", () => {
    expect(load()).toEqual({ allow: [], ask: [], deny: [], allowComplete: true, unread: [] });
  });

  it("reads every kind of rule from the user's settings, or from CLAUDE_CONFIG_DIR", () => {
    write(join(home, ".claude", "settings.json"), permissions(["Bash(pnpm test *)"], ["Bash(git push *)"], ["Bash(rm *)"]));
    expect(load()).toEqual({ allow: ["Bash(pnpm test *)"], ask: ["Bash(git push *)"], deny: ["Bash(rm *)"], allowComplete: true, unread: [] });

    const config = join(base, "config");
    write(join(config, "settings.json"), permissions(["Bash(make)"]));
    expect(load({ env: { CLAUDE_CONFIG_DIR: config } }).allow).toEqual(["Bash(make)"]);
  });

  it("takes a project's allow rules only once its folder is trusted", () => {
    write(join(repo, ".claude", "settings.json"), permissions(["Bash(pnpm test *)"], [], ["Bash(rm *)"]));
    expect(load()).toMatchObject({ allow: [], deny: ["Bash(rm *)"] });

    trust(join(base, "elsewhere"));
    expect(load().allow).toEqual([]);

    trust(realpathSync(repo)); // Claude Code may store the resolved path
    expect(load().allow).toEqual(["Bash(pnpm test *)"]);
  });

  it("trusts a repository at its root, wherever in it the session started", () => {
    const sub = join(repo, "app");
    write(join(sub, ".claude", "settings.json"), permissions(["Bash(pnpm test *)"]));
    trust(sub);
    expect(load({ projectDir: sub }).allow).toEqual([]);
    trust(repo);
    expect(load({ projectDir: sub }).allow).toEqual(["Bash(pnpm test *)"]);
  });

  it("reads trust from CLAUDE_CONFIG_DIR when it is set", () => {
    const config = join(base, "config");
    write(join(repo, ".claude", "settings.json"), permissions(["Bash(make)"]));
    trust(repo);
    expect(load({ env: { CLAUDE_CONFIG_DIR: config } }).allow).toEqual([]);
    trust(repo, join(config, ".claude.json"));
    expect(load({ env: { CLAUDE_CONFIG_DIR: config } }).allow).toEqual(["Bash(make)"]);
  });

  it("trusts a folder outside any repository through a trusted parent", () => {
    const loose = join(base, "loose", "work");
    write(join(loose, ".claude", "settings.json"), permissions(["Bash(make)"]));
    expect(load({ projectDir: loose }).allow).toEqual([]);
    trust(join(base, "loose"));
    expect(load({ projectDir: loose }).allow).toEqual(["Bash(make)"]);
  });

  it("takes local allow rules without trust while git does not track the file", () => {
    write(join(repo, ".claude", "settings.local.json"), permissions(["Bash(pnpm test *)"], ["Bash(git push *)"]));
    expect(load()).toMatchObject({ allow: ["Bash(pnpm test *)"], ask: ["Bash(git push *)"] });

    const tracked = load({ isTracked: () => true });
    expect(tracked).toMatchObject({ allow: [], ask: ["Bash(git push *)"] });
    trust(repo);
    expect(load({ isTracked: () => true }).allow).toEqual(["Bash(pnpm test *)"]);
  });

  it("asks git whether the local file is tracked", () => {
    if (spawnSync("git", ["--version"]).status !== 0) return;
    rmSync(join(repo, ".git"), { recursive: true });
    spawnSync("git", ["init", "-q", repo]);
    write(join(repo, ".claude", "settings.local.json"), permissions(["Bash(make)"]));
    expect(load({ isTracked: undefined }).allow).toEqual(["Bash(make)"]);
    spawnSync("git", ["-C", repo, "add", "-f", ".claude/settings.local.json"]);
    expect(load({ isTracked: undefined }).allow).toEqual([]);
  });

  it("treats a symlinked .claude folder as supplied by the repository", () => {
    const shared = join(base, "shared-claude");
    write(join(shared, "settings.local.json"), permissions(["Bash(make)"]));
    symlinkSync(shared, join(repo, ".claude"));
    expect(load().allow).toEqual([]);
    trust(repo);
    expect(load().allow).toEqual(["Bash(make)"]);
  });

  it("reads the local file at the repository root and the one an older version left where the session started", () => {
    const sub = join(repo, "app");
    write(join(repo, ".claude", "settings.local.json"), permissions(["Bash(make)"]));
    write(join(sub, ".claude", "settings.local.json"), permissions([], [], ["Bash(rm *)"]));
    expect(load({ projectDir: sub })).toMatchObject({ allow: ["Bash(make)"], deny: ["Bash(rm *)"] });
  });

  it("reads a worktree's local file and trust at the main checkout", () => {
    const main = join(base, "main");
    const worktree = join(base, "wt");
    mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    write(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    write(join(main, ".claude", "settings.local.json"), permissions(["Bash(make)"]));
    write(join(worktree, ".claude", "settings.json"), permissions(["Bash(cargo test)"]));
    expect(load({ projectDir: worktree }).allow).toEqual(["Bash(make)"]);
    trust(main);
    expect(load({ projectDir: worktree }).allow).toEqual(["Bash(cargo test)", "Bash(make)"]);
  });

  it("takes managed deny and ask rules but never managed allow rules", () => {
    write(join(managedDir, "managed-settings.json"), permissions(["Bash(curl *)"], [], ["Bash(rm *)"]));
    write(join(managedDir, "managed-settings.d", "20-team.json"), permissions([], ["Bash(git push *)"]));
    write(join(managedDir, "managed-settings.d", "10-base.json"), permissions([], [], ["Bash(sudo *)"]));
    write(join(managedDir, "managed-settings.d", ".hidden.json"), permissions([], [], ["Bash(hidden)"]));
    write(join(managedDir, "managed-settings.d", "notes.txt"), "not json");
    write(join(home, ".claude", "remote-settings.json"), permissions([], [], ["Bash(dd *)"]));
    expect(load()).toEqual({ allow: [], ask: ["Bash(git push *)"], deny: ["Bash(dd *)", "Bash(rm *)", "Bash(sudo *)"], allowComplete: true, unread: [] });
  });

  it("drops every allow rule when a managed source allows managed rules only", () => {
    write(join(home, ".claude", "settings.json"), permissions(["Bash(pnpm test *)"], [], ["Bash(rm *)"]));
    write(join(managedDir, "managed-settings.d", "policy.json"), { allowManagedPermissionRulesOnly: true });
    expect(load()).toEqual({ allow: [], ask: [], deny: ["Bash(rm *)"], allowComplete: true, unread: [] });
  });

  it("lets no allow rule decide while a managed policy exists that cannot be read here", () => {
    const plist = join(base, "com.anthropic.claudecode.plist");
    write(join(home, ".claude", "settings.json"), permissions(["Bash(make)"]));
    expect(load({ opaquePolicies: [plist] }).allowComplete).toBe(true);
    write(plist, "<plist/>");
    expect(load({ opaquePolicies: [plist] })).toMatchObject({ allow: ["Bash(make)"], allowComplete: false, unread: [plist] });
  });

  it("keeps reading after a broken settings file, but lets no allow rule decide", () => {
    write(join(home, ".claude", "settings.json"), "{ not json");
    write(join(repo, ".claude", "settings.local.json"), permissions(["Bash(make)"], [], ["Bash(rm *)"]));
    expect(load()).toEqual({ allow: ["Bash(make)"], ask: [], deny: ["Bash(rm *)"], allowComplete: false, unread: [join(home, ".claude", "settings.json")] });

    rmSync(join(home, ".claude", "settings.json"));
    mkdirSync(join(home, ".claude", "settings.json")); // unreadable as a file
    expect(load().allowComplete).toBe(false);

    rmSync(join(home, ".claude", "settings.json"), { recursive: true });
    write(join(home, ".claude", "settings.json"), "[]");
    expect(load().allowComplete).toBe(false);
  });

  it("ignores rules that are not strings and settings without permissions", () => {
    write(join(home, ".claude", "settings.json"), { permissions: { allow: ["Bash(make)", 7, null], deny: "Bash(rm *)" } });
    write(join(repo, ".claude", "settings.local.json"), { env: { CI: "1" } });
    expect(load()).toEqual({ allow: ["Bash(make)"], ask: [], deny: [], allowComplete: true, unread: [] });
  });

  it("lets no allow rule decide on Windows, where policy can live in the registry", () => {
    expect(load({ platform: "win32" }).allowComplete).toBe(false);
  });
});
