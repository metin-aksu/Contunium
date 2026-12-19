import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** Root folder for all Contunium data. Override with CONTUNIUM_HOME. */
export function contuniumHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CONTUNIUM_HOME?.trim();
  return override ? resolve(override) : join(homedir(), ".contunium");
}

/**
 * The project a working directory belongs to: the closest folder above it
 * that holds `.git` (a folder, or a file in worktrees and submodules).
 * Outside a repository the working directory itself is the project.
 */
export function findProjectRoot(start: string): string {
  const origin = resolve(start);
  let dir = origin;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return origin;
    dir = parent;
  }
}

/**
 * Stable, readable folder name for a project: `<name>-<hash>`.
 * The hash comes from the real path, so two checkouts of the same repo
 * never share a database.
 */
export function projectKey(projectRoot: string): string {
  let real = resolve(projectRoot);
  try {
    real = realpathSync.native(real);
  } catch {
    // A missing folder still gets a key from its resolved path.
  }
  const identity = process.platform === "win32" ? real.toLowerCase() : real;
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  const slug =
    basename(real)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "root";
  return `${slug}-${hash}`;
}

export function projectDataDir(projectRoot: string, home = contuniumHome()): string {
  return join(home, "projects", projectKey(projectRoot));
}

/** Creates a folder only the current user can read (0700 on POSIX). */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
}
