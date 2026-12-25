import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('group', 'direct')),
  name TEXT,
  status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('unknown', 'active', 'suspended', 'pending_leave', 'unauthorized', 'left')),
  leave_after INTEGER,
  ice_member TEXT,
  ice_since INTEGER,
  admin_present INTEGER NOT NULL DEFAULT 0,
  memory_scope TEXT,
  memory_through INTEGER NOT NULL DEFAULT 0,
  evaluated_at INTEGER,
  updated_at INTEGER NOT NULL
);

-- LID <-> phone links learned from the transport (persisted across restarts).
CREATE TABLE identity_links (
  lid TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Per-person language habit, used to pick the reply language.
CREATE TABLE participant_profiles (
  person_id TEXT PRIMARY KEY,
  display_name TEXT,
  pt_count INTEGER NOT NULL DEFAULT 0,
  zh_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Primary memory: original messages, audio transcripts, and extracted media text.
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id),
  wa_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  lang TEXT NOT NULL DEFAULT 'und',
  is_bot INTEGER NOT NULL DEFAULT 0,
  is_forwarded INTEGER NOT NULL DEFAULT 0,
  ice_audience TEXT,
  audio_seconds INTEGER,
  media_ref TEXT,
  media_mime TEXT,
  media_name TEXT,
  media_bytes INTEGER,
  media_status TEXT NOT NULL DEFAULT 'none'
    CHECK (media_status IN ('none', 'pending', 'processing', 'done', 'failed', 'skipped')),
  media_text TEXT,
  media_sha256 TEXT,
  media_attempts INTEGER NOT NULL DEFAULT 0,
  media_next_retry_at INTEGER,
  UNIQUE (chat_id, wa_id)
);
CREATE INDEX idx_messages_chat_ts ON messages (chat_id, ts, id);
CREATE INDEX idx_messages_audio_queue ON messages (media_status, id)
  WHERE kind = 'audio' AND media_status IN ('pending', 'processing');
CREATE INDEX idx_messages_media_sha256 ON messages (kind, media_sha256)
  WHERE media_sha256 IS NOT NULL AND media_status = 'done';

-- Full-text index over human messages (sender, file name, original text, transcript, and extract).
-- Han characters are space-separated before indexing, so any 1+ char Chinese term matches.
CREATE VIRTUAL TABLE message_fts USING fts5 (body, tokenize = 'unicode61 remove_diacritics 2');

-- Requests addressed to the bot, with traceability of the sources used.
CREATE TABLE requests (
  id INTEGER PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id),
  trigger_message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id),
  requester_id TEXT NOT NULL,
  intent TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_message_id INTEGER REFERENCES messages(id),
  response_lang TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'denied', 'failed', 'expired')),
  status_reason TEXT,
  response_message_id INTEGER REFERENCES messages(id),
  sources TEXT,
  model TEXT,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_requests_response ON requests (response_message_id);

-- Active passive feedback reactions on persisted bot messages (at most 1 per bot message + participant).
CREATE TABLE reactions (
  chat_id TEXT NOT NULL REFERENCES chats(id),
  message_id INTEGER NOT NULL REFERENCES messages(id),
  request_id INTEGER REFERENCES requests(id),
  participant_id TEXT NOT NULL,
  participant_role TEXT NOT NULL CHECK (participant_role IN ('admin', 'ice', 'member')),
  emoji TEXT NOT NULL CHECK (emoji IN ('👍', '👎')),
  ts INTEGER NOT NULL,
  PRIMARY KEY (message_id, participant_id)
);
CREATE INDEX idx_reactions_chat_ts ON reactions (chat_id, ts);
CREATE INDEX idx_reactions_request ON reactions (request_id) WHERE request_id IS NOT NULL;

-- Open per-principal tasks for Admin (unified) and ICE DMs (deleted on completion).
CREATE TABLE tasks (
  owner TEXT NOT NULL,
  id INTEGER NOT NULL,
  chat_id TEXT NOT NULL REFERENCES chats(id),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);

-- Pending per-principal scheduled messages (deleted on send, cancel, or confirmed access loss).
CREATE TABLE scheduled_messages (
  owner TEXT NOT NULL,
  id INTEGER NOT NULL,
  target_chat_id TEXT NOT NULL REFERENCES chats(id),
  text TEXT NOT NULL,
  send_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);
CREATE INDEX idx_scheduled_messages_send_at ON scheduled_messages (send_at);

CREATE TABLE memory_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  message_id INTEGER UNIQUE NOT NULL REFERENCES messages(id)
);
CREATE INDEX idx_memory_changes_scope ON memory_changes(scope, seq);

CREATE TABLE memories (
  scope TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id),
  cursor INTEGER NOT NULL,
  wanted INTEGER NOT NULL,
  notes TEXT NOT NULL DEFAULT '[]'
);
`;

export type Db = DatabaseSync;

export function openDatabase(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    if (version !== 0 && version !== SCHEMA_VERSION) throw new Error(`Unsupported conversation schema: ${version}`);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    if (version === 0) transaction(db, () => db.exec(`${SCHEMA} PRAGMA user_version=${SCHEMA_VERSION}`));
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Runs `fn` inside BEGIN IMMEDIATE … COMMIT (rollback on error). Not re-entrant. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
