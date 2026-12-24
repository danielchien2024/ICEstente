import { detectLang } from './text.ts';
import type { Lang } from './types.ts';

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

export interface LocalTimeParts {
  date: string;
  weekday: string;
  hour: number;
}

/** Deterministic, case-insensitive parser for `/t`, `/t <text>`, and `/ok <id...>` commands (0 AI calls). */
export function parseTaskCommand(raw: string | null | undefined): TaskCommand | null {
  const text = raw?.trim();
  if (!text) return null;
  if (/^\/t$/i.test(text)) return { kind: 'list' };

  const addMatch = /^\/t\s+([\s\S]+)$/i.exec(text);
  if (addMatch) return { kind: 'add', text: addMatch[1]!.replace(/\s+/g, ' ').trim() };

  const okMatch = /^\/ok(?:\s+([\s\S]*))?$/i.exec(text);
  if (!okMatch) return null;

  const arg = (okMatch[1] ?? '').trim();
  const tokens = arg ? arg.split(/[\s,]+/).filter(Boolean) : [];
  const ids: number[] = [];
  for (const token of tokens) {
    const m = /^#?([1-9]\d*)$/.exec(token);
    const id = m ? Number(m[1]) : NaN;
    if (!Number.isSafeInteger(id)) return { kind: 'done', ids: [] };
    if (!ids.includes(id)) ids.push(id);
  }
  return { kind: 'done', ids };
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
  defaultLang: Lang;
}): Lang {
  const direct = detectLang(opts.text);
  if (direct === 'pt' || direct === 'zh') return direct;
  if (opts.profile && opts.profile.pt !== opts.profile.zh) return opts.profile.zh > opts.profile.pt ? 'zh' : 'pt';
  const fallback = detectLang(opts.fallbackText);
  if (fallback === 'pt' || fallback === 'zh') return fallback;
  return opts.defaultLang;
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
  const joinIds = (ids: readonly number[]) => ids.map((id) => `#${id}`).join(lang === 'zh' ? '、' : ', ');
  if (lang === 'zh') {
    if (closed.length === 0) return `未找到待办 ${joinIds(missing)}。`;
    const base = `待办 ${joinIds(closed)} 已完成。`;
    return missing.length > 0 ? `${base} 未找到：${joinIds(missing)}。` : base;
  }
  if (closed.length === 0) {
    return missing.length === 1
      ? `Tarefa ${joinIds(missing)} não encontrada.`
      : `Tarefas ${joinIds(missing)} não encontradas.`;
  }
  const base =
    closed.length === 1
      ? `Tarefa ${joinIds(closed)} concluída.`
      : `Tarefas ${joinIds(closed)} concluídas.`;
  if (missing.length === 0) return base;
  const missLabel = missing.length === 1 ? 'Não encontrada' : 'Não encontradas';
  return `${base} ${missLabel}: ${joinIds(missing)}.`;
}

export function formatTaskReminder(tasks: readonly StoredTask[], lang: Lang): string {
  return [lang === 'zh' ? '每日提醒 — 待办事项：' : 'Lembrete diário — tarefas abertas:', ...formatTasksForPrompt(tasks)].join('\n');
}
