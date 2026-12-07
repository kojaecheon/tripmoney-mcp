import type { IncomingMessage } from 'node:http';
import { IdentityError } from '../../core/contracts.js';
import { isInviteTokenShape } from '../../core/token.js';
import { readJsonBody } from './json-body.js';
const invalid = (field?: string) => new IdentityError('validation', '입력 형식을 확인해 주세요.', field);
export async function readBody(req: IncomingMessage, field?: 'email' | 'code', allowInvite = false): Promise<Record<string, string>> {
  const value = await readJsonBody(req);
  const keys = Object.keys(value);
  const includesInvite = field === 'email' && allowInvite && Object.hasOwn(value, 'inviteToken');
  if (keys.length !== (field ? 1 : 0) + Number(includesInvite) || (field && !Object.hasOwn(value, field))) throw invalid();
  if (!field) return {};
  const raw = (value as Record<string, unknown>)[field];
  if (typeof raw !== 'string') throw invalid(field);
  if (field === 'code' && !/^[0-9]{6}$/.test(raw)) throw invalid(field);
  if (field === 'email') {
    const email = raw.trim().toLowerCase();
    if (!email || email.length > 254 || /[\s\p{Cc}]/u.test(email) || !/^[^ @]+@[^ @]+[.][^ @]+$/.test(email)) throw invalid(field);
  }
  if (!includesInvite) return { [field]: raw };
  if (!isInviteTokenShape(value.inviteToken)) throw invalid('inviteToken');
  return { [field]: raw, inviteToken: value.inviteToken };
}
