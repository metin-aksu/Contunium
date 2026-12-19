import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/shared/config.ts";
import { ProjectStore } from "../src/store/store.ts";
import { sandbox } from "./helpers.ts";

const DAY = 24 * 60 * 60 * 1000;

const vitestOutput = [
  " ✓ src/user.test.ts (12 tests)",
  " ✓ src/auth.test.ts (8 tests)",
  " × src/payment-refund.test.ts (3 tests)",
  "",
  " FAIL  src/payment-refund.test.ts > refund > returns the refunded amount",
  "AssertionError: expected 0 to be 100",
  "",
  " Test Files  1 failed | 2 passed (3)",
  "      Tests  1 failed | 22 passed (23)",
].join("\n");

describe("ProjectStore", () => {
  let box: ReturnType<typeof sandbox>;
  let clock: number;
  let store: ProjectStore;
  const open = () => ProjectStore.open({ projectRoot: box.project, home: box.home, now: () => clock });

  beforeEach(() => {
    box = sandbox();
    clock = Date.UTC(2026, 11, 15);
    store = open();
  });
  afterEach(() => {
    store.close();
    box.cleanup();
  });

  it("creates a private database per project", () => {
    if (process.platform !== "win32") {
      expect(statSync(store.dbPath).mode & 0o777).toBe(0o600);
    }
    expect(store.dbPath.startsWith(box.home)).toBe(true);
  });

  it("indexes output and finds it by word, stem and substring", () => {
    const result = store.index({ kind: "output", label: "pnpm test", origin: "pnpm test", content: vitestOutput });
    expect(result.reused).toBe(false);
    expect(result.chunks).toBe(1);

    expect(store.search("refunded amount")[0]?.sourceId).toBe(result.sourceId);
    expect(store.search("refunds")[0]?.sourceId).toBe(result.sourceId); // porter stem
    expect(store.search("payment-refund.test")[0]?.sourceId).toBe(result.sourceId); // trigram
    expect(store.search("kubernetes")).toEqual([]);
  });

  it("ranks the chunk that matches every word above partial matches", () => {
    store.index({ kind: "text", label: "a", content: "database connection refused on startup" });
    const both = store.index({ kind: "text", label: "b", content: "refund failed: database timeout while saving refund" });
    store.index({ kind: "text", label: "c", content: "refund email sent" });
    expect(store.search("refund database")[0]?.sourceId).toBe(both.sourceId);
  });

  it("masks secrets before storing and reports how many", () => {
    const result = store.index({ kind: "output", label: "env", content: ["GITHUB_TOKEN=gh", "p_0123456789abcdefghijABCDEFGHIJ012345\nok"].join("") });
    expect(result.redactions).toBe(1);
    const text = store.readSource(result.sourceId)!.text;
    expect(text).not.toContain("ghp_0123456789");
    expect(store.search("0123456789abcdefghijABCDEFGHIJ")).toEqual([]);
  });

  it("masks secrets in the label and origin too", () => {
    const key = ["gh", "p_0123456789abcdefghijABCDEFGHIJ012345"].join("");
    const command = `GITHUB_TOKEN=${key} pnpm test`;
    const result = store.index({ kind: "output", label: command, origin: `bash: ${command}`, content: "ok" });
    const source = store.getSource(result.sourceId)!;
    expect(source.label).toBe("GITHUB_TOKEN=[REDACTED:github-token] pnpm test");
    expect(source.origin).not.toContain(key);
    store.close();
    for (const file of [store.dbPath, `${store.dbPath}-wal`]) {
      if (existsSync(file)) expect(readFileSync(file).includes(key)).toBe(false);
    }
    store = open();
  });

  it("can keep secrets when masking is turned off", () => {
    store.close();
    store = ProjectStore.open({ projectRoot: box.project, home: box.home, config: { ...DEFAULT_CONFIG, redactSecrets: false } });
    const result = store.index({ kind: "text", label: "raw", content: "API_KEY=abcdefgh12345678" });
    expect(store.readSource(result.sourceId)!.text).toBe("API_KEY=abcdefgh12345678");
  });

  it("stores normalized text that rebuilds exactly, in pages", () => {
    const content = Array.from({ length: 3000 }, (_, i) => `\u001b[2mline ${i}\u001b[0m`).join("\n");
    const result = store.index({ kind: "output", label: "long", content });
    expect(result.chunks).toBeGreaterThan(5);
    const whole = store.readSource(result.sourceId)!;
    expect(whole.text).toBe(content.replace(/\u001b\[\d+m/g, ""));
    expect(whole.nextSeq).toBeNull();

    const page = store.readSource(result.sourceId, { maxBytes: 4096 })!;
    expect(page.nextSeq).toBe(1);
    const rest = store.readSource(result.sourceId, { fromSeq: page.nextSeq! })!;
    expect(page.text + rest.text).toBe(whole.text);
  });

  it("reuses identical content and replaces a changed file", () => {
    const first = store.index({ kind: "file", label: "a.md", origin: "/p/a.md", content: "# A\n\nold text\n" });
    const again = store.index({ kind: "file", label: "a.md", origin: "/p/a.md", content: "# A\n\nold text\n" });
    expect(again).toMatchObject({ sourceId: first.sourceId, reused: true });

    const changed = store.index({ kind: "file", label: "a.md", origin: "/p/a.md", content: "# A\n\nnew text\n" });
    expect(changed.replaced).toBe(1);
    expect(changed.sourceId).not.toBe(first.sourceId); // ids are never reused
    expect(store.getSource(first.sourceId)).toBeUndefined();
    expect(store.search("old")).toEqual([]);
    expect(store.search("new")[0]?.sourceId).toBe(changed.sourceId);
  });

  it("keeps every run of the same command as history", () => {
    store.index({ kind: "output", label: "npm test", origin: "npm test", content: "run one failed" });
    store.index({ kind: "output", label: "npm test", origin: "npm test", content: "run two passed" });
    expect(store.listSources({ kind: "output" })).toHaveLength(2);
  });

  it("hides expired sources from search and purges them", () => {
    const result = store.index({ kind: "output", label: "old run", content: "stale failure output" });
    expect(result.expiresAt).toBe(clock + DEFAULT_CONFIG.retentionDays.output * DAY);
    clock += (DEFAULT_CONFIG.retentionDays.output + 1) * DAY;
    expect(store.search("stale failure")).toEqual([]);
    expect(store.purge({ expired: true })).toBe(1);
    expect(store.getSource(result.sourceId)).toBeUndefined();
  });

  it("purges expired data on open once it is due", () => {
    store.index({ kind: "output", label: "old", content: "something old" });
    store.close();
    clock += 30 * DAY;
    store = open();
    expect(store.stats().sources).toBe(0);
  });

  it("purges by session and by source", () => {
    const a = store.index({ kind: "output", label: "a", content: "alpha output", sessionId: "s1" });
    store.index({ kind: "output", label: "b", content: "beta output", sessionId: "s2" });
    expect(store.purge({ sessionId: "s1" })).toBe(1);
    expect(store.getSource(a.sourceId)).toBeUndefined();
    expect(store.purge({ sourceId: 999 })).toBe(0);
    expect(store.purge({ all: true })).toBe(1);
    expect(store.stats().sources).toBe(0);
  });

  it("shows repeated text once in search results", () => {
    store.index({ kind: "output", label: "run 1", origin: "npm test", content: "FAIL refund test\nExpected 100" });
    store.index({ kind: "text", label: "paste", content: "FAIL refund test\nExpected 100" });
    store.index({ kind: "text", label: "other", content: "refund flow notes" });
    const hits = store.search("refund", { limit: 5 });
    expect(hits).toHaveLength(2);
    expect(new Set(hits.map((h) => h.snippet)).size).toBe(2);
  });

  it("filters search by kind and source", () => {
    const out = store.index({ kind: "output", label: "o", content: "shared keyword here" });
    const txt = store.index({ kind: "text", label: "t", content: "shared keyword there" });
    expect(store.search("keyword", { kinds: ["text"] }).map((h) => h.sourceId)).toEqual([txt.sourceId]);
    expect(store.search("keyword", { sourceId: out.sourceId }).map((h) => h.sourceId)).toEqual([out.sourceId]);
  });

  it("reports stats and savings", () => {
    store.index({ kind: "output", label: "o", content: "x".repeat(1000) });
    store.recordSaving({ tool: "Bash", rawBytes: 10_000, contextBytes: 500 });
    const stats = store.stats();
    expect(stats.sources).toBe(1);
    expect(stats.sourcesByKind.output).toBe(1);
    expect(stats.savings).toEqual({ events: 1, rawBytes: 10_000, contextBytes: 500, keptOutPercent: 95 });
  });

  it("survives two connections opening a new database at once", () => {
    const other = ProjectStore.open({ projectRoot: box.project, home: box.home });
    other.index({ kind: "text", label: "from other", content: "written by the second connection" });
    other.close();
    expect(store.search("second connection")).toHaveLength(1);
  });

  it("never treats agent-typed FTS syntax as an error", () => {
    store.index({ kind: "text", label: "t", content: "NEAR the end AND (maybe) not" });
    for (const query of ['"unbalanced', "a OR", "NEAR(", "-", "*", "col:value", "^start"]) {
      expect(() => store.search(query)).not.toThrow();
    }
  });
});
