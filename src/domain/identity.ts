import type { PersonRef } from './types.ts';

/**
 * Pure WhatsApp identifier normalization and presence-based group access rules.
 * - Phone JID: `5511999999999@s.whatsapp.net` (or `@c.us`), optional device suffix `:12`.
 * - LID: `123456789012345@lid` (privacy identifier; may hide the phone number).
 * - Group: `<id>@g.us`.
 */

export function normalizeJid(jid: string): string {
  const trimmed = jid.trim().toLowerCase();
  const at = trimmed.indexOf('@');
  if (at < 0) return trimmed;
  let user = trimmed.slice(0, at);
  let server = trimmed.slice(at + 1);
  const colon = user.indexOf(':');
  if (colon >= 0) user = user.slice(0, colon);
  if (server === 'c.us') server = 's.whatsapp.net';
  return `${user}@${server}`;
}

export function isGroupJid(jid: string): boolean {
  return jid.endsWith('@g.us');
}

export function isLidJid(jid: string): boolean {
  return normalizeJid(jid).endsWith('@lid');
}

/** Digits only; returns null if not a plausible E.164 number (8–15 digits). */
export function normalizePhone(value: string): string | null {
  const digits = value.replace(/[\s+\-().]/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

export function phoneFromJid(jid: string): string | null {
  const n = normalizeJid(jid);
  if (!n.endsWith('@s.whatsapp.net')) return null;
  return normalizePhone(n.slice(0, n.indexOf('@')));
}

export function phoneJid(phone: string): string {
  return `${phone}@s.whatsapp.net`;
}

export function jidUser(jid: string): string {
  const n = normalizeJid(jid);
  const at = n.indexOf('@');
  return at < 0 ? n : n.slice(0, at);
}

/** Extracts every identifier a PersonRef carries, normalized. */
export function refIds(ref: PersonRef): { phone: string | null; lid: string | null; jid: string } {
  const jid = normalizeJid(ref.jid);
  const phone = (ref.phone ? normalizePhone(ref.phone) : null) ?? phoneFromJid(jid);
  const lid = ref.lid ? normalizeJid(ref.lid) : isLidJid(jid) ? jid : null;
  return { phone, lid, jid };
}

export interface ResolvedPerson {
  /** Normalized JID as seen in the group (phone JID or LID). */
  jid: string;
  /** Phone digits, or null when the identity could not be resolved. */
  phone: string | null;
}

type GroupAccess =
  | { status: 'authorized'; authorizers: string[] }
  | { status: 'unauthorized' }
  | { status: 'uncertain'; reason: 'metadata_unavailable' | 'no_participants' | 'unresolved_identities' };

/** `authorizers` holds exact phone digits (as recognized by WhatsApp) and/or LID JIDs. */
export function isAuthorizer(person: ResolvedPerson, authorizers: ReadonlySet<string>): boolean {
  return (person.phone !== null && authorizers.has(person.phone)) || authorizers.has(person.jid);
}

/**
 * Presence-based group access (fail-closed):
 * - Authorized iff at least one confirmed authorizer is present.
 * - Uncertainty (missing metadata or unresolved identities without a confirmed authorizer) suspends without leaving.
 */
export function evaluateGroupAccess(
  participants: readonly ResolvedPerson[] | null,
  authorizers: ReadonlySet<string>,
): GroupAccess {
  if (participants === null) return { status: 'uncertain', reason: 'metadata_unavailable' };
  if (participants.length === 0) return { status: 'uncertain', reason: 'no_participants' };
  const found = participants.filter((p) => isAuthorizer(p, authorizers)).map((p) => p.phone ?? p.jid);
  if (found.length > 0) return { status: 'authorized', authorizers: found };
  if (participants.some((p) => p.phone === null && !authorizers.has(p.jid))) {
    return { status: 'uncertain', reason: 'unresolved_identities' };
  }
  return { status: 'unauthorized' };
}
