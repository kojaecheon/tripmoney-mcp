import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { IdentityError, type TripInput } from '../../core/contracts.js';
import type { ExpenseInput, LedgerCommand } from '../../core/ledger/contracts.js';
import { createAuthService } from '../../server/auth/service.js';
import { publicError } from '../../server/http/errors.js';
import { createIdentityService } from '../../server/identity/service.js';
import { createLedgerService } from '../../server/ledger/service.js';
import { createLocalAuthProvider } from '../../server/local/auth-provider.js';
import { createLocalAuthStore } from '../../server/local/auth-store.js';
import { buildIdentityRepository } from '../../server/local/identity-store.js';
import { buildLedgerRepository } from '../../server/local/ledger-store.js';
import { createTravelState } from '../../server/local/travel-state.js';

const day = '2026-11-01', client = '5'.repeat(64);
const balanceMessage = '참여 해제된 동행자의 정산 금액이 달라지는 변경입니다. 그 동행자가 초대를 다시 수락해 참여한 뒤 변경해 주세요.';
const partyMessage = '상대 동행자가 참여 해제되어 취소 요청을 확인할 수 없습니다. 그 동행자가 초대를 다시 수락해 참여한 뒤 요청해 주세요.';
type PaymentType = 'payment.confirm'|'payment.requestVoid'|'payment.confirmVoid'|'payment.withdrawVoid';

async function fixture(t: TestContext) {
  const now = () => Date.parse('2026-11-02T00:59:00Z');
  const store = createLocalAuthStore({now}), provider = createLocalAuthProvider({now});
  const authService = createAuthService({store,provider,kid:'local',keys:{local:randomBytes(32)},rateKey:randomBytes(32)});
  // The shared state is the lowest seam: it lets a test seed a trip saved before these rules existed.
  const shared = createTravelState({assertActor:actor => store.assertActor(actor),now});
  const {repository} = buildIdentityRepository(shared,now);
  t.after(() => { repository.close(); store.close(); provider.close(); });
  const identityService = createIdentityService({repository,inviteKeys:{local:randomBytes(32)},activeKid:'local',
    publicOrigin:'http://127.0.0.1:8125'});
  const ledgerRepository = buildLedgerRepository(shared);
  const ledgerService = createLedgerService({repository:ledgerRepository});
  const pgLike = createLedgerService({repository:ledgerRepository,voidWithdrawalEnabled:false});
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
  async function pay(type: PaymentType, paymentId: string, actor = owner, service = ledgerService) {
    const ledger = await get(actor), payment = ledger.settlement.payments.find(p => p.id === paymentId)!;
    return service.execute(actor,id,{type,id:paymentId,expectedPaymentRevision:payment.revision},ledger.revision,randomUUID());
  }
  async function add(name: string, role: 'editor'|'viewer' = 'editor') {
    const actor = await login(name);
    const invitation = await identityService.issueInvite(owner,id,role,(await get()).revision,randomUUID());
    const token = new URLSearchParams(new URL(invitation.value.url).hash.slice(1)).get('t')!;
    const {value:{member:{id:memberId}}} = await identityService.acceptInvite(actor,token,name,randomUUID(),client);
    return {actor,memberId,token};
  }
  const manage = async (memberId: string, role: 'editor'|'viewer', active: boolean) =>
    identityService.manageMember(owner,id,memberId,role,active,(await get()).revision,randomUUID());
  const deactivate = (memberId: string) => shared.write(owner,s => { s.members.get(memberId)!.active = false; });
  const expense: ExpenseInput = {itineraryId:null,title:'공통',occurredLocal:day+'T12:00',currency:'KRW',
    amount:'1000',payerId:ownerId,splitIds:[ownerId],refreshRate:false};
  const net = async (memberId: string) => (await get()).settlement.final.balances.find(b => b.memberId === memberId)?.netKrw;
  return {id,owner,ownerId,get,run,pay,add,manage,deactivate,expense,net,pgLike};
}
// Probe scenario: the departed member's balance is zero only because of an expense that someone may later change.
async function settledThenRemoved(t: TestContext) {
  const f = await fixture(t), d = await f.add('d');
  const expenseId = (await f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,d.memberId]}})).value.targetId!;
  const paymentId = (await f.run({type:'payment.report',toMemberId:f.ownerId,amountKrw:500},d.actor)).value.targetId!;
  await f.pay('payment.confirm',paymentId);
  await f.manage(d.memberId,'editor',false);
  return {...f,d,expenseId,paymentId};
}
const inactiveBalance = (error: unknown) => error instanceof IdentityError && error.code === 'validation' &&
  error.field === 'inactiveBalance' && error.message === balanceMessage;
const inactiveParty = (error: unknown) => error instanceof IdentityError && error.code === 'validation' &&
  error.field === 'inactiveParty' && error.message === partyMessage;

test('an expense change that would leave a departed member owing or owed is refused, and the trip still closes', async t => {
  const f = await settledThenRemoved(t);
  const before = await f.get();
  await assert.rejects(f.run({type:'expense.cancel',id:f.expenseId}),inactiveBalance);
  await assert.rejects(f.run({type:'expense.update',id:f.expenseId,input:{...f.expense,splitIds:[f.ownerId]}}),inactiveBalance);
  await assert.rejects(f.run({type:'expense.update',id:f.expenseId,
    input:{...f.expense,amount:'3000',splitIds:[f.ownerId,f.d.memberId]}}),inactiveBalance);
  const after = await f.get();
  assert.equal(after.revision,before.revision);
  assert.deepEqual(after.expenses,before.expenses);
  assert.equal(await f.net(f.d.memberId),0);
  await f.run({type:'settlement.finalize',date:null});
  assert.equal((await f.get()).settlement.canClose,true);
  await f.run({type:'settlement.close'});
  assert.ok((await f.get()).settlement.closure);
});

test('edits that leave the departed member balance as it was still save', async t => {
  const f = await settledThenRemoved(t);
  const split = [f.ownerId,f.d.memberId];
  await f.run({type:'expense.update',id:f.expenseId,input:{...f.expense,title:'저녁',splitIds:split}});
  await f.run({type:'expense.update',id:f.expenseId,input:{...f.expense,title:'저녁',occurredLocal:day+'T19:30',splitIds:split}});
  const saved = (await f.get()).expenses.find(row => row.id === f.expenseId)!;
  assert.equal(saved.title,'저녁');
  assert.equal(saved.occurredLocal,day+'T19:30');
  assert.deepEqual([...saved.splitIds].sort(),[...split].sort());
  assert.equal(await f.net(f.d.memberId),0);
  // Expenses that do not involve the departed member are untouched by the rule.
  const other = (await f.run({type:'expense.create',input:{...f.expense,amount:'700'}})).value.targetId!;
  await f.run({type:'expense.update',id:other,input:{...f.expense,amount:'900'}});
  await f.run({type:'expense.cancel',id:other});
});

test('a departed member balance saved before these rules can be repaired, but not moved to another non-zero value', async t => {
  const f = await fixture(t), d = await f.add('d');
  const expenseId = (await f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,d.memberId]}})).value.targetId!;
  await f.deactivate(d.memberId);
  assert.equal(await f.net(d.memberId),-500);
  await assert.rejects(f.run({type:'expense.update',id:expenseId,
    input:{...f.expense,amount:'3000',splitIds:[f.ownerId,d.memberId]}}),inactiveBalance);
  await f.run({type:'expense.update',id:expenseId,input:{...f.expense,title:'정리 전',splitIds:[f.ownerId,d.memberId]}});
  assert.equal(await f.net(d.memberId),-500);
  await f.run({type:'expense.update',id:expenseId,input:{...f.expense,splitIds:[f.ownerId]}});
  assert.equal(await f.net(d.memberId),0);
  await f.run({type:'settlement.finalize',date:null});
  assert.equal((await f.get()).settlement.canClose,true);
});

test('cancelling the only expense of a pre-rule departed member brings the balance to zero and is allowed', async t => {
  const f = await fixture(t), d = await f.add('d');
  const expenseId = (await f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,d.memberId]}})).value.targetId!;
  await f.deactivate(d.memberId);
  await f.run({type:'expense.cancel',id:expenseId});
  assert.equal(await f.net(d.memberId),0);
});

test('an active viewer is not covered by the departed member rule', async t => {
  const f = await fixture(t), v = await f.add('v');
  const expenseId = (await f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,v.memberId]}})).value.targetId!;
  const paymentId = (await f.run({type:'payment.report',toMemberId:f.ownerId,amountKrw:500},v.actor)).value.targetId!;
  await f.pay('payment.confirm',paymentId);
  await f.manage(v.memberId,'viewer',true);
  await f.run({type:'expense.update',id:expenseId,input:{...f.expense,amount:'3000',splitIds:[f.ownerId,v.memberId]}});
  assert.equal(await f.net(v.memberId),-1000);
  await f.run({type:'expense.cancel',id:expenseId});
  assert.equal(await f.net(v.memberId),500);
});

test('a void request on a confirmed payment is refused when the other party has left', async t => {
  const f = await settledThenRemoved(t);
  await assert.rejects(f.pay('payment.requestVoid',f.paymentId),inactiveParty);
  await assert.rejects(f.pay('payment.requestVoid',f.paymentId,f.owner,f.pgLike),inactiveParty);
  const payment = (await f.get()).settlement.payments.find(p => p.id === f.paymentId)!;
  assert.equal(payment.status,'confirmed');
  await f.run({type:'settlement.finalize',date:null});
  await f.run({type:'settlement.close'});
});

test('a void request with an active other party still works, and a sender still withdraws a reported payment', async t => {
  const f = await fixture(t), d = await f.add('d'), e = await f.add('e');
  await f.run({type:'expense.create',input:{...f.expense,splitIds:[f.ownerId,d.memberId]}});
  const confirmed = (await f.run({type:'payment.report',toMemberId:f.ownerId,amountKrw:500},d.actor)).value.targetId!;
  await f.pay('payment.confirm',confirmed);
  await f.pay('payment.requestVoid',confirmed);
  assert.equal((await f.get()).settlement.payments.find(p => p.id === confirmed)!.status,'void_requested');
  await f.pay('payment.confirmVoid',confirmed,d.actor);
  const reported = (await f.run({type:'payment.report',toMemberId:e.memberId,amountKrw:100})).value.targetId!;
  await f.pay('payment.requestVoid',reported);
  assert.equal((await f.get()).settlement.payments.find(p => p.id === reported)!.status,'voided');
});

test('the HTTP error carries the reason and the fixed sentence for both rules', async t => {
  const f = await settledThenRemoved(t);
  const cancel = await f.run({type:'expense.cancel',id:f.expenseId}).catch(error => error);
  assert.deepEqual(publicError(cancel).body.error,{code:'validation',message:balanceMessage,field:'inactiveBalance'});
  assert.equal(publicError(cancel).status,422);
  const request = await f.pay('payment.requestVoid',f.paymentId).catch(error => error);
  assert.deepEqual(publicError(request).body.error,{code:'validation',message:partyMessage,field:'inactiveParty'});
  const plain = publicError(new IdentityError('validation','x','amount'));
  assert.equal(plain.body.error.message,'입력 형식을 확인해 주세요.');
});
