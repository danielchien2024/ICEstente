import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, SCHEMA_VERSION } from './schema.ts';

export type Db = DatabaseSync;

const MEDIA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['media_mime', 'TEXT'],
  ['media_name', 'TEXT'],
  ['media_bytes', 'INTEGER'],
  ['media_status', "TEXT DEFAULT 'none'"],
  ['media_extract', 'TEXT'],
  ['media_sha256', 'TEXT'],
  ['media_model', 'TEXT'],
];

const REACTIONS_DDL = `
CREATE TABLE IF NOT EXISTS reactions (
  chat_id TEXT NOT NULL REFERENCES chats(id),
  message_id INTEGER NOT NULL REFERENCES messages(id),
  request_id INTEGER REFERENCES requests(id),
  participant_id TEXT NOT NULL,
  participant_role TEXT NOT NULL CHECK (participant_role IN ('admin', 'ice', 'member')),
  emoji TEXT NOT NULL CHECK (emoji IN ('👍', '👎')),
  ts INTEGER NOT NULL,
  PRIMARY KEY (message_id, participant_id)
);
CREATE INDEX IF NOT EXISTS idx_reactions_chat_ts ON reactions (chat_id, ts);
CREATE INDEX IF NOT EXISTS idx_reactions_request ON reactions (request_id) WHERE request_id IS NOT NULL;
`;

const TASKS_DDL = `
CREATE TABLE IF NOT EXISTS tasks (
  owner TEXT NOT NULL,
  id INTEGER NOT NULL,
  chat_id TEXT NOT NULL REFERENCES chats(id),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);
`;

const SCHEDULES_DDL = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
  owner TEXT NOT NULL,
  id INTEGER NOT NULL,
  target_chat_id TEXT NOT NULL REFERENCES chats(id),
  text TEXT NOT NULL,
  send_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);
CREATE INDEX IF NOT EXISTS idx_scheduled_messages_send_at ON scheduled_messages (send_at);
`;

function ensureAdditiveSchema(db: Db): void {
  const existingMsgCols = new Set(
    (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  const missingMsgCols = MEDIA_COLUMNS.filter(([name]) => !existingMsgCols.has(name));
  const existingChatCols = new Set(
    (db.prepare('PRAGMA table_info(chats)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  const missingAdminPresent = !existingChatCols.has('admin_present');
  const hasReactions = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'reactions'").get(),
  );
  const hasTasks = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tasks'").get(),
  );
  const hasSchedules = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'scheduled_messages'").get(),
  );

  if (missingMsgCols.length === 0 && !missingAdminPresent && hasReactions && hasTasks && hasSchedules) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_media_sha256 ON messages (media_sha256) WHERE media_sha256 IS NOT NULL AND media_status = 'done'",
    );
    db.exec('CREATE INDEX IF NOT EXISTS idx_reactions_chat_ts ON reactions (chat_id, ts)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_reactions_request ON reactions (request_id) WHERE request_id IS NOT NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_messages_send_at ON scheduled_messages (send_at)');
    return;
  }
  transaction(db, () => {
    for (const [name, type] of missingMsgCols) {
      db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_media_sha256 ON messages (media_sha256) WHERE media_sha256 IS NOT NULL AND media_status = 'done'",
    );
    if (missingAdminPresent) {
      db.exec('ALTER TABLE chats ADD COLUMN admin_present INTEGER');
    }
    db.exec(REACTIONS_DDL);
    db.exec(TASKS_DDL);
    db.exec(SCHEDULES_DDL);
  });
}

export function openDatabase(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    if (version !== 0 && version !== SCHEMA_VERSION) throw new Error(`Unsupported conversation schema: ${version}`);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    if (version === 0) transaction(db, () => db.exec(`${SCHEMA} PRAGMA user_version=${SCHEMA_VERSION}`));
    else ensureAdditiveSchema(db);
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
