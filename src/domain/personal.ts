import { isWeekday, nextBusinessOpening, type LocalClock, type LocalTimeParts } from './local-clock.ts';
import { parseHashIdList } from './text.ts';
import type { ChatType, Lang } from './types.ts';

/** Pure domain rules, parsers, and formatters for Admin and ICE personal tasks & scheduled messages (0 I/O). */

export type TaskCommand =
  | { kind: 'list' }
  | { kind: 'add'; text: string }
  | { kind: 'done'; ids: number[] };

export interface StoredTask {
  owner: string;
  id: number;
  chatId: string;
  text: string;
  createdAt: number;
}

export type ScheduleCommand =
  | { kind: 'list' }
  | { kind: 'cancel'; ids: number[] };

export interface ScheduleTarget {
  chatId: string;
  type: ChatType;
  name: string;
}

export interface ScheduleSpec {
  targetChatId: string;
  text: string;
  /** Explicit local `"YYYY-MM-DD HH:mm"` in configured TIMEZONE, or `null` for next business opening. */
  sendAt: string | null;
}

export interface StoredSchedule {
  owner: string;
  id: number;
  targetChatId: string;
  text: string;
  sendAt: number;
  createdAt: number;
}

export type PersonalCommand =
  | { domain: 'task'; cmd: TaskCommand }
  | { domain: 'schedule'; cmd: ScheduleCommand };

/** Deterministic, case-insensitive parser for `/t`, `/t <text>`, `/ok <id...>`, `/s`, and `/sx <id...>` (0 AI calls). */
export function parsePersonalCommand(raw: string | null | undefined): PersonalCommand | null {
  const task = parseTaskCommand(raw);
  if (task) return { domain: 'task', cmd: task };
  const schedule = parseScheduleCommand(raw);
  return schedule ? { domain: 'schedule', cmd: schedule } : null;
}

export function parseTaskCommand(raw: string | null | undefined): TaskCommand | null {
  const text = raw?.trim();
  if (!text) return null;
  if (/^\/t$/i.test(text)) return { kind: 'list' };

  const addMatch = /^\/t\s+([\s\S]+)$/i.exec(text);
  if (addMatch) return { kind: 'add', text: addMatch[1]!.replace(/\s+/g, ' ').trim() };

  const okMatch = /^\/ok(?:\s+([\s\S]*))?$/i.exec(text);
  return okMatch ? { kind: 'done', ids: parseHashIdList(okMatch[1] ?? '') } : null;
}

export function parseScheduleCommand(raw: string | null | undefined): ScheduleCommand | null {
  const text = raw?.trim();
  if (!text) return null;
  if (/^\/s$/i.test(text)) return { kind: 'list' };

  const cancelMatch = /^\/sx(?:\s+([\s\S]*))?$/i.exec(text);
  return cancelMatch ? { kind: 'cancel', ids: parseHashIdList(cancelMatch[1] ?? '') } : null;
}

/** Parses the optional `schedule` object returned by Gemini's structured respond JSON. */
export function parseScheduleSpec(raw: unknown): ScheduleSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const targetChatId = typeof obj['targetChatId'] === 'string' ? obj['targetChatId'].trim() : '';
  const text = typeof obj['text'] === 'string' ? obj['text'].trim() : '';
  const rawSendAt = obj['sendAt'];
  const sendAt = typeof rawSendAt === 'string' && rawSendAt.trim() ? rawSendAt.trim() : null;
  if (!targetChatId || !text) return null;
  return { targetChatId, text, sendAt };
}

export function isCreatedBeforeLocalNine(created: LocalTimeParts, todayDate: string): boolean {
  return created.date < todayDate || (created.date === todayDate && created.hour < 9);
}

export function pickMostRecentTaskChatId(tasks: readonly StoredTask[]): string | null {
  let latest: StoredTask | null = null;
  for (const t of tasks) {
    if (!latest || t.createdAt > latest.createdAt || (t.createdAt === latest.createdAt && t.id > latest.id)) {
      latest = t;
    }
  }
  return latest?.chatId ?? null;
}

/**
 * Resolves a schedule timestamp in the configured local time zone:
 * - Explicit `"YYYY-MM-DD HH:mm"` (or ISO `T`): uses exact local time if strictly in the future.
 * - Explicit `"YYYY-MM-DD"` (date only): defaults to `09:00` (advancing weekend dates to Monday `09:00`) if strictly future.
 * - `null`: schedules for `09:00` of the next Mon–Fri business opening.
 * - Invalid or past values return `null`.
 */
export function resolveScheduleSendAt(rawSendAt: string | null, nowMs: number, clock: LocalClock): number | null {
  if (rawSendAt === null) return nextBusinessOpening(nowMs, clock);

  const dtMatch = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?$/.exec(rawSendAt);
  if (dtMatch) {
    const utc = clock.toUtcMs(
      Number(dtMatch[1]),
      Number(dtMatch[2]),
      Number(dtMatch[3]),
      Number(dtMatch[4]),
      Number(dtMatch[5]),
    );
    return utc !== null && utc > nowMs ? utc : null;
  }

  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawSendAt);
  if (dateMatch) {
    const utc = clock.toUtcMs(Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3]), 9, 0);
    if (utc === null) return null;
    const resolved = isWeekday(clock.parts(utc).weekday) ? utc : nextBusinessOpening(utc, clock);
    return resolved > nowMs ? resolved : null;
  }

  return null;
}

function formatIdMutation(
  done: readonly number[],
  missing: readonly number[],
  lang: Lang,
  labels: {
    zhMissing: (ids: string) => string;
    zhDone: (ids: string) => string;
    ptNoun: [singular: string, plural: string];
    ptVerb: [singular: string, plural: string];
    ptMissing: [singular: string, plural: string];
  },
): string {
  const joinIds = (ids: readonly number[]) => ids.map((id) => `#${id}`).join(lang === 'zh' ? '、' : ', ');
  if (lang === 'zh') {
    if (done.length === 0) return labels.zhMissing(joinIds(missing));
    const base = labels.zhDone(joinIds(done));
    return missing.length > 0 ? `${base} 未找到：${joinIds(missing)}。` : base;
  }
  const pick = (pair: [string, string], n: number) => (n === 1 ? pair[0] : pair[1]);
  if (done.length === 0) {
    return `${pick(labels.ptNoun, missing.length)} ${joinIds(missing)} ${pick(labels.ptMissing, missing.length)}.`;
  }
  const base = `${pick(labels.ptNoun, done.length)} ${joinIds(done)} ${pick(labels.ptVerb, done.length)}.`;
  if (missing.length === 0) return base;
  const miss = pick(labels.ptMissing, missing.length);
  return `${base} ${miss[0]!.toUpperCase()}${miss.slice(1)}: ${joinIds(missing)}.`;
}

export function formatTasksForPrompt(tasks: readonly StoredTask[]): string[] {
  return tasks.map((t) => `#${t.id} ${t.text}`);
}

export function formatTaskList(tasks: readonly StoredTask[], lang: Lang): string {
  if (tasks.length === 0) return lang === 'zh' ? '目前没有待办事项。' : 'Nenhuma tarefa aberta.';
  return [lang === 'zh' ? '待办事项：' : 'Tarefas abertas:', ...formatTasksForPrompt(tasks)].join('\n');
}

export function formatTaskCreated(task: StoredTask, lang: Lang): string {
  return lang === 'zh' ? `已创建待办 #${task.id}：${task.text}` : `Tarefa #${task.id} criada: ${task.text}`;
}

export function formatTaskInvalidId(lang: Lang): string {
  return lang === 'zh'
    ? '请提供有效的编号，例如：/ok 1 或 /ok 1 3'
    : 'Informe um ou mais IDs válidos. Ex.: /ok 1 ou /ok 1 3';
}

export function formatTasksDone(closed: readonly number[], missing: readonly number[], lang: Lang): string {
  return formatIdMutation(closed, missing, lang, {
    zhMissing: (ids) => `未找到待办 ${ids}。`,
    zhDone: (ids) => `待办 ${ids} 已完成。`,
    ptNoun: ['Tarefa', 'Tarefas'],
    ptVerb: ['concluída', 'concluídas'],
    ptMissing: ['não encontrada', 'não encontradas'],
  });
}

export function formatTaskReminder(tasks: readonly StoredTask[], lang: Lang): string {
  return [lang === 'zh' ? '每日提醒 — 待办事项：' : 'Lembrete diário — tarefas abertas:', ...formatTasksForPrompt(tasks)].join('\n');
}

export function formatScheduleTarget(chatId: string, type: ChatType, name: string | null, lang: Lang): string {
  if (type === 'direct') return lang === 'zh' ? '私聊' : 'Seu privado';
  return name?.trim() || chatId;
}

export function formatScheduleList(
  items: ReadonlyArray<{ id: number; when: string; target: string; text: string }>,
  lang: Lang,
): string {
  if (items.length === 0) {
    return lang === 'zh' ? '目前没有待发送的定时消息。' : 'Nenhum agendamento pendente.';
  }
  const header = lang === 'zh' ? '待发送的定时消息：' : 'Agendamentos pendentes:';
  return [header, ...items.map((i) => `#${i.id} · ${i.when} · ${i.target} — ${i.text}`)].join('\n');
}

export function formatScheduleInvalidId(lang: Lang): string {
  return lang === 'zh'
    ? '请提供有效的编号，例如：/sx 1 或 /sx 1 2'
    : 'Informe um ou mais IDs válidos. Ex.: /sx 1 ou /sx 1 2';
}

export function formatSchedulesCancelled(deleted: readonly number[], missing: readonly number[], lang: Lang): string {
  return formatIdMutation(deleted, missing, lang, {
    zhMissing: (ids) => `未找到定时消息 ${ids}。`,
    zhDone: (ids) => `已取消定时消息 ${ids}。`,
    ptNoun: ['Agendamento', 'Agendamentos'],
    ptVerb: ['cancelado', 'cancelados'],
    ptMissing: ['não encontrado', 'não encontrados'],
  });
}

export function formatScheduleConfirmation(
  schedule: StoredSchedule,
  targetLabel: string,
  formattedWhen: string,
  lang: Lang,
): string {
  return lang === 'zh'
    ? `已定时 #${schedule.id}（${formattedWhen} · ${targetLabel} · 取消：/sx ${schedule.id}）：\n“${schedule.text}”`
    : `Agendado #${schedule.id} para ${formattedWhen} em ${targetLabel} (cancelar: /sx ${schedule.id}):\n"${schedule.text}"`;
}
