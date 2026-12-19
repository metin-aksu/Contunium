import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fillerText, leakText, openModes, report, SECRETS, scanDisk, secretsIn } from "../scripts/security.ts";
import { redactSecrets } from "../src/store/redact.ts";
import { sandbox } from "./helpers.ts";

describe("security check", () => {
  let box: ReturnType<typeof sandbox>;
  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  it("puts every secret in an output long enough to be shortened and short of Claude Code's 30,000 characters", () => {
    const text = leakText();
    expect(secretsIn(text)).toHaveLength(SECRETS.length);
    expect(Buffer.byteLength(text)).toBeGreaterThan(6 * 1024);
    expect(text.length).toBeLessThan(30_000);
    expect(secretsIn(fillerText())).toEqual([]);
    // A search for a secret's own words finds its line, not the secret: the query holds none.
    for (const s of SECRETS) expect(secretsIn(s.query)).toEqual([]);
  });

  it("Contunium masks every one of them", () => {
    const masked = redactSecrets(leakText());
    expect(secretsIn(masked.text).map((s) => s.name)).toEqual([]);
    expect(masked.count).toBeGreaterThanOrEqual(SECRETS.length);
  });

  it("finds a secret in any file on disk, and folders and files others can read", () => {
    const root = join(box.base, "place");
    mkdirSync(join(root, "data"), { recursive: true, mode: 0o700 });
    chmodSync(join(root, "data"), 0o700);
    writeFileSync(join(root, "data", "store.db-wal"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(SECRETS[2]!.line), Buffer.from([0])]), { mode: 0o600 });
    writeFileSync(join(root, "own.log"), leakText());
    mkdirSync(join(root, "shared"), { mode: 0o755 });
    chmodSync(join(root, "shared"), 0o755);
    writeFileSync(join(root, "shared", "index.db"), "nothing secret");
    chmodSync(join(root, "shared", "index.db"), 0o644);

    mkdirSync(join(root, "mine", "deeper"), { recursive: true, mode: 0o755 });
    writeFileSync(join(root, "mine", "deeper", "cache.db"), "", { mode: 0o644 });
    chmodSync(join(root, "mine", "deeper"), 0o700);

    const found = scanDisk(root, new Set([join(root, "own.log")]));
    expect([...found.entries()]).toEqual([[SECRETS[2]!.name, ["data/store.db-wal"]]]);
    // What is inside a folder the check skips judging is still judged.
    const open = openModes(root, new Set([join(root, "own.log")])).filter((entry) => !entry.startsWith("mine "));
    expect(open.sort()).toEqual(["mine/deeper/cache.db 0644", "shared 0755", "shared/index.db 0644"]);
  });

  it("reports each path, and which kinds each tool kept off the disk", () => {
    const text = report([
      {
        tool: { name: "Contunium", version: "1.0.0" },
        results: [{ path: "index: text", shown: [], searched: [], disk: new Map(), open: [] }],
      },
      {
        tool: { name: "other", version: "2.0.0" },
        results: [
          { path: "index: text", shown: [], searched: ["GitHub token"], disk: new Map([["GitHub token", ["home/.other/store.db"]]]), open: ["home/.other 0755", "home/.other/projects/30f072dbd70e0104 0755"] },
          { path: "hook: Read", shown: null, searched: [], disk: new Map(), open: [], note: "failed: refused" },
        ],
      },
    ]);
    expect(text).toContain(`| index: text | 0/${SECRETS.length} | 0/${SECRETS.length} | 0/${SECRETS.length} | 0 |  |`);
    expect(text).toContain(`| index: text | 0/${SECRETS.length} | 1/${SECRETS.length} | 1/${SECRETS.length} (store.db) | 2 |  |`);
    expect(text).toContain(`| hook: Read | not changed | 0/${SECRETS.length} | 0/${SECRETS.length} | 0 | failed: refused |`);
    expect(text).toContain("Open: .other 0755, .other/projects/<id> 0755.");
    expect(text).toContain("| GitHub token | yes | on disk (index: text) |");
  });
});
