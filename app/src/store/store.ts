import { createHash } from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { type ContuniumConfig, DEFAULT_CONFIG, type SourceKind, SOURCE_KINDS } from "../shared/config.ts";
import { contuniumHome, ensurePrivateDir, projectDataDir } from "../shared/paths.ts";
import { byteLength, type ChunkFormat, chunkText } from "./chunker.ts";
import { normalizeOutput } from "./normalize.ts";
import { redactSecrets } from "./redact.ts";
import { migrate } from "./schema.ts";
import { buildFtsQueries, buildSnippet, reciprocalRankFusion } from "./search.ts";
import { sqlite } from "./sqlite.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BUSY_TIMEOUT_MS = 5000;
/** Kinds where a new copy of the same origin replaces the old one. */
const REPLACED_ON_REINDEX: ReadonlySet<SourceKind> = new Set(["file", "url"]);

export interface IndexInput {
  kind: SourceKind;
  /** Short name shown in search results: a command, a file name, a title. */
  label: string;
  /** Where it came from: the command line, a file path, a URL. */
  origin?: string;
  content: string;
  sessionId?: string;
  format?: ChunkFormat;
}

export interface IndexResult {
  sourceId: number;
  label: string;
  chunks: number;
  rawBytes: number;
  storedBytes: number;
  redactions: number;
  /** The same content from the same origin was already indexed. */
  reused: boolean;
  /** Older copies of the same file or URL that this one replaced. */
  replaced: number;
  expiresAt: number | null;
}

export interface SourceRecord {
  id: number;
  kind: SourceKind;
  label: string;
  origin: string | null;
  sessionId: string | null;
  rawBytes: number;
  storedBytes: number;
  chunkCount: number;
  redactions: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

export interface SearchOptions {
  limit?: number;
  kinds?: SourceKind[];
  sourceId?: number;
  sessionId?: string;
  snippetBytes?: number;
}

export interface SearchHit {
  sourceId: number;
  kind: SourceKind;
  label: string;
  origin: string | null;
  chunkId: number;
  seq: number;
  heading: string;
  snippet: string;
  score: number;
}

export interface StoreStats {
  projectRoot: string;
  dbPath: string;
  dbBytes: number;
  sources: number;
  chunks: number;
  storedBytes: number;
  sourcesByKind: Record<SourceKind, number>;
  savings: SavingsTotals;
  sessionSavings?: SavingsTotals;
}

export interface SavingsTotals {
  /** Tool calls measured. */
  events: number;
  /** Output the tools produced. */
  rawBytes: number;
  /** What reached the agent's context. */
  contextBytes: number;
  keptOutPercent: number;
}

export type PurgeTarget =
  | { expired: true }
  | { all: true }
  | { sourceId: number }
  | { sessionId: string };

export interface OpenOptions {
  projectRoot: string;
  home?: string;
  config?: ContuniumConfig;
  /** Clock override for tests. */
  now?: () => number;
}

interface SourceRow {
  id: number;
  kind: SourceKind;
  label: string;
  origin: string | null;
  session_id: string | null;
  raw_bytes: number;
  stored_bytes: number;
  chunk_count: number;
  redactions: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

function toRecord(row: SourceRow): SourceRecord {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    origin: row.origin,
    sessionId: row.session_id,
    rawBytes: row.raw_bytes,
    storedBytes: row.stored_bytes,
    chunkCount: row.chunk_count,
    redactions: row.redactions,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

/**
 * One project's index: a SQLite file under `<home>/projects/<key>/`.
 * Every project has its own file, so projects never see each other's
 * output and deleting a project's data is deleting one folder.
 */
export class ProjectStore {
  readonly projectRoot: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly config: ContuniumConfig;
  private readonly now: () => number;

  private constructor(projectRoot: string, dbPath: string, db: DatabaseSync, config: ContuniumConfig, now: () => number) {
    this.projectRoot = projectRoot;
    this.dbPath = dbPath;
    this.db = db;
    this.config = config;
    this.now = now;
  }

  static open(options: OpenOptions): ProjectStore {
    const { DatabaseSync } = sqlite();
    const home = options.home ?? contuniumHome();
    const dir = projectDataDir(options.projectRoot, home);
    ensurePrivateDir(dir);
    const dbPath = join(dir, "contunium.db");
    const isNew = !existsSync(dbPath);

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      db.exec("PRAGMA journal_mode = WAL");
      // After a checkpoint the WAL file shrinks back to this size instead of staying at its peak.
      db.exec("PRAGMA journal_size_limit = 4194304");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("PRAGMA foreign_keys = ON");
      if (isNew && process.platform !== "win32") chmodSync(dbPath, 0o600);
      migrate(db);
    } catch (error) {
      db.close();
      throw error;
    }

    const store = new ProjectStore(options.projectRoot, dbPath, db, options.config ?? DEFAULT_CONFIG, options.now ?? Date.now);
    store.setMeta("project_root", options.projectRoot);
    store.purgeExpiredIfDue();
    return store;
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  /**
   * Stores content for later search. The text is normalized (no terminal
   * escapes) and, unless turned off, has secrets masked before it touches
   * the disk.
   */
  index(input: IndexInput): IndexResult {
    if (!(SOURCE_KINDS as readonly string[]).includes(input.kind)) throw new Error(`Unknown source kind: ${input.kind}`);
    // A long-running MCP server never reopens the store, so cleanup is checked here too.
    this.purgeExpiredIfDue();
    const rawBytes = byteLength(input.content);
    const normalized = normalizeOutput(input.content);
    const redaction = this.config.redactSecrets ? redactSecrets(normalized) : { text: normalized, count: 0 };
    const text = redaction.text;
    const hash = createHash("sha256").update(text).digest("hex");
    const now = this.now();
    const retention = this.config.retentionDays[input.kind];
    const expiresAt = retention > 0 ? now + retention * DAY_MS : null;
    // A command line can carry a secret too (`API_KEY=… pnpm test`); `redactions` counts the text's only.
    const mask = (value: string) => (this.config.redactSecrets ? redactSecrets(value).text : value);
    const origin = input.origin === undefined ? null : mask(input.origin);
    const label = mask(input.label.trim()) || origin || input.kind;

    return this.transaction(() => {
      const existing = this.db
        .prepare("SELECT id, chunk_count FROM sources WHERE kind = ? AND IFNULL(origin, '') = IFNULL(?, '') AND content_hash = ?")
        .get(input.kind, origin, hash) as { id: number; chunk_count: number } | undefined;

      if (existing) {
        this.db
          .prepare("UPDATE sources SET updated_at = ?, expires_at = ?, label = ?, session_id = COALESCE(?, session_id) WHERE id = ?")
          .run(now, expiresAt, label, input.sessionId ?? null, existing.id);
        return {
          sourceId: existing.id,
          label,
          chunks: existing.chunk_count,
          rawBytes,
          storedBytes: byteLength(text),
          redactions: redaction.count,
          reused: true,
          replaced: 0,
          expiresAt,
        };
      }

      let replaced = 0;
      if (origin && REPLACED_ON_REINDEX.has(input.kind)) {
        const stale = this.db.prepare("SELECT id FROM sources WHERE kind = ? AND origin = ?").all(input.kind, origin) as { id: number }[];
        for (const { id } of stale) this.deleteSource(id);
        replaced = stale.length;
      }

      const chunks = chunkText(text, { maxBytes: this.config.maxChunkBytes, format: input.format ?? "auto" });
      const result = this.db
        .prepare(
          `INSERT INTO sources (kind, label, origin, session_id, content_hash, raw_bytes, stored_bytes, chunk_count, redactions, created_at, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.kind, label, origin, input.sessionId ?? null, hash, rawBytes, byteLength(text), chunks.length, redaction.count, now, now, expiresAt);
      const sourceId = Number(result.lastInsertRowid);

      const insertChunk = this.db.prepare("INSERT INTO chunks (source_id, seq, heading, content) VALUES (?, ?, ?, ?)");
      chunks.forEach((chunk, seq) => insertChunk.run(sourceId, seq, chunk.heading, chunk.content));

      return {
        sourceId,
        label,
        chunks: chunks.length,
        rawBytes,
        storedBytes: byteLength(text),
        redactions: redaction.count,
        reused: false,
        replaced,
        expiresAt,
      };
    });
  }

  /**
   * Ranks chunks against a free-text query. Three ranked lists (all words,
   * any word, substrings) are fused with Reciprocal Rank Fusion, so a chunk
   * that matches many ways comes first. Expired sources are never returned.
   */
  search(query: string, options: SearchOptions = {}): SearchHit[] {
    const limit = Math.min(Math.max(options.limit ?? 5, 1), 50);
    const queries = buildFtsQueries(query);
    const pool = Math.max(limit * 4, 20);

    const filters: string[] = ["(s.expires_at IS NULL OR s.expires_at > ?)"];
    const params: SQLInputValue[] = [this.now()];
    if (options.kinds?.length) {
      filters.push(`s.kind IN (${options.kinds.map(() => "?").join(", ")})`);
      params.push(...options.kinds);
    }
    if (options.sourceId !== undefined) {
      filters.push("s.id = ?");
      params.push(options.sourceId);
    }
    if (options.sessionId !== undefined) {
      filters.push("s.session_id = ?");
      params.push(options.sessionId);
    }
    const where = filters.join(" AND ");

    const byWords = (match: string | null): number[] => {
      if (!match) return [];
      const rows = this.db
        .prepare(
          `SELECT c.id AS id FROM chunks_words
           JOIN chunks c ON c.id = chunks_words.rowid
           JOIN sources s ON s.id = c.source_id
           WHERE chunks_words MATCH ? AND ${where}
           ORDER BY bm25(chunks_words, 2.0, 1.0)
           LIMIT ?`,
        )
        .all(match, ...params, pool) as { id: number }[];
      return rows.map((row) => row.id);
    };

    // The substring index has no ranking: chunks matching more pieces come
    // first, newer chunks break ties.
    const bySubstrings = (patterns: string[]): number[] => {
      const hits = new Map<number, number>();
      const find = this.db.prepare(
        `SELECT c.id AS id FROM chunks_grams
         JOIN chunks c ON c.id = chunks_grams.rowid
         JOIN sources s ON s.id = c.source_id
         WHERE chunks_grams.content LIKE ? AND ${where}
         ORDER BY c.id DESC
         LIMIT ?`,
      );
      for (const pattern of patterns) {
        for (const row of find.all(pattern, ...params, pool) as { id: number }[]) {
          hits.set(row.id, (hits.get(row.id) ?? 0) + 1);
        }
      }
      return [...hits.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]).map(([id]) => id);
    };

    const scores = reciprocalRankFusion([byWords(queries.wordsAll), byWords(queries.wordsAny), bySubstrings(queries.grams)]);
    const ranking = [...scores.entries()].sort((a, b) => b[1] - a[1]);
    if (ranking.length === 0) return [];

    const getChunk = this.db.prepare(
      `SELECT c.id, c.seq, c.heading, c.content, s.id AS source_id, s.kind, s.label, s.origin
       FROM chunks c JOIN sources s ON s.id = c.source_id WHERE c.id = ?`,
    );
    const snippetBytes = options.snippetBytes ?? this.config.snippetBytes;
    const hits: SearchHit[] = [];
    // The same text indexed twice (a re-run command, a pasted copy) would
    // fill the agent's context with repeats: show each snippet once.
    const seen = new Set<string>();
    for (const [chunkId, score] of ranking) {
      if (hits.length === limit) break;
      const row = getChunk.get(chunkId) as {
        id: number;
        seq: number;
        heading: string;
        content: string;
        source_id: number;
        kind: SourceKind;
        label: string;
        origin: string | null;
      };
      const snippet = buildSnippet(row.content, query, snippetBytes);
      const key = snippet.trim();
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        sourceId: row.source_id,
        kind: row.kind,
        label: row.label,
        origin: row.origin,
        chunkId: row.id,
        seq: row.seq,
        heading: row.heading,
        snippet,
        score: Number(score.toFixed(5)),
      });
    }
    return hits;
  }

  getSource(id: number): SourceRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sources WHERE id = ?").get(id) as SourceRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  /** The source stored or refreshed last in this session, or in the project when the session has none; expired sources are skipped. */
  latestSource(sessionId?: string): SourceRecord | undefined {
    const live = "(expires_at IS NULL OR expires_at > ?) ORDER BY updated_at DESC, id DESC LIMIT 1";
    const now = this.now();
    const row = ((sessionId ? this.db.prepare(`SELECT * FROM sources WHERE session_id = ? AND ${live}`).get(sessionId, now) : undefined) ??
      this.db.prepare(`SELECT * FROM sources WHERE ${live}`).get(now)) as SourceRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  listSources(options: { limit?: number; kind?: SourceKind } = {}): SourceRecord[] {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 500);
    const rows = (
      options.kind
        ? this.db.prepare("SELECT * FROM sources WHERE kind = ? ORDER BY updated_at DESC, id DESC LIMIT ?").all(options.kind, limit)
        : this.db.prepare("SELECT * FROM sources ORDER BY updated_at DESC, id DESC LIMIT ?").all(limit)
    ) as unknown as SourceRow[];
    return rows.map(toRecord);
  }

  /**
   * The stored text of a source, rebuilt from its chunks. With `maxBytes`,
   * reading stops at a chunk boundary and `nextSeq` says where to go on.
   */
  readSource(id: number, options: { fromSeq?: number; maxBytes?: number } = {}): { text: string; nextSeq: number | null } | undefined {
    if (!this.getSource(id)) return undefined;
    const rows = this.db
      .prepare("SELECT seq, content FROM chunks WHERE source_id = ? AND seq >= ? ORDER BY seq")
      .all(id, options.fromSeq ?? 0) as { seq: number; content: string }[];
    const budget = options.maxBytes ?? Number.POSITIVE_INFINITY;
    let text = "";
    let used = 0;
    for (const row of rows) {
      const size = byteLength(row.content);
      if (used > 0 && used + size > budget) return { text, nextSeq: row.seq };
      text += row.content;
      used += size;
    }
    return { text, nextSeq: null };
  }

  /** Logs that `rawBytes` of output reached the agent as `contextBytes`. */
  recordSaving(entry: { tool: string; rawBytes: number; contextBytes: number; sessionId?: string }): void {
    this.db
      .prepare("INSERT INTO savings (session_id, tool, raw_bytes, context_bytes, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(entry.sessionId ?? null, entry.tool, entry.rawBytes, entry.contextBytes, this.now());
  }

  /** Store totals; savings for one session too when sessionId is given. */
  stats(sessionId?: string): StoreStats {
    const totals = this.db
      .prepare("SELECT COUNT(*) AS sources, COALESCE(SUM(chunk_count), 0) AS chunks, COALESCE(SUM(stored_bytes), 0) AS stored FROM sources")
      .get() as { sources: number; chunks: number; stored: number };
    const byKind = Object.fromEntries(SOURCE_KINDS.map((kind) => [kind, 0])) as Record<SourceKind, number>;
    for (const row of this.db.prepare("SELECT kind, COUNT(*) AS n FROM sources GROUP BY kind").all() as { kind: SourceKind; n: number }[]) {
      byKind[row.kind] = row.n;
    }
    const savings = this.savingsTotals();

    return {
      projectRoot: this.projectRoot,
      dbPath: this.dbPath,
      dbBytes: fileSize(this.dbPath) + fileSize(`${this.dbPath}-wal`),
      sources: totals.sources,
      chunks: totals.chunks,
      storedBytes: totals.stored,
      sourcesByKind: byKind,
      savings,
      ...(sessionId === undefined ? {} : { sessionSavings: this.savingsTotals(sessionId) }),
    };
  }

  /** When output was kept out in one session and how many bytes of it, oldest first. */
  keptOut(sessionId: string): { at: number; bytes: number }[] {
    const rows = this.db
      .prepare("SELECT created_at AS at, raw_bytes - context_bytes AS bytes FROM savings WHERE session_id = ? AND raw_bytes > context_bytes ORDER BY created_at, id")
      .all(sessionId) as { at: number; bytes: number }[];
    return rows.map((row) => ({ at: Number(row.at), bytes: Number(row.bytes) }));
  }

  private savingsTotals(sessionId?: string): SavingsTotals {
    const row = (
      sessionId === undefined
        ? this.db.prepare("SELECT COUNT(*) AS events, COALESCE(SUM(raw_bytes), 0) AS raw, COALESCE(SUM(context_bytes), 0) AS ctx FROM savings").get()
        : this.db
            .prepare("SELECT COUNT(*) AS events, COALESCE(SUM(raw_bytes), 0) AS raw, COALESCE(SUM(context_bytes), 0) AS ctx FROM savings WHERE session_id = ?")
            .get(sessionId)
    ) as { events: number; raw: number; ctx: number };
    const keptOut = row.raw > 0 ? ((row.raw - row.ctx) / row.raw) * 100 : 0;
    return { events: row.events, rawBytes: row.raw, contextBytes: row.ctx, keptOutPercent: Number(Math.max(0, keptOut).toFixed(1)) };
  }

  /** Distinct Markdown heading paths of a source, in document order. */
  outline(sourceId: number, max = 20): string[] {
    const rows = this.db
      .prepare("SELECT heading FROM chunks WHERE source_id = ? AND heading != '' ORDER BY seq")
      .all(sourceId) as { heading: string }[];
    return [...new Set(rows.map((row) => row.heading))].slice(0, max);
  }


  /** Deletes indexed sources; returns how many. Cannot be undone. */
  purge(target: PurgeTarget): number {
    const removed = this.transaction(() => {
      let ids: number[];
      if ("expired" in target) {
        ids = this.ids("SELECT id FROM sources WHERE expires_at IS NOT NULL AND expires_at <= ?", this.now());
      } else if ("all" in target) {
        ids = this.ids("SELECT id FROM sources");
        this.db.exec("DELETE FROM savings");
      } else if ("sourceId" in target) {
        ids = this.ids("SELECT id FROM sources WHERE id = ?", target.sourceId);
      } else {
        ids = this.ids("SELECT id FROM sources WHERE session_id = ?", target.sessionId);
        this.db.prepare("DELETE FROM savings WHERE session_id = ?").run(target.sessionId);
      }
      for (const id of ids) this.deleteSource(id);
      if ("expired" in target) this.setMeta("last_purge_at", String(this.now()));
      return ids.length;
    });
    if ("all" in target && removed > 0) this.db.exec("VACUUM");
    return removed;
  }

  private purgeExpiredIfDue(): void {
    const last = Number(this.getMeta("last_purge_at") ?? 0);
    if (this.now() - last >= PURGE_INTERVAL_MS) this.purge({ expired: true });
  }

  private deleteSource(id: number): void {
    // Chunks first, so their delete trigger keeps both full-text indexes in step.
    this.db.prepare("DELETE FROM chunks WHERE source_id = ?").run(id);
    this.db.prepare("DELETE FROM sources WHERE id = ?").run(id);
  }

  private ids(sql: string, ...params: SQLInputValue[]): number[] {
    return (this.db.prepare(sql).all(...params) as { id: number }[]).map((row) => row.id);
  }

  private getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
