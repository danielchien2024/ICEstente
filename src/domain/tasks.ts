import { detectLang } from './text.ts';
import type { Lang } from './types.ts';

export type TaskCommand =
  | { kind: 'list' }
  | { kind: 'add'; text: string }
  | { kind: 'done'; id: number | null };

export interface StoredTask {
  owner: string;
  id: number;
  chatId: string;
  text: string;
  status: 'open' | 'done';
  createdAt: number;
  doneAt: number | null;
}

export interface LocalTimeParts {
  date: string;
  weekday: string;
  hour: number;
}

/** Deterministic, case-insensitive parser for `/t`, `/t <text>`, and `/ok <id>` commands (0 AI calls). */
export function parseTaskCommand(raw: string | null | undefined): TaskCommand | null {
  const text = raw?.trim();
  if (!text) return null;
  if (/^\/t$/i.test(text)) return { kind: 'list' };

  const addMatch = /^\/t\s+([\s\S]+)$/i.exec(text);
  if (addMatch) {
    return { kind: 'add', text: addMatch[1]!.replace(/\s+/g, ' ').trim() };
  }

  const okMatch = /^\/ok(?:\s+([\s\S]*))?$/i.exec(text);
  if (okMatch) {
    const arg = (okMatch[1] ?? '').trim();
    const idMatch = /^#?([1-9]\d*)$/.exec(arg);
    const id = idMatch ? Number(idMatch[1]) : null;
    return { kind: 'done', id: id !== null && Number.isSafeInteger(id) ? id : null };
  }

  return null;
}

export function createLocalClock(timeZone: string): (ms: number) => LocalTimeParts {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  return (ms: number): LocalTimeParts => {
    let year = '';
    let month = '';
    let day = '';
    let weekday = '';
    let hour = 0;
    for (const p of dtf.formatToParts(ms)) {
      if (p.type === 'year') year = p.value;
      else if (p.type === 'month') month = p.value;
      else if (p.type === 'day') day = p.value;
      else if (p.type === 'weekday') weekday = p.value;
      else if (p.type === 'hour') hour = Number(p.value) % 24;
    }
    return { date: `${year}-${month}-${day}`, weekday, hour };
  };
}

export function isWeekday(weekday: string): boolean {
  return weekday !== 'Sat' && weekday !== 'Sun';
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

export function resolveTaskLang(opts: {
  text?: string | null;
  profile: { pt: number; zh: number } | null;
  fallbackText?: string | null;
  dmLang: Lang;
}): Lang {
  const direct = detectLang(opts.text);
  if (direct === 'pt' || direct === 'zh') return direct;
  if (opts.profile && opts.profile.pt !== opts.profile.zh) return opts.profile.zh > opts.profile.pt ? 'zh' : 'pt';
  const fallback = detectLang(opts.fallbackText);
  if (fallback === 'pt' || fallback === 'zh') return fallback;
  return opts.dmLang;
}

export function formatTasksForPrompt(tasks: readonly StoredTask[]): string[] {
  return tasks.map((t) => `#${t.id} ${t.text}`);
}

export function formatTaskList(tasks: readonly StoredTask[], lang: Lang): string {
  if (tasks.length === 0) {
    return lang === 'zh' ? '目前没有待办事项。' : 'Nenhuma tarefa aberta.';
  }
  const header = lang === 'zh' ? '待办事项：' : 'Tarefas abertas:';
  return [header, ...formatTasksForPrompt(tasks)].join('\n');
}

export function formatTaskCreated(task: StoredTask, lang: Lang): string {
  return lang === 'zh'
    ? `已创建待办 #${task.id}：${task.text}`
    : `Tarefa #${task.id} criada: ${task.text}`;
}

export function formatTaskDone(id: number, lang: Lang): string {
  return lang === 'zh' ? `待办 #${id} 已完成。` : `Tarefa #${id} concluída.`;
}

export function formatTaskInvalidId(lang: Lang): string {
  return lang === 'zh'
    ? '请提供有效的编号，例如：/ok 1'
    : 'Informe um ID válido. Exemplo: /ok 1';
}

export function formatTaskNotFound(id: number, lang: Lang): string {
  return lang === 'zh'
    ? `未找到待办 #${id}，或该任务已完成。`
    : `Tarefa #${id} não encontrada ou já concluída.`;
}

export function formatTaskReminder(tasks: readonly StoredTask[], lang: Lang): string {
  const header = lang === 'zh' ? '每日提醒 — 待办事项：' : 'Lembrete diário — tarefas abertas:';
  return [header, ...formatTasksForPrompt(tasks)].join('\n');
}
