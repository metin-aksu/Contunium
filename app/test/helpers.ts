import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A throwaway CONTUNIUM_HOME and project folder, removed by cleanup(). */
export function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "contunium-test-"));
  const home = join(base, "home");
  const project = join(base, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  return { base, home, project, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}
