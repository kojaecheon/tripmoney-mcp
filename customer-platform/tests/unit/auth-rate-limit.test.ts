import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { IdentityError } from '../../core/contracts.js';
import { createAuthService } from '../../server/auth/service.js';
import { createAuthStore } from '../../server/auth/store.js';
import { emailClientSubject } from '../../server/auth/rate-limit.js';
import { createLocalAuthStore } from '../../server/local/auth-store.js';
import { createAuthTestManifest, recoverAuthTestManifest } from '../../server/db/auth-test-recovery.js';

const victimIp = 'a'.repeat(64), attackerIp = 'b'.repeat(64), VICTIM = 'victim@example.invalid';
const userId = '11111111-1111-4111-8111-111111111111', providerSessionId = '22222222-2222-4222-8222-222222222222';
const codeOf = (work: Promise<unknown>) => work.then(() => 'ok', (error: IdentityError) => error.code);
const client = (n: number) => n.toString(16).padStart(64, '0');

// Memory store behind the real AuthService. The clock starts on a UTC hour boundary.
function memory() {
  let clock = Date.parse('2026-12-21T00:00:00Z');
  const store = createLocalAuthStore({ now: () => clock });
  const provider = {
    async requestCode() {},
    async verifyCode(_email: string, code: string) {
      if (code !== '123456') throw new IdentityError('unauthenticated', 'synthetic');
      return { accessToken: 'a.b.c', refreshToken: 'refresh-xx', expiresAt: Math.floor(clock / 1000) + 3600, userId, providerSessionId };
    },
    async validate() { return { userId, email: VICTIM }; },
    async refresh(value: unknown) { return value; },
    async refreshVerified() { throw new Error('unused'); },
    async revoke() {},
  };
  const auth = createAuthService({ store, provider: provider as never, kid: 'k1', keys: { k1: Buffer.alloc(32, 1) }, rateKey: Buffer.alloc(32, 2) });
  return { auth, store, tick(ms: number) { clock += ms; } };
}

test('attacker requests for the victim email consume neither the victim pair quota nor its 60-second spacing', async () => {
  const m = memory();
  try {
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'ok');
    m.tick(1_000);
    for (let i = 0; i < 5; i++) { assert.equal(await codeOf(m.auth.requestCode(VICTIM, attackerIp)), 'ok'); m.tick(61_000); }
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, attackerIp)), 'rate_limited');
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'ok');
  } finally { m.store.close(); }
});

test('review reproduction: the victim earlier ready challenge still verifies after an attacker request becomes ready', async () => {
  const m = memory();
  try {
    const victim = await m.auth.requestCode(VICTIM, victimIp);
    m.tick(61_000);
    const attacker = await m.auth.requestCode(VICTIM, attackerIp);
    for (let i = 0; i < 3; i++) { m.tick(61_000); await m.auth.requestCode(VICTIM, attackerIp); }
    m.tick(61_000);
    assert.equal(await codeOf(m.auth.verifyCode(victim.challengeToken, '123456')), 'ok');
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'ok');
    assert.equal(await codeOf(m.auth.verifyCode(attacker.challengeToken, '123456')), 'ok');
  } finally { m.store.close(); }
});

test('same email and client: second request within 60 seconds and sixth request in the hour are limited', async () => {
  const m = memory();
  try {
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'ok');
    m.tick(59_999);
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'rate_limited');
    m.tick(1);
    for (let i = 0; i < 4; i++) { assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'ok'); m.tick(60_000); }
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'rate_limited');
    m.tick(3_600_000 - 5 * 60_000 - 1);
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'rate_limited');
    m.tick(1);
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, victimIp)), 'ok');
  } finally { m.store.close(); }
});

test('one email across clients is limited at the 16th request and one client across emails at the 21st', async () => {
  const m = memory();
  try {
    for (let i = 1; i <= 15; i++) assert.equal(await codeOf(m.auth.requestCode(VICTIM, client(i))), 'ok');
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, client(16))), 'rate_limited');
    for (let i = 0; i < 20; i++) assert.equal(await codeOf(m.auth.requestCode(`person${i}@example.invalid`, client(99))), 'ok');
    assert.equal(await codeOf(m.auth.requestCode('overflow@example.invalid', client(99))), 'rate_limited');
    m.tick(3_600_000);
    assert.equal(await codeOf(m.auth.requestCode(VICTIM, client(16))), 'ok');
    assert.equal(await codeOf(m.auth.requestCode('overflow@example.invalid', client(99))), 'ok');
  } finally { m.store.close(); }
});

test('coexisting challenges keep one-time use, 600-second expiry and the five-attempt limit', async () => {
  const m = memory();
  try {
    const consumed = await m.auth.requestCode(VICTIM, victimIp);
    const attempts = await m.auth.requestCode(VICTIM, attackerIp);
    const expiring = await m.auth.requestCode(VICTIM, client(7));
    assert.equal(await codeOf(m.auth.verifyCode(consumed.challengeToken, '123456')), 'ok');
    assert.equal(await codeOf(m.auth.verifyCode(consumed.challengeToken, '123456')), 'unauthenticated');
    for (let i = 0; i < 5; i++) assert.equal(await codeOf(m.auth.verifyCode(attempts.challengeToken, '000000')), 'unauthenticated');
    assert.equal(await codeOf(m.auth.verifyCode(attempts.challengeToken, '123456')), 'unauthenticated');
    m.tick(600_000);
    assert.equal(await codeOf(m.auth.verifyCode(expiring.challengeToken, '123456')), 'unauthenticated');
  } finally { m.store.close(); }
});

test('email_client bucket subject is a 64-hex value distinct per client and per email', () => {
  const [e1, e2, c1, c2] = ['1', '2', '3', '4'].map(v => v.repeat(64)) as [string, string, string, string];
  const subject = emailClientSubject(e1, c1);
  assert.match(subject, /^[0-9a-f]{64}$/);
  assert.equal(emailClientSubject(e1, c1), subject);
  assert.notEqual(emailClientSubject(e1, c2), subject);
  assert.notEqual(emailClientSubject(e2, c1), subject);
  assert.notEqual(emailClientSubject(c1, e1), subject);
});

// Postgres store query logic against a fake connection. It is not PostgreSQL evidence.
const hash = 'd'.repeat(64), emailKey = 'e'.repeat(64), clientHash = 'f'.repeat(64);
const input = { hash, emailCipher: 'synthetic.email', emailKey, clientHash };
const pair = emailClientSubject(emailKey, clientHash);
type Call = { sql: string; values: unknown[] };
const quiet = { pairHits: '0', emailHits: '0', clientHits: '0', recentPair: false };
function pg(limits: Record<string, unknown> = quiet) {
  const calls: Call[] = [];
  const db = Object.assign(new EventEmitter(), {
    async query(sql: string, values: unknown[] = []) {
      calls.push({ sql, values });
      let rows: unknown[] = [];
      if (/as "now"/.test(sql)) rows = [{ now: '2026-12-21T00:00:00.000Z', windowStart: '2026-12-21T00:00:00.000Z' }];
      else if (/from customer_auth.rate_buckets/.test(sql)) rows = [{ recentEmail: false, ...limits }];
      else if (/select email_key/.test(sql)) rows = [{ emailKey }];
      else if (/returning hash/.test(sql)) rows = [{ hash }];
      return { rows, rowCount: rows.length };
    },
    release() {},
  }) as unknown as PoolClient;
  return { store: createAuthStore({ async connect() { return db; } } as Pick<Pool, 'connect'>), calls };
}
const reserve = (limits?: Record<string, unknown>) => { const f = pg(limits); return { f, result: codeOf(f.store.reserveChallenge(input)) }; };

test('postgres reservation reads and writes the email_client bucket in the same transaction', async () => {
  const { f, result } = reserve();
  assert.equal(await result, 'ok');
  const limits = f.calls.find(c => /from customer_auth.rate_buckets/.test(c.sql))!;
  assert.match(limits.sql, /scope='email_client'/);
  assert.ok(limits.values.includes(pair));
  const buckets = f.calls.filter(c => /insert into customer_auth.rate_buckets/.test(c.sql)).map(c => [c.values[0], c.values[1]]);
  assert.deepEqual(buckets.sort(), [['client', clientHash], ['email', emailKey], ['email_client', pair]]);
  assert.deepEqual(f.calls.filter(c => /^(begin|commit|rollback)$/.test(c.sql)).map(c => c.sql), ['begin', 'commit']);
});

for (const [limits, expected] of [
  [{ ...quiet, emailHits: '5' }, 'ok'], [{ ...quiet, pairHits: '4', emailHits: '14', clientHits: '19' }, 'ok'],
  [{ ...quiet, pairHits: '5' }, 'rate_limited'], [{ ...quiet, emailHits: '15' }, 'rate_limited'],
  [{ ...quiet, clientHits: '20' }, 'rate_limited'], [{ ...quiet, recentPair: true }, 'rate_limited'],
] as const) test(`postgres quota ${JSON.stringify(limits)} -> ${expected}`, async () => {
  const { f, result } = reserve(limits);
  assert.equal(await result, expected);
  assert.equal(f.calls.some(c => /insert into/.test(c.sql)), expected === 'ok');
});

test('postgres ready marks only its own sending challenge and never fails other challenges', async () => {
  const f = pg();
  await f.store.markChallengeReady(hash);
  const updates = f.calls.filter(c => /update customer_auth.challenges/.test(c.sql));
  assert.equal(updates.length, 1);
  assert.match(updates[0]!.sql, /set status='ready'/);
  assert.match(updates[0]!.sql, /hash=\$1/);
  assert.match(updates[0]!.sql, /status='sending'/);
  assert.ok(f.calls.every(c => !/status='failed'/.test(c.sql)));
});

test('test-run recovery deletes email_client buckets derived from every registered email and client', async t => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'tripmoney-rate-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'manifest.jsonl'), manifest = createAuthTestManifest(path);
  for (const value of [emailKey, hash]) manifest.register('email', value);
  manifest.register('client', clientHash);
  const deletes: Call[] = [];
  await recoverAuthTestManifest(path, async () => ({
    async query(sql: string, values: unknown[] = []) {
      if (sql.startsWith('delete from customer_auth.rate_buckets')) deletes.push({ sql, values });
      return { rows: sql.startsWith('select count') ? [{ n: 0 }] : [] };
    }, async close() {},
  }));
  assert.equal(deletes.length, 1);
  assert.match(deletes[0]!.sql, /scope='email_client' and subject_hash=any\(\$3::text\[\]\)/);
  assert.deepEqual(deletes[0]!.values[2], [pair, emailClientSubject(hash, clientHash)]);
});
