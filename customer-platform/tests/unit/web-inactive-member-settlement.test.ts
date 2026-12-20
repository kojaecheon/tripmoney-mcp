import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type { LedgerDTO } from '../../core/ledger/contracts.js';
import type { TripDTO } from '../../server/identity/contracts.js';
import type { LedgerApi } from '../../web/api.mjs';
import { ApiError, createApi } from '../../web/api.mjs';

const balanceMessage = '참여 해제된 동행자의 정산 금액이 달라지는 변경입니다. 그 동행자가 초대를 다시 수락해 참여한 뒤 변경해 주세요.';
const partyMessage = '상대 동행자가 참여 해제되어 취소 요청을 확인할 수 없습니다. 그 동행자가 초대를 다시 수락해 참여한 뒤 요청해 주세요.';
const tripId = '10000000-0000-4000-8000-000000000001';
const account = '20000000-0000-4000-8000-000000000001';
const ownerId = '30000000-0000-4000-8000-000000000001';
const goneId = '30000000-0000-4000-8000-000000000002';
const editorId = '30000000-0000-4000-8000-000000000003';
const expenseId = '60000000-0000-4000-8000-000000000001';
const at = '2026-11-05T00:00:00.000Z';
const trip: TripDTO = {
  id: tripId, name: '방콕 여행', destination: '방콕', startDate: '2026-11-05', endDate: '2026-11-07',
  timeZone: 'Asia/Bangkok', budgetKrw: 100_000, settlementMode: 'end_of_trip', dailyTime: '20:00',
  revision: 4, status: 'active', createdAt: at, ownerMemberId: ownerId, role: 'owner', memberCount: 2,
};
const members = [{id: ownerId, tripId, alias: '지수', role: 'owner' as const, active: true, isMe: true},
  {id: goneId, tripId, alias: '민준', role: 'editor' as const, active: false, isMe: false},
  {id: editorId, tripId, alias: '현우', role: 'editor' as const, active: true, isMe: false}];
const expense: LedgerDTO['expenses'][number] = {
  id: expenseId, tripId, itineraryId: null, title: '저녁', currency: 'KRW', amountCents: 100_000, amountKrw: 1000,
  rateMilli: 1000, rateSource: 'unit', occurredAt: '2026-11-05T05:00:00.000Z', occurredLocal: '2026-11-05T12:00',
  localDate: trip.startDate, timeZone: trip.timeZone, payerId: ownerId, splitIds: [ownerId, goneId],
  shares: [{memberId: ownerId, amountKrw: 500}, {memberId: goneId, amountKrw: 500}],
  status: 'active', createdAt: at, updatedAt: at, updatedByMemberId: ownerId,
};
const balances = [{memberId: ownerId, paidKrw: 1000, owedKrw: 500, netKrw: 500},
  {memberId: goneId, paidKrw: 0, owedKrw: 500, netKrw: -500}, {memberId: editorId, paidKrw: 0, owedKrw: 0, netKrw: 0}];
const final = {spentKrw: 1000, balances, transfers: [{fromMemberId: goneId, toMemberId: ownerId, amountKrw: 500}]};
const payment = (id: string, from: string, to: string, status: 'confirmed'|'void_requested') => ({id, fromMemberId: from,
  toMemberId: to, amountKrw: 500, revision: 4, status, reportedAt: at, confirmedAt: at, confirmedDate: trip.startDate,
  voidRequestedByMemberId: status === 'void_requested' ? ownerId : null, voidRequestedAt: status === 'void_requested' ? at : null,
  voidedAt: null, voidedByMemberId: null});
const toGone = payment('80000000-0000-4000-8000-000000000001', ownerId, goneId, 'confirmed');
const fromGone = payment('80000000-0000-4000-8000-000000000002', goneId, ownerId, 'confirmed');
const toEditor = payment('80000000-0000-4000-8000-000000000003', ownerId, editorId, 'confirmed');
const pendingVoid = payment('80000000-0000-4000-8000-000000000004', ownerId, editorId, 'void_requested');
const ledger: LedgerDTO = {
  tripId, revision: 4, role: 'owner', startDate: trip.startDate, endDate: trip.endDate, timeZone: trip.timeZone,
  budgetKrw: 100_000, fx: {rateMilli: 38600, source: 'demo'}, members, items: [], expenses: [expense], history: [],
  summary: {allocatedKrw: 0, spentKrw: 1000, remainingKrw: 99_000, unassignedKrw: 1000, byItem: [],
    byDate: [{date: trip.startDate, spentKrw: 1000}], byMember: balances},
  settlement: {mode: 'end_of_trip', today: trip.startDate, dailyTime: '20:00', due: false, closure: null, canClose: false,
    days: [{date: trip.startDate, spentKrw: 1000, current: final}], final,
    snapshots: [{id: '70000000-0000-4000-8000-000000000001', date: null, sourceRevision: 3, expenseRevision: 2,
      confirmedPaymentRevision: 0, createdAt: at, createdByMemberId: ownerId, result: final, reopenedAt: null, reopenedByMemberId: null}],
    payments: [toGone, fromGone, toEditor, pendingVoid]},
};
const formsPath = '../../web/ledger/forms.mjs';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
async function setup(t: TestContext, api: LedgerApi) {
  const {createLedgerController}: typeof import('../../web/ledger/controller.mjs') = await import('../../web/ledger/controller.mjs');
  const c = createLedgerController(api, {});
  t.after(() => c.destroy());
  await c.setContext(account, trip);
  return c;
}

test('a confirmed payment with a departed other party offers no void request', async () => {
  const {paymentAction} = await import(formsPath);
  assert.equal(paymentAction(ledger, toGone), null);
  assert.equal(paymentAction(ledger, fromGone), null);
  assert.equal(paymentAction(ledger, toEditor), 'payment.requestVoid');
  assert.equal(paymentAction(ledger, pendingVoid), 'payment.withdrawVoid');
});

test('the owner reads why a departed member blocks closure and how a void request can be taken back', async () => {
  const {closureBlockers} = await import(formsPath);
  const gone = '민준 (참여 해제): 참여 해제되어 정산할 수 없습니다. 그 동행자가 초대를 다시 수락해 참여하거나, 정산을 재개한 뒤 해당 경비의 결제자와 분담자를 고쳐 주세요.';
  const voids = '상대방의 확인을 기다리는 지급 취소 요청이 1건 있습니다.';
  assert.deepEqual(closureBlockers(ledger), [voids + ' 요청한 사람은 요청을 철회할 수 있습니다.', gone]);
  assert.deepEqual(closureBlockers({...ledger, settlement: {...ledger.settlement, canWithdrawVoid: false}}), [voids, gone]);
});

test('the controller refuses to send a void request to a departed party', async t => {
  const sent: unknown[] = [];
  const c = await setup(t, {me: async () => ({me: {userId: account, email: 'fixture@example.invalid', expiresAt: at}}),
    getLedger: async () => ledger, executeLedger: async (...args: unknown[]) => { sent.push(args); throw new Error('no write expected'); },
  } as unknown as LedgerApi);
  assert.equal(await c.changePayment('payment.requestVoid', toGone.id, toGone.revision), false);
  assert.deepEqual(sent, []);
});

test('the expense form shows the departed balance reason and keeps the typed input', async t => {
  const client = createApi(async url => url.endsWith('/commands')
    ? json({error: {code: 'validation', field: 'inactiveBalance', message: balanceMessage}, requestId: 'fixture'}, 422)
    : json({me: {userId: account, email: 'fixture@example.invalid', expiresAt: at}}));
  const c = await setup(t, {getLedger: async () => ledger, me: client.me, executeLedger: client.executeLedger} as unknown as LedgerApi);
  c.editExpense(expenseId);
  c.setExpenseField('amount', '3000');
  assert.equal(await c.saveExpense(), false);
  assert.equal(c.state.error?.message, balanceMessage);
  assert.equal(c.state.expenseDraft.amount, '3000');
  assert.equal(c.state.conflict, null);
});

test('a void request refused for a departed party shows the fixed sentence', async t => {
  const client = createApi(async url => url.endsWith('/commands')
    ? json({error: {code: 'validation', field: 'inactiveParty', message: partyMessage}, requestId: 'fixture'}, 422)
    : json({me: {userId: account, email: 'fixture@example.invalid', expiresAt: at}}));
  await assert.rejects(client.executeLedger(tripId, {type: 'payment.requestVoid', id: toEditor.id, expectedPaymentRevision: 4},
    4, '50000000-0000-4000-8000-000000000001', account),
  (error: unknown) => error instanceof ApiError && error.field === 'inactiveParty');
  const c = await setup(t, {getLedger: async () => ledger, me: client.me, executeLedger: client.executeLedger} as unknown as LedgerApi);
  assert.equal(await c.changePayment('payment.requestVoid', toEditor.id, toEditor.revision), false);
  assert.equal(c.state.error?.message, partyMessage);
  assert.equal(c.state.conflict, null);
});
