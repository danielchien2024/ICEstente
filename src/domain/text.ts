import type { DetectedLang, Lang } from './types.ts';

/** Han ideographs (CJK Unified + Ext. A + Compatibility). */
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const HAN_G = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu;
const LATIN_WORD_G = /\p{Script=Latin}+/gu;
const ZH_PARTICLES_G = /[的了吗呢吧啊么什这那]/gu;

export function hasHan(text: string): boolean {
  return HAN.test(text);
}

function countHan(text: string): number {
  return text.match(HAN_G)?.length ?? 0;
}

/**
 * Local, zero-token language detection for pt/zh.
 * Handles code-switching: short quoted Han terms in Portuguese ("o que é 发票?")
 * resolve to pt, while proper nouns/acronyms in Chinese ("这是 WhatsApp 吗") resolve to zh.
 */
export function detectLang(text: string | null | undefined): DetectedLang {
  if (!text) return 'und';
  const han = countHan(text);
  const words = text.match(LATIN_WORD_G) ?? [];
  const latinLetters = words.reduce((sum, w) => sum + w.length, 0);
  if (han === 0 && latinLetters < 2) return 'und';
  if (han === 0) return 'pt';
  if (latinLetters === 0) return 'zh';

  // Weight proper nouns/acronyms (ALL-CAPS or non-initial TitleCase/camelCase) lighter
  // so embedded names like "ICE", "WhatsApp", "PDF", "São Paulo" don't outweigh Chinese prose.
  const firstWord = words[0];
  let ptScore = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? '';
    const isAllCaps = w.length >= 2 && w === w.toUpperCase() && w !== w.toLowerCase();
    const hasInnerUpper = /[a-z][A-Z]/.test(w);
    const isNonInitialTitle = i > 0 && /^\p{Lu}\p{Ll}+$/u.test(w);
    if (isAllCaps || hasInnerUpper || isNonInitialTitle) {
      ptScore += Math.min(w.length, 3);
    } else if (i === 0 && firstWord && /^\p{Lu}\p{Ll}+$/u.test(w) && words.length === 1 && han >= 4) {
      ptScore += Math.min(w.length, 4);
    } else {
      ptScore += Math.max(2, Math.min(w.length, 7));
    }
  }
  const particles = text.match(ZH_PARTICLES_G)?.length ?? 0;
  return han * 2 + particles >= ptScore ? 'zh' : 'pt';
}

export function otherLang(lang: Lang): Lang {
  return lang === 'pt' ? 'zh' : 'pt';
}

/** Conservative token estimate: 1 token per Han char, ~4 chars per token otherwise. */
export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  const han = countHan(text);
  return han + Math.ceil((text.length - han) / 4);
}

/** Lowercase and strip diacritics (for keyword matching, not storage). */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Slices UTF-16 code units safely without leaving a trailing lone high surrogate. */
export function sliceUtf16Safe(text: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0 || text.length === 0) return '';
  let cut = text.length <= maxCodeUnits ? text : text.slice(0, maxCodeUnits);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

export function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${sliceUtf16Safe(text, Math.max(0, maxChars - 1))}…`;
}

/** Parses a space/comma-separated list of positive `#ID` integers (deduplicated; empty if any token is invalid). */
export function parseHashIdList(raw: string): number[] {
  const trimmed = raw.trim();
  const tokens = trimmed ? trimmed.split(/[\s,]+/).filter(Boolean) : [];
  const ids: number[] = [];
  for (const token of tokens) {
    const m = /^#?([1-9]\d*)$/.exec(token);
    const id = m ? Number(m[1]) : NaN;
    if (!Number.isSafeInteger(id)) return [];
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Resolves reply language for personal DM commands/notices: explicit text -> profile -> fallback text -> defaultLang. */
export function resolvePersonalLang(opts: {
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
