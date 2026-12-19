import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { ChunkFormat } from "../store/chunker.ts";
import { humanBytes } from "./format.ts";

export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx", ".markdown"]);

/** Reads a UTF-8 text file; refuses folders, binaries and files over the size limit. */
export function readTextFile(path: string): string {
  const info = statSync(path);
  if (info.isDirectory()) throw new Error(`${path} is a folder; give files`);
  if (info.size > MAX_FILE_BYTES) throw new Error(`${path} is ${humanBytes(info.size)}; the limit is ${humanBytes(MAX_FILE_BYTES)}`);
  const buffer = readFileSync(path);
  if (buffer.subarray(0, 8192).includes(0)) throw new Error(`${path} looks like a binary file`);
  return buffer.toString("utf8");
}

export function chunkFormatFor(path: string): ChunkFormat {
  return MARKDOWN_EXTENSIONS.has(extname(path).toLowerCase()) ? "markdown" : "text";
}
