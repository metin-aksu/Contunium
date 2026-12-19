import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contuniumHome } from "./paths.ts";

/**
 * What an indexed source is:
 * - output: what a command or tool printed
 * - file:   a file from disk (re-indexing replaces the older copy)
 * - url:    a fetched page (re-indexing replaces the older copy)
 * - text:   anything else the agent or user hands over
 */
export const SOURCE_KINDS = ["output", "file", "url", "text"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface ContuniumConfig {
  /** Days a source stays searchable; 0 keeps it until purged. */
  retentionDays: Record<SourceKind, number>;
  /** Upper bound for one indexed chunk, in UTF-8 bytes. */
  maxChunkBytes: number;
  /** Upper bound for one search snippet, in UTF-8 bytes. */
  snippetBytes: number;
  /** Mask API keys, tokens and passwords before anything is written to disk. */
  redactSecrets: boolean;
  /** Tool output up to this size goes to the agent as is; larger output is indexed. */
  inlineOutputBytes: number;
  /** Budget for what a tool sends back to the agent about indexed output. */
  replyBytes: number;
  /** Default time limit for `execute`, in milliseconds. */
  execTimeoutMs: number;
  /** Let `fetch` reach localhost and private networks (off: protects internal services). */
  allowPrivateFetch: boolean;
}

export const DEFAULT_CONFIG: ContuniumConfig = {
  retentionDays: { output: 7, file: 7, url: 14, text: 30 },
  maxChunkBytes: 4096,
  snippetBytes: 1024,
  redactSecrets: true,
  inlineOutputBytes: 6144,
  replyBytes: 4096,
  execTimeoutMs: 120_000,
  allowPrivateFetch: false,
};

/** Hard ceiling for `execute`, whatever the agent asks for. */
export const MAX_EXEC_TIMEOUT_MS = 600_000;

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Reads `<home>/config.json` over the defaults. A missing file means
 * defaults; a broken one is an error, so a typo never silently turns
 * secret masking off.
 */
/** Where the settings file is: `<home>/config.json`. */
export function configPath(home = contuniumHome()): string {
  return join(home, "config.json");
}

export function loadConfig(home = contuniumHome()): ContuniumConfig {
  const file = configPath(home);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(DEFAULT_CONFIG);
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  return mergeConfig(parsed, file);
}

export function mergeConfig(input: unknown, where = "config"): ContuniumConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  if (!isRecord(input)) throw new ConfigError(`${where} must be a JSON object`);

  if (input.retentionDays !== undefined) {
    if (!isRecord(input.retentionDays)) throw new ConfigError(`${where}: retentionDays must be an object`);
    for (const [kind, days] of Object.entries(input.retentionDays)) {
      if (!(SOURCE_KINDS as readonly string[]).includes(kind)) {
        throw new ConfigError(`${where}: unknown source kind "${kind}" in retentionDays`);
      }
      config.retentionDays[kind as SourceKind] = nonNegativeNumber(days, `${where}: retentionDays.${kind}`);
    }
  }
  if (input.maxChunkBytes !== undefined) {
    config.maxChunkBytes = boundedInteger(input.maxChunkBytes, 256, 65_536, `${where}: maxChunkBytes`);
  }
  if (input.snippetBytes !== undefined) {
    config.snippetBytes = boundedInteger(input.snippetBytes, 128, 16_384, `${where}: snippetBytes`);
  }
  if (input.inlineOutputBytes !== undefined) {
    config.inlineOutputBytes = boundedInteger(input.inlineOutputBytes, 256, 65_536, `${where}: inlineOutputBytes`);
  }
  if (input.replyBytes !== undefined) {
    config.replyBytes = boundedInteger(input.replyBytes, 512, 65_536, `${where}: replyBytes`);
  }
  if (input.execTimeoutMs !== undefined) {
    config.execTimeoutMs = boundedInteger(input.execTimeoutMs, 1000, MAX_EXEC_TIMEOUT_MS, `${where}: execTimeoutMs`);
  }
  for (const key of ["redactSecrets", "allowPrivateFetch"] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") throw new ConfigError(`${where}: ${key} must be true or false`);
    config[key] = input[key];
  }
  return config;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`${name} must be a number of days, 0 or more`);
  }
  return value;
}

function boundedInteger(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}
