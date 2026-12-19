import type { DatabaseSync } from "node:sqlite";

/**
 * Schema changes, applied in order. PRAGMA user_version holds how many have
 * run. Never edit a shipped migration: add a new one.
 */
const MIGRATIONS: string[] = [
  // 1: sources, lossless chunks, two full-text indexes, savings log.
  `
  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- AUTOINCREMENT: an id the agent was given never points at other content later.
  CREATE TABLE sources (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    kind         TEXT    NOT NULL CHECK (kind IN ('output', 'file', 'url', 'text')),
    label        TEXT    NOT NULL,
    origin       TEXT,
    session_id   TEXT,
    content_hash TEXT    NOT NULL,
    raw_bytes    INTEGER NOT NULL,
    stored_bytes INTEGER NOT NULL,
    chunk_count  INTEGER NOT NULL,
    redactions   INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    expires_at   INTEGER
  );
  CREATE UNIQUE INDEX sources_identity ON sources (kind, IFNULL(origin, ''), content_hash);
  CREATE INDEX sources_origin  ON sources (kind, origin);
  CREATE INDEX sources_session ON sources (session_id);
  CREATE INDEX sources_expiry  ON sources (expires_at) WHERE expires_at IS NOT NULL;

  CREATE TABLE chunks (
    id        INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
    seq       INTEGER NOT NULL,
    heading   TEXT    NOT NULL DEFAULT '',
    content   TEXT    NOT NULL
  );
  CREATE UNIQUE INDEX chunks_order ON chunks (source_id, seq);

  -- Words, with English stemming: "refunds" finds "refund".
  CREATE VIRTUAL TABLE chunks_words USING fts5 (
    heading, content,
    content = 'chunks', content_rowid = 'id',
    tokenize = 'porter unicode61 remove_diacritics 2'
  );
  -- Substrings: paths, identifiers and parts of words ("auth.ts", "Refund").
  -- Queried with LIKE, which uses this index. detail=none keeps no token
  -- positions: about a tenth of the size of a full trigram index.
  CREATE VIRTUAL TABLE chunks_grams USING fts5 (
    content,
    content = 'chunks', content_rowid = 'id',
    tokenize = 'trigram', detail = 'none'
  );

  CREATE TRIGGER chunks_after_insert AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_words (rowid, heading, content) VALUES (new.id, new.heading, new.content);
    INSERT INTO chunks_grams (rowid, content) VALUES (new.id, new.content);
  END;
  CREATE TRIGGER chunks_after_delete AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_words (chunks_words, rowid, heading, content) VALUES ('delete', old.id, old.heading, old.content);
    INSERT INTO chunks_grams (chunks_grams, rowid, content) VALUES ('delete', old.id, old.content);
  END;

  -- One row each time output was kept out of the agent's context.
  CREATE TABLE savings (
    id            INTEGER PRIMARY KEY,
    session_id    TEXT,
    tool          TEXT    NOT NULL,
    raw_bytes     INTEGER NOT NULL,
    context_bytes INTEGER NOT NULL,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX savings_session ON savings (session_id);
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export class SchemaTooNewError extends Error {
  override name = "SchemaTooNewError";
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

/**
 * Brings the schema up to date. Hooks of parallel agent sessions can open a
 * fresh database at the same moment, so the version is read again after the
 * write lock is held, and a step another process already ran is skipped.
 */
export function migrate(db: DatabaseSync): void {
  if (userVersion(db) === MIGRATIONS.length) return;
  for (;;) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const version = userVersion(db);
      if (version > MIGRATIONS.length) {
        throw new SchemaTooNewError(
          `This database was written by a newer Contunium (schema ${version}; this version knows ${MIGRATIONS.length}). Update Contunium.`,
        );
      }
      if (version === MIGRATIONS.length) {
        db.exec("COMMIT");
        return;
      }
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
