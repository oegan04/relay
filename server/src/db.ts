import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- An upload portal: one share link that collects originals from many phones.
CREATE TABLE IF NOT EXISTS collections (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  instructions  TEXT NOT NULL DEFAULT '',
  upload_token  TEXT NOT NULL UNIQUE,
  created_at    INTEGER NOT NULL,
  closed_at     INTEGER
);

-- Content-addressed originals. Identical bytes are stored exactly once.
CREATE TABLE IF NOT EXISTS objects (
  sha256     TEXT PRIMARY KEY,
  size       INTEGER NOT NULL,
  -- Recorded during the finalize pass so ZIP downloads never re-read the file.
  crc32      INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id                 TEXT PRIMARY KEY,
  collection_id      TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  sha256             TEXT NOT NULL REFERENCES objects(sha256),
  filename           TEXT NOT NULL,
  content_type       TEXT NOT NULL,
  size               INTEGER NOT NULL,
  kind               TEXT NOT NULL,
  uploaded_at        INTEGER NOT NULL,
  captured_at        INTEGER,
  uploader_name      TEXT NOT NULL DEFAULT '',
  uploader_note      TEXT NOT NULL DEFAULT '',
  -- 'verified' when the client-computed SHA-256 matched the bytes we stored.
  integrity          TEXT NOT NULL,
  client_sha256      TEXT,
  -- Set when the picker handed us a re-encoded copy instead of the camera original.
  recompressed       INTEGER NOT NULL DEFAULT 0,
  recompressed_note  TEXT NOT NULL DEFAULT '',
  probe_state        TEXT NOT NULL DEFAULT 'pending',
  probe_json         TEXT,
  width              INTEGER,
  height             INTEGER,
  duration_ms        INTEGER,
  video_codec        TEXT,
  audio_codec        TEXT,
  bit_rate           INTEGER,
  thumb_ext          TEXT,
  starred            INTEGER NOT NULL DEFAULT 0,
  downloaded_at      INTEGER,
  deleted_at         INTEGER
);

CREATE INDEX IF NOT EXISTS assets_by_collection ON assets(collection_id, uploaded_at DESC);
CREATE INDEX IF NOT EXISTS assets_by_sha ON assets(sha256);

-- Resumable upload sessions. Rows survive restarts so a phone can pick up
-- exactly where it left off after a dropped connection.
CREATE TABLE IF NOT EXISTS uploads (
  id             TEXT PRIMARY KEY,
  collection_id  TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  fingerprint    TEXT NOT NULL,
  filename       TEXT NOT NULL,
  content_type   TEXT NOT NULL,
  size           INTEGER NOT NULL,
  chunk_size     INTEGER NOT NULL,
  total_chunks   INTEGER NOT NULL,
  client_sha256  TEXT,
  captured_at    INTEGER,
  uploader_name  TEXT NOT NULL DEFAULT '',
  uploader_note  TEXT NOT NULL DEFAULT '',
  recompressed   INTEGER NOT NULL DEFAULT 0,
  recompressed_note TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL,
  asset_id       TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS uploads_by_fingerprint ON uploads(collection_id, fingerprint, status);

CREATE TABLE IF NOT EXISTS upload_chunks (
  upload_id   TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  size        INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (upload_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id         TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  actor     TEXT NOT NULL,
  action    TEXT NOT NULL,
  subject   TEXT,
  detail    TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS events_by_time ON events(at DESC);
`;

export function openDb(dataDir: string): Db {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, "relay.sqlite"));
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA);
  return db;
}

export function getSetting(db: Db, key: string): string | null {
  const row = db.prepare<[string], { value: string }>("SELECT value FROM settings WHERE key = ?").get(key);
  return row?.value ?? null;
}

export function setSetting(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}

export function logEvent(
  db: Db,
  entry: { actor: string; action: string; subject?: string | null; detail?: string },
): void {
  db.prepare("INSERT INTO events (at, actor, action, subject, detail) VALUES (?, ?, ?, ?, ?)").run(
    Date.now(),
    entry.actor,
    entry.action,
    entry.subject ?? null,
    entry.detail ?? "",
  );
}
