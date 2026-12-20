import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type { LedgerDTO } from '../../core/ledger/contracts.js';
import type { TripDTO } from '../../server/identity/contracts.js';
import type { IdentityApi, LedgerApi } from '../../web/api.mjs';
import { ApiError, createApi } from '../../web/api.mjs';
import { createTravelController } from '../../web/travel/controller.mjs';

const pendingMessage = '정산할 금액이나 확인을 기다리는 지급이 남은 동행자는 조회 권한으로 바꾸거나 참여 해제할 수 없습니다. 정산을 마친 뒤 다시 시도해 주세요.';
const tripId = '10000000-0000-4000-8000-000000000001';
const account = '20000000-0000-4000-8000-000000000001';
const ownerId = '30000000-0000-4000-8000-000000000001';
const editorId = '30000000-0000-4000-8000-000000000002';
const viewerId = '30000000-0000-4000-8000-000000000003';
const goneId = '30000000-0000-4000-8000-000000000004';
const expenseId = '60000000-0000-4000-8000-000000000001';
const at = '2026-11-05T00:00:00.000Z';
const trip: TripDTO = {
  id: tripId, name: '방콕 여행', destination: '방콕', startDate: '2026-11-05', endDate: '2026-11-07',
  timeZone: 'Asia/Bangkok', budgetKrw: 100_000, settlementMode: 'end_of_trip', dailyTime: '20:00',
  revision: 4, status: 'active', createdAt: at, ownerMemberId: ownerId, role: 'owner', memberCount: 3,
};
const member = (id: string, alias: string, role: 'owner'|'editor'|'viewer', active = true, isMe = false) =>
  ({id, tripId, alias, role, active, isMe});
const members = [member(ownerId,'지수','owner',true,true), member(editorId,'현우','editor'), member(viewerId,'보미','viewer'),
  member(goneId,'민준','editor',false)];
const expense: LedgerDTO['expenses'][number] = {
  id: expenseId, tripId, itineraryId: null, title: '예전 식사', currency: 'KRW', amountCents: 3_000_000, amountKrw: 30_000,
  rateMilli: 1000, rateSource: 'unit', occurredAt: '2026-11-05T05:00:00.000Z', occurredLocal: '2026-11-05T12:00',
  localDate: trip.startDate, timeZone: trip.timeZone, payerId: viewerId, splitIds: [ownerId, viewerId, goneId],
  shares: [{memberId: ownerId, amountKrw: 10_000}, {memberId: viewerId, amountKrw: 10_000}, {memberId: goneId, amountKrw: 10_000}],
  status: 'active', createdAt: at, updatedAt: at, updatedByMemberId: ownerId,
};
const balances = [
  {memberId: ownerId, paidKrw: 0, owedKrw: 10_000, netKrw: -10_000},
  {memberId: editorId, paidKrw: 0, owedKrw: 0, netKrw: 0},
  {memberId: viewerId, paidKrw: 30_000, owedKrw: 10_000, netKrw: 20_000},
  {memberId: goneId, paidKrw: 0, owedKrw: 10_000, netKrw: -10_000},
];
const final = {spentKrw: 30_000, balances, transfers: [
  {fromMemberId: ownerId, toMemberId: viewerId, amountKrw: 10_000}, {fromMemberId: goneId, toMemberId: viewerId, amountKrw: 10_000}]};
const payment = (id: string, status: 'reported'|'void_requested'|'confirmed') => ({id, fromMemberId: ownerId, toMemberId: editorId,
  amountKrw: 1000, revision: 4, status, reportedAt: at, confirmedAt: status === 'reported' ? null : at,
  confirmedDate: status === 'reported' ? null : trip.startDate, voidRequestedByMemberId: status === 'void_requested' ? ownerId : null,
  voidRequestedAt: status === 'void_requested' ? at : null, voidedAt: null, voidedByMemberId: null});
const ledger: LedgerDTO = {
  tripId, revision: 4, role: 'owner', startDate: trip.startDate, endDate: trip.endDate, timeZone: trip.timeZone,
  budgetKrw: 100_000, fx: {rateMilli: 38600, source: 'demo'}, members, items: [], expenses: [expense], history: [],
  summary: {allocatedKrw: 0, spentKrw: 30_000, remainingKrw: 70_000, unassignedKrw: 30_000, byItem: [],
    byDate: [{date: trip.startDate, spentKrw: 30_000}], byMember: balances},
  settlement: {mode: 'end_of_trip', today: trip.startDate, dailyTime: '20:00', due: false, closure: null, canClose: false,
    days: [{date: trip.startDate, spentKrw: 30_000, current: final}], final,
    snapshots: [{id: '70000000-0000-4000-8000-000000000001', date: null, sourceRevision: 3, expenseRevision: 2,
      confirmedPaymentRevision: 0, createdAt: at, createdByMemberId: ownerId, result: final, reopenedAt: null, reopenedByMemberId: null}],
    payments: [payment('80000000-0000-4000-8000-000000000001','reported'), payment('80000000-0000-4000-8000-000000000002','reported'),
      payment('80000000-0000-4000-8000-000000000003','void_requested'), payment('80000000-0000-4000-8000-000000000004','confirmed')]},
};
const fresh: LedgerDTO = {...ledger, expenses: [], settlement: {...ledger.settlement, snapshots: [], payments: []}};

function dom() {
  const doc = {body: {} as object, activeElement: null as object | null, createElement: (tag: string) => new Node(tag)};
  class Node {
    ownerDocument = doc; children: Node[] = []; dataset: Record<string, string> = {}; parent: Node | null = null;
    isConnected = true; disabled = false; hidden = false; textContent = ''; value = ''; checked = false; type = '';
    min = ''; max = ''; readOnly = false;
    constructor(readonly tagName: string) {}
    get firstElementChild() {return this.children[0];}
    get lastElementChild() {return this.children.at(-1);}
    setAttribute() {}
    append(...nodes: Node[]) {for (const node of nodes) this.insertBefore(node, null);}
    contains(node: object): boolean {return node === this || this.children.some(child => child.contains(node));}
    closest(): Node | null {return null;}
    querySelectorAll() {return [];}
    focus() {doc.activeElement = this;}
    remove() {
      if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    }
    insertBefore(node: Node, before: Node | null) {
      node.remove();
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
      node.parent = this;
    }
    addEventListener() {}
  }
  const controls = new Map<string, Node>();
  const refs = new Proxy({}, {get: (_, key: string) => {
    if (!controls.has(key)) controls.set(key, new Node(key.includes('-list') || key.endsWith('s') ? 'UL' : 'INPUT'));
    return controls.get(key);
  }});
  return {controls, refs};
}
async function ledgerController(t: TestContext, value: LedgerDTO) {
  const {createLedgerController}: typeof import('../../web/ledger/controller.mjs') = await import('../../web/ledger/controller.mjs');
  const api: LedgerApi = {me: async () => ({me: {userId: account, email: 'fixture@example.invalid', expiresAt: at}}),
    getLedger: async () => value, executeLedger: async () => assert.fail('no write expected')} as unknown as LedgerApi;
  const c = createLedgerController(api, {});
  t.after(() => c.destroy());
  await c.setContext(account, {...trip, role: value.role});
  return c;
}
const expensesPath = '../../web/ledger/expenses-view.mjs';
const formsPath = '../../web/ledger/forms.mjs';
const settlementPath = '../../web/ledger/settlement-view.mjs';
const optionIds = (node: {children: {value: string}[]}) => node.children.map(child => child.value).filter(Boolean);
const splitIds = (node: {children: {firstElementChild: {value: string}}[]}) => node.children.map(child => child.firstElementChild.value);

test('a new expense defaults to the eligible members, and the form never offers a viewer or a departed member', async t => {
  const {mountExpenses} = await import(expensesPath);
  const c = await ledgerController(t, fresh);
  assert.equal(c.state.expenseDraft.payerId, ownerId);
  assert.deepEqual([...c.state.expenseDraft.splitIds].sort(), [ownerId, editorId]);
  const {controls, refs} = dom();
  mountExpenses(refs, c, {on() {}})(c.state);
  assert.deepEqual(optionIds(controls.get('ledger-expense-payerId') as never), [ownerId, editorId]);
  assert.deepEqual(splitIds(controls.get('ledger-split-options') as never), [ownerId, editorId]);
});

test('editing an older expense keeps its viewer and departed members selectable, but adds no others', async t => {
  const {mountExpenses} = await import(expensesPath);
  const c = await ledgerController(t, {...fresh, expenses: [{...expense, payerId: ownerId, splitIds: [ownerId, goneId]}]});
  c.editExpense(expenseId);
  const {controls, refs} = dom();
  const render = mountExpenses(refs, c, {on() {}});
  render(c.state);
  assert.deepEqual(optionIds(controls.get('ledger-expense-payerId') as never), [ownerId, editorId]);
  assert.deepEqual(splitIds(controls.get('ledger-split-options') as never), [ownerId, editorId, goneId]);
  const d = await ledgerController(t, ledger);
  d.editExpense(expenseId);
  const view = dom();
  mountExpenses(view.refs, d, {on() {}})(d.state);
  assert.deepEqual(optionIds(view.controls.get('ledger-expense-payerId') as never), [ownerId, editorId, viewerId]);
  assert.deepEqual(splitIds(view.controls.get('ledger-split-options') as never), [ownerId, editorId, viewerId, goneId]);
});

test('client validation rejects a viewer newly chosen as payer or split member, but keeps retained ones', async () => {
  const {draftCommand} = await import(formsPath);
  const fields = {title: '점심', occurredLocal: '2026-11-05T12:00', itineraryId: null, currency: 'KRW', amount: '1000',
    payerId: ownerId, splitIds: [ownerId], refreshRate: false};
  const form = (patch: object, id?: string) => ({fields: {...fields, ...patch}, id, base: null});
  assert.equal(draftCommand('expense', form({payerId: viewerId}), ledger).error?.field, 'payerId');
  assert.equal(draftCommand('expense', form({splitIds: [ownerId, viewerId]}), fresh).error?.field, 'splitIds');
  assert.equal(draftCommand('expense', form({payerId: viewerId, splitIds: [ownerId, viewerId, goneId]}, expenseId), ledger).command?.type,
    'expense.update');
});

test('an owner sees what keeps the trip from closing; others and closable trips see no extra list', async t => {
  const {mountSettlement} = await import(settlementPath);
  const render = async (value: LedgerDTO) => {
    const c = await ledgerController(t, value);
    const {controls, refs} = dom();
    mountSettlement(refs, c, {on() {}})(c.state);
    const list = controls.get('ledger-final-settlement-blockers')!;
    return {hidden: list.hidden, lines: list.children.map(child => child.textContent)};
  };
  const owner = await render(ledger);
  assert.equal(owner.hidden, false);
  assert.deepEqual(owner.lines.slice(0, 2), ['받은 동행자의 확인을 기다리는 지급이 2건 있습니다.',
    '상대방의 확인을 기다리는 지급 취소 요청이 1건 있습니다. 요청한 사람은 요청을 철회할 수 있습니다.']);
  assert.equal(owner.lines.length, 4);
  assert.match(owner.lines[2]!, /^보미: 조회 권한이라 정산할 수 없습니다\. .*편집자로 바꾸거나, .*결제자와 분담자를 고쳐 주세요\.$/);
  assert.match(owner.lines[3]!, /^민준 \(참여 해제\): 참여 해제되어 정산할 수 없습니다\. 그 동행자가 초대를 다시 수락해 참여하거나, .*결제자와 분담자를 고쳐 주세요\.$/);
  assert.ok(!owner.lines.some(line => line.includes('현우') || line.includes('지수')));
  for (const value of [
    {...ledger, role: 'editor' as const},
    {...ledger, settlement: {...ledger.settlement, canClose: true}},
    {...ledger, settlement: {...ledger.settlement, snapshots: []}},
    {...ledger, settlement: {...ledger.settlement, closure: {snapshotId: ledger.settlement.snapshots[0]!.id, closedAt: at, closedByMemberId: ownerId}}},
  ]) {
    const other = await render(value);
    assert.equal(other.hidden, true);
    assert.deepEqual(other.lines, []);
  }
});

test('member management shows the fixed settlement_pending sentence without entering conflict recovery', async () => {
  const client = createApi(async () => new Response(JSON.stringify({requestId: 'r',
    error: {code: 'conflict', reason: 'settlement_pending', message: 'private'}}), {status: 409}));
  await assert.rejects(client.manageMember(tripId, editorId, 'viewer', true, 4, 'op', 'a'),
    (e: unknown) => e instanceof ApiError && e.reason === 'settlement_pending' && e.message === pendingMessage);
  await assert.rejects(client.acceptInvite('token', '별칭', 'op', 'a'),
    (e: unknown) => e instanceof ApiError && e.reason === undefined && e.message !== pendingMessage);
  const owner = {id: ownerId, tripId, alias: '지수', role: 'owner' as const, active: true, isMe: true};
  const editor = {...owner, id: editorId, alias: '현우', role: 'editor' as const, isMe: false};
  let writes = 0;
  const api = {me: async () => ({me: {userId: 'a', email: 'a@example.invalid', expiresAt: at}}), listTrips: async () => [trip],
    getTrip: async () => trip, listMembers: async () => [owner, editor], listInvites: async () => [],
    manageMember: async (...args: unknown[]) => { writes++; return client.manageMember(...args as Parameters<typeof client.manageMember>); },
  } as unknown as IdentityApi;
  const c = createTravelController(api, {makeOperationId: () => 'operation-1'});
  await c.setAccount('a');
  await c.selectTrip(tripId);
  assert.equal(await c.manageMember(editorId, 'viewer'), false);
  assert.equal(c.state.error?.message, pendingMessage);
  assert.equal(c.state.conflict, null);
  assert.equal(c.state.pendingKind, null);
  c.confirmRemove(editorId);
  assert.equal(await c.removeMember(editorId), false);
  assert.equal(c.state.error?.message, pendingMessage);
  assert.equal(c.state.confirmMemberId, null);
  assert.equal(writes, 2);
  c.destroy();
});

test('the Kakao guide lists only members who can pay or share, so its example payer is never a viewer', async () => {
  const kakaoPath = '../../web/kakao/controller.mjs';
  const {createKakaoController} = await import(kakaoPath);
  const c = createKakaoController({api: {}});
  c.updateContext({accountId: account, tripId, tripName: '방콕', ledger: {...ledger, members: [members[2], ...members]}});
  assert.deepEqual(c.state.members.map((m: {alias: string}) => m.alias), ['지수', '현우']);
  c.destroy();
});
