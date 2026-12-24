import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type { StoredTask } from '../domain/tasks.ts';
import type { Db } from './database.ts';

type Row = Record<string, unknown>;

function toTask(r: Row): StoredTask {
  return {
    owner: String(r['owner']),
    id: Number(r['id']),
    chatId: String(r['chat_id']),
    text: String(r['text']),
    status: String(r['status']) as 'open' | 'done',
    createdAt: Number(r['created_at']),
    doneAt: r['done_at'] === null || r['done_at'] === undefined ? null : Number(r['done_at']),
  };
}

/** SQLite repository for per-principal Admin and ICE DM tasks. */
export class TaskStore {
  private readonly db: Db;
  private readonly cache = new Map<string, StatementSync>();

  constructor(db: Db) {
    this.db = db;
  }

  private q(sql: string): StatementSync {
    let st = this.cache.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.cache.set(sql, st);
    }
    return st;
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.q(sql).get(...params) as Row | undefined;
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.q(sql).all(...params) as Row[];
  }

  /** Atomically creates an open task with the next sequential #ID for `owner`. */
  createTask(owner: string, chatId: string, text: string, now: number): StoredTask {
    const row = this.get(
      `INSERT INTO tasks (owner, id, chat_id, text, status, created_at)
       SELECT ?, COALESCE(MAX(id), 0) + 1, ?, ?, 'open', ?
       FROM tasks WHERE owner = ?
       RETURNING *`,
      owner, chatId, text, now, owner,
    );
    return toTask(row!);
  }

  /** Lists all open tasks for `owner` ordered by `#ID` ascending. */
  listOpenTasks(owner: string): StoredTask[] {
    return this.all(
      "SELECT * FROM tasks WHERE owner = ? AND status = 'open' ORDER BY id ASC",
      owner,
    ).map(toTask);
  }

  /** Closes an open task for `owner`; returns the updated task or null if missing/already closed. */
  closeTask(owner: string, id: number, now: number): StoredTask | null {
    const row = this.get(
      "UPDATE tasks SET status = 'done', done_at = ? WHERE owner = ? AND id = ? AND status = 'open' RETURNING *",
      now, owner, id,
    );
    return row ? toTask(row) : null;
  }
}
