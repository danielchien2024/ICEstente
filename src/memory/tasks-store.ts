import type { StatementSync } from 'node:sqlite';
import type { StoredTask } from '../domain/tasks.ts';
import { transaction, type Db } from './database.ts';

type Row = Record<string, unknown>;

function toTask(r: Row): StoredTask {
  return {
    owner: String(r['owner']),
    id: Number(r['id']),
    chatId: String(r['chat_id']),
    text: String(r['text']),
    createdAt: Number(r['created_at']),
  };
}

/** SQLite repository for open Admin and ICE DM tasks (completed rows are deleted). */
export class TaskStore {
  private readonly db: Db;
  private readonly insertStmt: StatementSync;
  private readonly listStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private readonly renumberStmt: StatementSync;

  constructor(db: Db) {
    this.db = db;
    this.insertStmt = db.prepare(
      `INSERT INTO tasks (owner, id, chat_id, text, created_at)
       SELECT ?, COALESCE(MAX(id), 0) + 1, ?, ?, ?
       FROM tasks WHERE owner = ?
       RETURNING owner, id, chat_id, text, created_at`,
    );
    this.listStmt = db.prepare(
      'SELECT owner, id, chat_id, text, created_at FROM tasks WHERE owner = ? ORDER BY id ASC',
    );
    this.deleteStmt = db.prepare(
      'DELETE FROM tasks WHERE owner = ? AND id IN (SELECT value FROM json_each(?)) RETURNING id',
    );
    this.renumberStmt = db.prepare('UPDATE tasks SET id = ? WHERE owner = ? AND id = ?');
  }

  /** Atomically creates an open task numbered `MAX(open id) + 1` (restarting at `#1` when empty). */
  createTask(owner: string, chatId: string, text: string, now: number): StoredTask {
    return toTask(this.insertStmt.get(owner, chatId, text, now, owner) as Row);
  }

  /** Lists all open tasks for `owner` ordered by `#ID` ascending. */
  listOpenTasks(owner: string): StoredTask[] {
    return (this.listStmt.all(owner) as Row[]).map(toTask);
  }

  /** Deletes all matching open tasks for `owner`, returning closed and missing IDs in input order. */
  deleteTasks(owner: string, ids: readonly number[]): { closed: number[]; missing: number[] } {
    const deleted = new Set(
      (this.deleteStmt.all(owner, JSON.stringify(ids)) as Row[]).map((r) => Number(r['id'])),
    );
    const closed: number[] = [];
    const missing: number[] = [];
    for (const id of ids) (deleted.has(id) ? closed : missing).push(id);
    return { closed, missing };
  }

  /** Compacts open task IDs for `owner` to `#1..#N` in ascending order without altering other fields. */
  compactTasks(owner: string): StoredTask[] {
    const open = this.listOpenTasks(owner);
    if (open.every((t, i) => t.id === i + 1)) return open;
    return transaction(this.db, () =>
      open.map((t, i) => {
        const nextId = i + 1;
        if (t.id !== nextId) this.renumberStmt.run(nextId, owner, t.id);
        return { ...t, id: nextId };
      }),
    );
  }
}
