import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, loadConfig, mergeConfig } from "../src/shared/config.ts";
import { findProjectRoot, projectKey } from "../src/shared/paths.ts";
import { sandbox } from "./helpers.ts";

describe("config", () => {
  let box: ReturnType<typeof sandbox> | undefined;
  afterEach(() => box?.cleanup());

  it("uses defaults when there is no file", () => {
    box = sandbox();
    expect(loadConfig(box.home)).toEqual(DEFAULT_CONFIG);
  });

  it("merges a partial file over the defaults", () => {
    box = sandbox();
    mkdirSync(box.home, { recursive: true });
    writeFileSync(join(box.home, "config.json"), JSON.stringify({ retentionDays: { output: 1 } }));
    const config = loadConfig(box.home);
    expect(config.retentionDays).toEqual({ ...DEFAULT_CONFIG.retentionDays, output: 1 });
    expect(config.redactSecrets).toBe(true);
  });

  it("rejects broken or unknown settings instead of ignoring them", () => {
    box = sandbox();
    mkdirSync(box.home, { recursive: true });
    writeFileSync(join(box.home, "config.json"), "{ not json");
    expect(() => loadConfig(box!.home)).toThrow(ConfigError);
    expect(() => mergeConfig({ redactSecrets: "no" })).toThrow(ConfigError);
    expect(() => mergeConfig({ retentionDays: { logs: 3 } })).toThrow(/unknown source kind/);
    expect(() => mergeConfig({ maxChunkBytes: 10 })).toThrow(/maxChunkBytes/);
    expect(() => mergeConfig({ execTimeoutMs: 700_000 })).toThrow(/execTimeoutMs/);
    expect(() => mergeConfig({ allowPrivateFetch: "yes" })).toThrow(/allowPrivateFetch/);
  });

  it("accepts the execution and fetch settings", () => {
    const config = mergeConfig({ inlineOutputBytes: 2048, replyBytes: 1024, execTimeoutMs: 5000, allowPrivateFetch: true });
    expect(config).toMatchObject({ inlineOutputBytes: 2048, replyBytes: 1024, execTimeoutMs: 5000, allowPrivateFetch: true });
  });
});

describe("paths", () => {
  let box: ReturnType<typeof sandbox> | undefined;
  afterEach(() => box?.cleanup());

  it("finds the repository root from a subfolder", () => {
    box = sandbox();
    const deep = join(box.project, "src", "deep");
    mkdirSync(deep, { recursive: true });
    expect(findProjectRoot(deep)).toBe(box.project);
  });

  it("gives readable, stable, distinct keys", () => {
    expect(projectKey("/work/My App")).toMatch(/^my-app-[0-9a-f]{12}$/);
    expect(projectKey("/work/My App")).toBe(projectKey("/work/My App"));
    expect(projectKey("/a/app")).not.toBe(projectKey("/b/app"));
  });
});
