import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request } from 'node:http';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { createCustomerAuthServer } from '../../server/http/server.js';
import { readHttpConfig } from '../../server/http/config.js';
import { createLocalRuntime } from '../../server/local/runtime.js';
import { IdentityError } from '../../core/contracts.js';

const origin = 'http://127.0.0.1:8125';
const pendingMessage = '정산할 금액이나 확인을 기다리는 지급이 남은 동행자는 조회 권한으로 바꾸거나 참여 해제할 수 없습니다. 정산을 마친 뒤 다시 시도해 주세요.';

test('member management returns the settlement_pending reason and fixed message, and only for that route', async () => {
  const runtime = createLocalRuntime();
  let thrown: unknown;
  const fail = async () => { throw thrown; };
  const identityService = {...runtime.identityService, manageMember: fail, issueInvite: fail};
  const server = createCustomerAuthServer({config: readHttpConfig({publicOrigin: origin, clientKey: randomBytes(32)}),
    authService: runtime.authService, identityService});
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as import('node:net').AddressInfo).port;
  const cookies = new Map<string, string>();
  const send = (path: string, data: unknown, method = 'POST'): Promise<{status: number; body: any}> => new Promise((resolve, reject) => {
    const payload = JSON.stringify(data);
    const req = request({host: '127.0.0.1', port, path, method, headers: {Host: '127.0.0.1:8125', Origin: origin, 'X-TripMoney-Request': '1',
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload).toString(), Cookie: [...cookies.values()].join('; ')}}, res => {
      let raw = ''; res.setEncoding('utf8'); res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        for (const value of res.headers['set-cookie'] ?? []) { const pair = value.split(';')[0]!; cookies.set(pair.split('=')[0]!, pair); }
        resolve({status: res.statusCode!, body: raw ? JSON.parse(raw) : null});
      });
    });
    req.on('error', reject); req.end(payload);
  });
  try {
    assert.equal((await send('/api/customer/auth/request-code', {email: 'owner@example.invalid'})).status, 200);
    assert.equal((await send('/api/customer/auth/verify-code', {code: '123456'})).status, 200);
    const trip = `/api/customer/trips/${randomUUID()}`;
    thrown = Object.assign(new IdentityError('conflict', pendingMessage), {reason: 'settlement_pending'});
    const managed = await send(`${trip}/members/${randomUUID()}`, {role: 'viewer', active: true, expectedRevision: 2, operationId: randomUUID()}, 'PATCH');
    assert.equal(managed.status, 409);
    assert.deepEqual(managed.body.error, {code: 'conflict', message: pendingMessage, reason: 'settlement_pending'});
    const issued = await send(`${trip}/invites`, {role: 'viewer', expectedRevision: 2, operationId: randomUUID()});
    assert.equal(issued.status, 409);
    assert.equal('reason' in issued.body.error, false);
    assert.notEqual(issued.body.error.message, pendingMessage);
    thrown = Object.assign(new IdentityError('conflict', 'private detail'), {reason: 'alias_taken'});
    const other = await send(`${trip}/members/${randomUUID()}`, {role: 'viewer', active: true, expectedRevision: 2, operationId: randomUUID()}, 'PATCH');
    assert.equal(other.status, 409);
    assert.equal('reason' in other.body.error, false);
    assert.ok(!JSON.stringify(other.body).includes('private detail'));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    runtime.close();
  }
});
