import type { LogLevel } from '../config.ts';
import { systemClock, type Clock, type Logger } from '../app/ports.ts';

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const CONTENT_KEYS = new Set([
  'transcript', 'reply', 'extract', 'fileName', 'caption', 'taskText', 'scheduleText',
]);

interface LoggerOptions {
  level: LogLevel;
  logMessageContent: boolean;
  clock?: Clock;
  write?: (line: string) => void;
}

/** Extracts an HTTP status code from Error/Baileys Boom-style error objects. */
export function readStatusCode(err: unknown, depth = 0): number | null {
  if (!err || typeof err !== 'object' || depth > 2) return null;
  const obj = err as Record<string, unknown>;
  const output = obj['output'] && typeof obj['output'] === 'object' ? (obj['output'] as Record<string, unknown>) : null;
  const payload = output?.['payload'] && typeof output['payload'] === 'object' ? (output['payload'] as Record<string, unknown>) : null;
  for (const raw of [obj['status'], obj['statusCode'], output?.['statusCode'], payload?.['statusCode']]) {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{3}$/.test(raw) ? Number(raw) : NaN;
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  }
  return obj['cause'] ? readStatusCode(obj['cause'], depth + 1) : null;
}

/** Sanitizes technical errors for structured logs (strips URLs, keys, JIDs, phone numbers, paths, and file names). */
function sanitizeError(err: unknown, redactToken?: string | null): { httpStatus?: number; error: string } {
  const statusFromObj = readStatusCode(err);
  let raw =
    typeof err === 'string'
      ? err
      : err instanceof Error
        ? err.message
        : err && typeof err === 'object' && 'message' in err
          ? String((err as { message: unknown }).message)
          : String(err ?? 'unknown_error');
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
      ? (err as { code: string }).code
      : null;
  if (code && !raw.includes(code)) raw = `${code}: ${raw}`;
  const statusFromText = /(?:\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:\s*code)?)\s*[:=]?\s*|\()(4\d\d|5\d\d)\b/i.exec(raw);
  const httpStatus = statusFromObj ?? (statusFromText ? Number(statusFromText[1]) : null);

  let clean = raw.replace(/[\r\n\t]+/g, ' ');
  if (redactToken?.trim()) clean = clean.replaceAll(redactToken.trim(), '<file>');
  clean = clean
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '<key>')
    .replace(/\b(key|token|apikey|api_key|secret|signature|auth)\s*=\s*[^\s&"',;)]+/gi, '$1=<redacted>')
    .replace(/\b\d{5,20}@(?:s\.whatsapp\.net|g\.us|lid)\b/gi, '<jid>')
    .replace(/\b\d{10,15}\b/g, '<num>')
    .replace(/(^|[\s"'(=:])[A-Za-z]:\\[^\s"',;:)]+/g, '$1<path>')
    .replace(/(^|[\s"'(=:])\/(?:(?:[\w.-]+\/)+[\w.-]*|(?:tmp|var|etc|opt|home|usr|root|proc|dev|mnt|srv|Users)\b[^\s"',;:)]*)/g, '$1<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return { ...(httpStatus !== null ? { httpStatus } : {}), error: clean || 'unknown_error' };
}

/** Structured JSON logger that strips message content by default (privacy / LGPD). */
export function createLogger(opts: LoggerOptions): Logger {
  const minRank = LEVEL_RANK[opts.level];
  const clock = opts.clock ?? systemClock;
  const write = opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));

  const emit = (level: LogLevel, event: string, data?: Record<string, unknown>): void => {
    if (LEVEL_RANK[level] < minRank) return;
    const payload: Record<string, unknown> = { ts: new Date(clock.now()).toISOString(), level, event };
    if (data) {
      const redactToken = typeof data['fileName'] === 'string' ? data['fileName'] : null;
      for (const [k, v] of Object.entries(data)) {
        if (!opts.logMessageContent && CONTENT_KEYS.has(k)) continue;
        if (k === 'error') {
          if (opts.logMessageContent) {
            payload['error'] = v instanceof Error ? v.message : typeof v === 'string' ? v : String(v ?? 'unknown_error');
          } else {
            const sanitized = sanitizeError(v, redactToken);
            if (sanitized.httpStatus !== undefined && payload['httpStatus'] === undefined && data['httpStatus'] === undefined) {
              payload['httpStatus'] = sanitized.httpStatus;
            }
            payload['error'] = sanitized.error;
          }
          continue;
        }
        payload[k] = v;
      }
    }
    write(JSON.stringify(payload));
  };

  return {
    debug: (e, d) => emit('debug', e, d),
    info: (e, d) => emit('info', e, d),
    warn: (e, d) => emit('warn', e, d),
    error: (e, d) => emit('error', e, d),
  };
}
