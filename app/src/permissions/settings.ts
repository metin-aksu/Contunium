import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RuleSet } from "./rules.ts";

// Where Claude Code keeps permission rules, as its documentation describes
// them (settings.md, managed-settings.md, permissions.md; 2026-12-16):
//
// - user:    <config>/settings.json; <config> is $CLAUDE_CONFIG_DIR or ~/.claude
// - project: <start>/.claude/settings.json; its allow rules count only once
//            the folder is trusted (projects[<root>].hasTrustDialogAccepted
//            in ~/.claude.json, or $CLAUDE_CONFIG_DIR/.claude.json)
// - local:   .claude/settings.local.json at the git root (the main checkout
//            for a worktree), plus one an older version left in <start>; its
//            allow rules count without trust while git does not track it
// - managed: managed-settings.json and managed-settings.d/*.json in the system
//            folder, the cached server-managed settings, MDM profiles, the
//            Windows registry
//
// Rules given on the command line (--allowedTools, --settings) are not
// visible here. Deny and ask rules are read from every file that parses.
// Allow rules decide only when nothing could take them away unseen: no
// managed source restricts rules to managed ones, no settings file failed to
// parse, and no managed policy exists that cannot be read (MDM, registry).
// Managed allow rules are never used: which managed source applies is
// Claude Code's choice (first one wins), and guessing wrong would approve
// more, not less.

export interface PermissionRules extends RuleSet {
  /** Allow rules may decide: every source that could add or override one was read. */
  allowComplete: boolean;
  /** Why they may not: settings files that exist but could not be read or parsed, and managed policies stored out of reach. */
  unread: string[];
}

export interface RuleSources {
  env: NodeJS.ProcessEnv;
  /** Where the session started (CLAUDE_PROJECT_DIR): project settings live here. */
  projectDir: string;
  /** The user's home folder. */
  home: string;
  platform?: NodeJS.Platform;
  /** System folder with managed-settings.json; the platform's own by default. */
  managedDir?: string;
  /** Managed policies stored where they cannot be read here (MDM profiles); their existence is enough. */
  opaquePolicies?: string[];
  /** Whether git tracks a file; by default asks git. */
  isTracked?: (root: string, relativePath: string) => boolean;
}

const LOCAL_FILE = join(".claude", "settings.local.json");

export function loadPermissionRules(sources: RuleSources): PermissionRules {
  const platform = sources.platform ?? process.platform;
  const configDir = sources.env.CLAUDE_CONFIG_DIR?.trim() ? resolve(sources.env.CLAUDE_CONFIG_DIR) : join(sources.home, ".claude");
  const projectDir = resolve(sources.projectDir);
  const repo = gitRoot(projectDir);
  const rules: PermissionRules = { allow: [], ask: [], deny: [], allowComplete: platform !== "win32", unread: [] }; // registry policy is out of reach

  const read = (file: string): Settings | null => {
    const result = readSettings(file);
    if (result === "broken") {
      rules.allowComplete = false;
      rules.unread.push(file);
    }
    return result === "broken" ? null : result;
  };
  const restrict = (settings: Settings | null) => {
    rules.deny.push(...settings?.deny ?? []);
    rules.ask.push(...settings?.ask ?? []);
  };

  // Managed: restrictions only.
  const managedDir = sources.managedDir ?? defaultManagedDir(platform);
  const managed = [join(configDir, "remote-settings.json"), join(managedDir, "managed-settings.json"), ...dropIns(join(managedDir, "managed-settings.d"))].map(read);
  for (const settings of managed) restrict(settings);
  const managedOnly = managed.some((settings) => settings?.managedOnly);
  const opaque = sources.opaquePolicies ?? defaultOpaquePolicies(platform, sources.env);
  for (const file of opaque.filter((policy) => existsSync(policy))) {
    rules.allowComplete = false;
    rules.unread.push(file);
  }

  // User: everything.
  const user = read(join(configDir, "settings.json"));
  restrict(user);
  const allow: string[] = [...user?.allow ?? []];

  // Project and local: restrictions always, allow rules once trusted.
  let trusted: boolean | undefined;
  const isTrusted = () => (trusted ??= trustAccepted(sources, configDir, repo?.main ?? projectDir, repo === null));
  const project = read(join(projectDir, ".claude", "settings.json"));
  restrict(project);
  if (project?.allow.length && isTrusted()) allow.push(...project.allow);

  // Outside a repository, at the home folder or on Windows the local file stays next to the project file.
  const localRoot = repo && repo.main !== resolve(sources.home) && platform !== "win32" ? repo.main : projectDir;
  for (const root of new Set([localRoot, projectDir])) {
    const local = read(join(root, LOCAL_FILE));
    restrict(local);
    if (!local?.allow.length) continue;
    const repoSupplied = isSymlink(join(root, ".claude")) || (repo !== null && (sources.isTracked ?? gitTracks)(root, LOCAL_FILE));
    if (!repoSupplied || isTrusted()) allow.push(...local.allow);
  }

  rules.allow = managedOnly ? [] : allow;
  return rules;
}

interface Settings {
  allow: string[];
  ask: string[];
  deny: string[];
  /** allowManagedPermissionRulesOnly */
  managedOnly: boolean;
}

/** A settings file's rules; null when there is no file, "broken" when it cannot be read or parsed. */
function readSettings(file: string): Settings | null | "broken" {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR" ? null : "broken";
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "broken";
  }
  if (!isRecord(value)) return "broken";
  const permissions = isRecord(value.permissions) ? value.permissions : {};
  const list = (key: string) => (Array.isArray(permissions[key]) ? (permissions[key] as unknown[]).filter((rule): rule is string => typeof rule === "string") : []);
  return { allow: list("allow"), ask: list("ask"), deny: list("deny"), managedOnly: value.allowManagedPermissionRulesOnly === true };
}

function dropIns(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function defaultManagedDir(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  return "/etc/claude-code";
}

function defaultOpaquePolicies(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== "darwin") return [];
  const domain = "com.anthropic.claudecode.plist";
  const user = env.USER || env.LOGNAME;
  return [join("/Library/Managed Preferences", domain), ...(user ? [join("/Library/Managed Preferences", user, domain)] : [])];
}

/**
 * The repository a folder is in: its root, and the main checkout's root
 * (different in a worktree, whose `.git` is a file naming the main one).
 */
function gitRoot(start: string): { root: string; main: string } | null {
  let dir = start;
  for (;;) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      let main = dir;
      try {
        if (statSync(dotGit).isFile()) {
          const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
          const worktree = gitdir ? /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(resolve(dir, gitdir)) : null;
          if (worktree) main = worktree[1]!;
        }
      } catch {
        // Unreadable .git file: treat the folder as the root.
      }
      return { root: dir, main };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Whether the user accepted the workspace trust dialog for this folder. In a
 * repository the trust belongs to its root; outside one, to the folder or a
 * parent of it.
 */
function trustAccepted(sources: RuleSources, configDir: string, root: string, outsideRepository: boolean): boolean {
  const file = sources.env.CLAUDE_CONFIG_DIR?.trim() ? join(configDir, ".claude.json") : join(sources.home, ".claude.json");
  let projects: Record<string, unknown>;
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!isRecord(value) || !isRecord(value.projects)) return false;
    projects = value.projects;
  } catch {
    return false;
  }
  const accepted = (dir: string) => [dir, realPath(dir)].some((key) => {
    const entry = projects[key];
    return isRecord(entry) && entry.hasTrustDialogAccepted === true;
  });
  if (!outsideRepository) return accepted(root);
  for (let dir = root; ; dir = dirname(dir)) {
    if (accepted(dir)) return true;
    if (dirname(dir) === dir) return false;
  }
}

function gitTracks(root: string, relativePath: string): boolean {
  const result = spawnSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", relativePath], { stdio: "ignore", timeout: 3000 });
  // Exit 1 means "not tracked"; anything else (no git, a timeout) counts as tracked, which asks for trust.
  return result.status !== 1;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
