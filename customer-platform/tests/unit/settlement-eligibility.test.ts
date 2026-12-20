import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { IdentityError, type TripInput } from '../../core/contracts.js';
import type { ExpenseInput, LedgerCommand } from '../../core/ledger/contracts.js';
import { publicError, SettlementPendingConflict } from '../../server/http/errors.js';
import { createLocalRuntime } from '../../server/local/runtime.js';
import { parseStructuredUtterance, StructuredInputError, structuredExpenseCommand } from '../../server/channels/kakao/structured.js';

const day = '2026-11-01';
const client = '5'.repeat(64);
const pendingMessage = '정산할 금액이나 확인을 기다리는 지급이 남은 동행자는 조회 권한으로 바꾸거나 참여 해제할 수 없습니다. 정산을 마친 뒤 다시 시도해 주세요.';

async function fixture(t: TestContext) {
  const runtime = createLocalRuntime({now: () => Date.parse('2026-11-02T00:59:00Z')});
  t.after(() => runtime.close());
  const {authService, identityService, ledgerService} = runtime;
  async function login(name: string) {
    const {challengeToken} = await authService.requestCode(name+'@example.invalid',client);
    const {sessionToken} = await authService.verifyCode(challengeToken,'123456');
    return (await authService.authenticate(sessionToken)).actor;
  }
  const owner = await login('owner');
  const trip: TripInput = {name:'여행',destination:'서울',alias:'소유자',startDate:day,endDate:'2026-11-03',
    timeZone:'Asia/Seoul',budgetKrw:10000,settlementMode:'end_of_trip',dailyTime:'20:00'};
  const {value:{trip:{id},ownerMember:{id:ownerId}}} = await identityService.createTrip(owner,trip,randomUUID());
  const get = (actor = owner) => ledgerService.get(actor,id);
  const run = async (cmd: LedgerCommand, actor = owner) =>
    ledgerService.execute(actor,id,cmd,(await get(actor)).revision,randomUUID());
  async function pay(type: 'payment.confirm'|'payment.requestVoid'|'payment.confirmVoid', paymentId: string, actor = owner) {
    const ledger = await get(actor), payment = ledger.settlement.payments.find(p => p.id === paymentId)!;
    return ledgerService.execute(actor,id,{type,id:paymentId,expectedPaymentRevision:payment.revision},ledger.revision,randomUUID());
  }
  async function add(name: string, role: 'editor'|'viewer' = 'editor') {
    const actor = await login(name);
    const invitation = await identityService.issueInvite(owner,id,role,(await get()).revision,randomUUID());
    const token = new URLSearchParams(new URL(invitation.value.url).hash.slice(1)).get('t')!;
    const {value:{member:{id:memberId}}} = await identityService.acceptInvite(actor,token,name,randomUUID(),client);
    return {actor,memberId};
  }
  const manage = async (memberId: string, role: 'editor'|'viewer', active: boolean) =>
    identityService.manageMember(owner,id,memberId,role,active,(await get()).revision,randomUUID());
  const expense: ExpenseInput = {itineraryId:null,title:'공통',occurredLocal:day+'T12:00',currency:'KRW',
    amount:'1000',payerId:ownerId,splitIds:[ownerId],refreshRate:false};
  return {id,owner,ownerId,get,run,pay,add,manage,expense};
}
const pending = (error: unknown) => error instanceof IdentityError && error.code === 'conflict' &&
  (error as IdentityError & {reason?: string}).reason === 'settlement_pending' && error.message === pendingMessage;

test('viewers and inactive members cannot be newly chosen as payer or split member', async t => {
  const f = await fixture(t), viewer = await f.add('viewer','viewer'), gone = await f.add('gone');
  await f.manage(gone.memberId,'editor',false);
  for (const other of [viewer.memberId,gone.memberId]) {
    await assert.rejects(f.run({type:'expense.create',input:{...f.expense,payerId:other,splitIds:[f.ownerId]}}),
      {code:'validation',field:'payerId'});
    await assert.rejects(f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,other]}}),
      {code:'validation',field:'splitIds'});
  }
  const id = (await f.run({type:'expense.create',input:f.expense})).value.targetId!;
  await assert.rejects(f.run({type:'expense.update',id,input:{...f.expense,payerId:viewer.memberId}}),{code:'validation',field:'payerId'});
  await assert.rejects(f.run({type:'expense.update',id,input:{...f.expense,splitIds:[f.ownerId,viewer.memberId]}}),
    {code:'validation',field:'splitIds'});
  await assert.rejects(f.run({type:'expense.update',id,input:{...f.expense,splitIds:[f.ownerId,gone.memberId]}}),
    {code:'validation',field:'splitIds'});
  assert.deepEqual((await f.get()).expenses[0]!.splitIds,[f.ownerId]);
});

test('an expense that already contains a viewer stays editable without removing them', async t => {
  const f = await fixture(t), editor = await f.add('editor'), other = await f.add('other');
  const id = (await f.run({type:'expense.create',input:{...f.expense,payerId:editor.memberId,splitIds:[f.ownerId,editor.memberId]}})).value.targetId!;
  await f.run({type:'expense.create',input:{...f.expense,payerId:editor.memberId,splitIds:[f.ownerId],amount:'500'}});
  // The legacy state is built by settling the balance first, then demoting, then reopening balances by editing.
  const paid = (await f.run({type:'payment.report',toMemberId:editor.memberId,amountKrw:1000})).value.targetId!;
  await f.pay('payment.confirm',paid,editor.actor);
  await f.manage(editor.memberId,'viewer',true);
  await f.run({type:'expense.update',id,input:{...f.expense,title:'저녁',amount:'2000',payerId:editor.memberId,
    splitIds:[f.ownerId,editor.memberId,other.memberId]}});
  const saved = (await f.get()).expenses.find(row => row.id === id)!;
  assert.equal(saved.title,'저녁');
  assert.equal(saved.amountKrw,2000);
  assert.deepEqual([...saved.splitIds].sort(),[f.ownerId,editor.memberId,other.memberId].sort());
  await f.run({type:'expense.update',id,input:{...f.expense,payerId:f.ownerId,splitIds:[f.ownerId,other.memberId]}});
  await assert.rejects(f.run({type:'expense.update',id,input:{...f.expense,payerId:editor.memberId,splitIds:[f.ownerId]}}),
    {code:'validation',field:'payerId'});
});

test('demotion and removal are rejected while the member has a non-zero balance', async t => {
  const f = await fixture(t), editor = await f.add('editor');
  await f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,editor.memberId]}});
  await assert.rejects(f.manage(editor.memberId,'viewer',true),pending);
  await assert.rejects(f.manage(editor.memberId,'editor',false),pending);
  await assert.rejects(f.manage(editor.memberId,'viewer',false),pending);
  const pid = (await f.run({type:'payment.report',toMemberId:f.ownerId,amountKrw:500},editor.actor)).value.targetId!;
  await f.pay('payment.confirm',pid);
  await f.manage(editor.memberId,'viewer',true);
  await f.manage(editor.memberId,'viewer',false);
  assert.equal((await f.get()).members.find(m => m.id === editor.memberId)!.active,false);
});

test('the payer side of a balance is protected too, and promotion and no-op changes are never blocked', async t => {
  const f = await fixture(t), editor = await f.add('editor'), viewer = await f.add('viewer','viewer');
  await f.run({type:'expense.create',input:{...f.expense,payerId:editor.memberId,splitIds:[f.ownerId,editor.memberId]}});
  await assert.rejects(f.manage(editor.memberId,'viewer',true),pending);
  await f.manage(editor.memberId,'editor',true);
  await f.manage(viewer.memberId,'editor',true);
  await f.manage(viewer.memberId,'viewer',true);
});

test('a reported payment blocks demotion and removal of both its sender and its receiver', async t => {
  const f = await fixture(t), a = await f.add('a'), b = await f.add('b');
  const pid = (await f.run({type:'payment.report',toMemberId:b.memberId,amountKrw:500},a.actor)).value.targetId!;
  for (const member of [a.memberId,b.memberId]) {
    await assert.rejects(f.manage(member,'viewer',true),pending);
    await assert.rejects(f.manage(member,'editor',false),pending);
  }
  await f.pay('payment.requestVoid',pid,a.actor);
  await f.manage(a.memberId,'viewer',true);
  await f.manage(b.memberId,'editor',false);
});

test('a void request blocks demotion and removal of both parties', async t => {
  const f = await fixture(t), a = await f.add('a'), b = await f.add('b');
  await f.run({type:'expense.create',input:{...f.expense,payerId:b.memberId,splitIds:[a.memberId]}});
  const pid = (await f.run({type:'payment.report',toMemberId:b.memberId,amountKrw:1000},a.actor)).value.targetId!;
  await f.pay('payment.confirm',pid,b.actor);
  await f.pay('payment.requestVoid',pid,b.actor);
  const balances = (await f.get()).settlement.final.balances;
  assert.ok(balances.every(row => row.netKrw === 0));
  for (const member of [a.memberId,b.memberId]) {
    await assert.rejects(f.manage(member,'viewer',true),pending);
    await assert.rejects(f.manage(member,'editor',false),pending);
  }
  await f.pay('payment.confirmVoid',pid,a.actor);
  await f.run({type:'expense.create',input:{...f.expense,payerId:a.memberId,splitIds:[b.memberId]}});
  await f.manage(a.memberId,'viewer',true);
  await f.manage(b.memberId,'viewer',false);
});

test('a trip with no expenses, or with every balance at zero, never blocks member changes', async t => {
  const f = await fixture(t), a = await f.add('a'), b = await f.add('b');
  await f.manage(a.memberId,'viewer',true);
  await f.manage(a.memberId,'editor',true);
  await f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId]}});
  const cancelled = (await f.run({type:'expense.create',input:{...f.expense,splitIds:[a.memberId]}})).value.targetId!;
  await f.run({type:'expense.cancel',id:cancelled});
  await f.manage(a.memberId,'viewer',true);
  await f.manage(b.memberId,'editor',false);
});

test('the dead-end scenarios from the review can no longer be constructed', async t => {
  const f = await fixture(t), viewer = await f.add('viewer','viewer'), e = await f.add('editor');
  await assert.rejects(f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,viewer.memberId]}}),{code:'validation'});
  await assert.rejects(f.run({type:'expense.create',input:{...f.expense,payerId:viewer.memberId,splitIds:[f.ownerId,viewer.memberId]}}),{code:'validation'});
  await f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,e.memberId]}});
  await assert.rejects(f.manage(e.memberId,'editor',false),pending);
  const pid = (await f.run({type:'payment.report',toMemberId:f.ownerId,amountKrw:500},e.actor)).value.targetId!;
  await f.pay('payment.confirm',pid);
  await f.pay('payment.requestVoid',pid);
  await assert.rejects(f.manage(e.memberId,'viewer',true),pending);
  await assert.rejects(f.manage(e.memberId,'viewer',false),pending);
  await f.pay('payment.confirmVoid',pid,e.actor);
  const again = (await f.run({type:'payment.report',toMemberId:f.ownerId,amountKrw:500},e.actor)).value.targetId!;
  await f.pay('payment.confirm',again);
  await f.manage(e.memberId,'viewer',true);
  await f.run({type:'settlement.finalize',date:null});
  assert.equal((await f.get()).settlement.canClose,true);
  await f.run({type:'settlement.close'});
});

test('only the route-level settlement conflict becomes a public reason with the fixed message', () => {
  const {status, body} = publicError(new SettlementPendingConflict());
  assert.equal(status,409);
  assert.deepEqual({...body.error},{code:'conflict',message:pendingMessage,reason:'settlement_pending'});
  const raw = publicError(Object.assign(new IdentityError('conflict',pendingMessage),{reason:'settlement_pending'})).body.error;
  assert.equal('reason' in raw,false);
  assert.notEqual(raw.message,pendingMessage);
});

test('Kakao structured input expands 전체 to eligible members and rejects a viewer by name', async t => {
  const f = await fixture(t), viewer = await f.add('viewer','viewer'), editor = await f.add('editor');
  const context = {grantId:randomUUID(),tripId:f.id,tripName:'여행',expiresAt:'2026-11-03T00:00:00Z',ledger:await f.get()};
  const parse = (text: string) => parseStructuredUtterance(text) as Parameters<typeof structuredExpenseCommand>[0];
  const command = structuredExpenseCommand(parse('경비 2026-11-01 12:00 | 점심 | 12000 KRW | 소유자 | 전체'),context);
  assert.ok(command.type === 'expense.create');
  assert.deepEqual(command.input.splitIds,[f.ownerId,editor.memberId].sort());
  for (const text of ['경비 2026-11-01 12:00 | 점심 | 12000 KRW | viewer | 전체','경비 2026-11-01 12:00 | 점심 | 12000 KRW | 소유자 | 소유자, viewer']) {
    assert.throws(() => structuredExpenseCommand(parse(text),context),StructuredInputError);
  }
  await f.run(command);
  assert.ok((await f.get()).expenses[0]!.splitIds.every(id => id !== viewer.memberId));
});
