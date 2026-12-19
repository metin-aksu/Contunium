import { createRequire } from "node:module";
import type * as NodeSqlite from "node:sqlite";

/** The oldest Node.js release line whose `node:sqlite` needs no flag. */
export const MIN_NODE = "22.13";

let loaded: typeof NodeSqlite | undefined;

/**
 * `node:sqlite`, loaded on first use instead of imported. A bundle that
 * imports it does not even start on an older Node.js: the hook would fail on
 * every tool call instead of staying silent, and `contunium doctor` could not
 * say what is wrong.
 */
export function sqlite(): typeof NodeSqlite {
  if (loaded) return loaded;
  try {
    loaded = createRequire(import.meta.url)("node:sqlite") as typeof NodeSqlite;
  } catch {
    throw new OldNodeError();
  }
  return loaded;
}

/** Whether this Node.js can run Contunium. */
export function nodeSupported(): boolean {
  try {
    sqlite();
    return true;
  } catch {
    return false;
  }
}

/** This Node.js has no `node:sqlite`. The message names the Node.js it is, which `contunium doctor` reads back from the hook's error log. */
export class OldNodeError extends Error {
  override name = "OldNodeError";
  constructor() {
    super(`Contunium needs Node.js ${MIN_NODE} or later; ${process.execPath} is Node.js ${process.versions.node}`);
  }
}
