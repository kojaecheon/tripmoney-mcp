import { createHash } from 'node:crypto';
/** Hourly challenge request quotas shared by the Postgres and in-memory auth stores. */
export const EMAIL_CLIENT_HOURLY_LIMIT = 5;
export const EMAIL_HOURLY_LIMIT = 15;
export const CLIENT_HOURLY_LIMIT = 20;
/** rate_buckets subject for scope 'email_client'; both inputs are 64-hex hashes. */
export function emailClientSubject(emailKey: string, clientHash: string): string {
  return createHash('sha256').update(`${emailKey}:${clientHash}`).digest('hex');
}
