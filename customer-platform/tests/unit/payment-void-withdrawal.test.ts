import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { ExpenseInput, LedgerCommand, LedgerDTO } from '../../core/ledger/contracts.js';
import { createAuthService } from '../../server/auth/service.js';
import { decodeTravelState, encodeTravelState } from '../../server/db/travel-state-codec.js';
import { createIdentityService } from '../../server/identity/service.js';
import { readLiveConfig } from '../../server/integration/config.js';
import { createPreparedRuntime } from '../../server/integration/runtime.js';
import { createLedgerService } from '../../server/ledger/service.js';
import { createLocalAuthProvider } from '../../server/local/auth-provider.js';
import { createLocalAuthStore } from '../../server/local/auth-store.js';
import { createLocalTravelRepositories } from '../../server/local/identity-store.js';
import type { LedgerApi } from '../../web/api.mjs';
import { createApi } from '../../web/api.mjs';

const day = '2026-11-01';
const client = '5'.repeat(64);
type PaymentType = 'payment.confirm'|'payment.requestVoid'|'payment.confirmVoid'|'payment.withdrawVoid';

async function fixture(t: TestContext) {
  const now = () => Date.parse('2026-11-02T00:59:00Z');
  const store = createLocalAuthStore({now}), provider = createLocalAuthProvider({now});
  const authService = createAuthService({store,provider,kid:'local',keys:{local:randomBytes(32)},rateKey:randomBytes(32)});
  const repositories = createLocalTravelRepositories({assertActor:actor => store.assertActor(actor),now});
  t.after(() => { repositories.close(); store.close(); provider.close(); });
  const identityService = createIdentityService({repository:repositories.identityRepository,
    inviteKeys:{local:randomBytes(32)},activeKid:'local',publicOrigin:'http://127.0.0.1:8125'});
  const ledgerService = createLedgerService({repository:repositories.ledgerRepository});
  const disabled = createLedgerService({repository:repositories.ledgerRepository,voidWithdrawalEnabled:false});
  async function login(name: string) {
    const {challengeToken} = await authService.requestCode(name+'@example.invalid',client);
    const {sessionToken} = await authService.verifyCode(challengeToken,'123456');
    return (await authService.authenticate(sessionToken)).actor;
  }
  const owner = await login('owner');
  const trip = {name:'여행',destination:'뉴욕',alias:'소유자',startDate:day,endDate:'2026-11-03',
    timeZone:'America/New_York',budgetKrw:10000,settlementMode:'daily' as const,dailyTime:'20:00'};
  const {value:{trip:{id},ownerMember:{id:ownerId}}} = await identityService.createTrip(owner,trip,randomUUID());
  const get = (actor = owner) => ledgerService.get(actor,id);
  const run = async (cmd: LedgerCommand, actor = owner) =>
    ledgerService.execute(actor,id,cmd,(await get(actor)).revision,randomUUID());
  const paymentOf = async (paymentId: string, actor = owner) =>
    (await get(actor)).settlement.payments.find(p => p.id === paymentId)!;
  async function changePayment(type: PaymentType, paymentId: string, actor = owner, service = ledgerService) {
    const ledger = await get(actor), payment = ledger.settlement.payments.find(p => p.id === paymentId);
    assert.ok(payment);
    return service.execute(actor,id,{type,id:paymentId,expectedPaymentRevision:payment.revision},ledger.revision,randomUUID());
  }
  async function add(name: string) {
    const actor = await login(name);
    const invitation = await identityService.issueInvite(owner,id,'editor',(await get()).revision,randomUUID());
    const token = new URLSearchParams(new URL(invitation.value.url).hash.slice(1)).get('t')!;
    const {value:{member:{id:memberId}}} = await identityService.acceptInvite(actor,token,name,randomUUID(),client);
    return {actor,memberId};
  }
  const manage = async (memberId: string, role: 'editor'|'viewer', active: boolean) =>
    identityService.manageMember(owner,id,memberId,role,active,(await get()).revision,randomUUID());
  const expense: ExpenseInput = {itineraryId:null,title:'공통',occurredLocal:day+'T01:59',currency:'KRW',
    amount:'1000',payerId:ownerId,splitIds:[ownerId],refreshRate:false};
  const editor = await add('editor');
  await run({type:'expense.create',input:{...expense,splitIds:[ownerId,editor.memberId]}});
  const paymentId = (await run({type:'payment.report',toMemberId:ownerId,amountKrw:500},editor.actor)).value.targetId!;
  await changePayment('payment.confirm',paymentId);
  return {id,owner,ownerId,editor,disabled,ledgerService,identityService,get,run,paymentOf,changePayment,add,manage,paymentId};
}
const balances = (ledger: LedgerDTO) => ({final:ledger.settlement.final,days:ledger.settlement.days});

test('the requester withdraws a void request and the payment is confirmed again without request fields', async t => {
  const f = await fixture(t);
  const confirmed = await f.paymentOf(f.paymentId);
  const before = await f.get();
  await f.changePayment('payment.requestVoid',f.paymentId);
  const requested = await f.paymentOf(f.paymentId);
  assert.equal(requested.status,'void_requested');
  const result = await f.changePayment('payment.withdrawVoid',f.paymentId);
  assert.equal(result.value.targetId,f.paymentId);
  const after = await f.get(), payment = after.settlement.payments[0]!;
  assert.deepEqual(payment,{...confirmed,revision:result.tripRevision,voidRequestedByMemberId:null,voidRequestedAt:null});
  assert.equal(payment.status,'confirmed');
  assert.deepEqual(balances(after),balances(before));
  assert.equal(after.settlement.final.balances.reduce((sum,b) => sum+b.netKrw,0),0);
  assert.deepEqual(after.history[0],{memberId:f.ownerId,action:'payment.withdrawVoid',targetId:f.paymentId,
    at:'2026-11-02T00:59:00.000Z',revision:result.tripRevision});
  assert.equal(Object.hasOwn(after.settlement,'canWithdrawVoid'),false);
  const trip = {...await f.identityService.getTrip(f.owner,f.id),ownerUserId:f.owner.userId};
  const member = {id:f.ownerId,tripId:f.id,userId:f.owner.userId,role:'owner',active:true};
  const ledger = {items:after.items,expenses:after.expenses,fx:after.fx,payments:after.settlement.payments,
    expenseRevision:0,confirmedPaymentRevision:0,snapshots:after.settlement.snapshots};
  const stored = {trips:[trip],members:[member],invites:[],receipts:[],
    audits:after.history.map(entry => ({...entry,tripId:f.id})),ledgers:[[f.id,ledger]]};
  assert.deepEqual(encodeTravelState(decodeTravelState(stored)),stored);
});

test('only the requester may withdraw; others are forbidden and other statuses conflict', async t => {
  const f = await fixture(t), third = await f.add('third');
  await assert.rejects(f.changePayment('payment.withdrawVoid',f.paymentId),{code:'conflict'});
  await f.changePayment('payment.requestVoid',f.paymentId,f.editor.actor);
  await assert.rejects(f.changePayment('payment.withdrawVoid',f.paymentId),{code:'forbidden'});
  await assert.rejects(f.changePayment('payment.withdrawVoid',f.paymentId,third.actor),{code:'forbidden'});
  assert.equal((await f.paymentOf(f.paymentId)).status,'void_requested');
  await f.changePayment('payment.withdrawVoid',f.paymentId,f.editor.actor);
  assert.equal((await f.paymentOf(f.paymentId)).status,'confirmed');
  await f.changePayment('payment.requestVoid',f.paymentId,f.editor.actor);
  await f.changePayment('payment.confirmVoid',f.paymentId);
  await assert.rejects(f.changePayment('payment.withdrawVoid',f.paymentId,f.editor.actor),{code:'conflict'});
  const reported = (await f.run({type:'payment.report',toMemberId:f.ownerId,amountKrw:10},f.editor.actor)).value.targetId!;
  await assert.rejects(f.changePayment('payment.withdrawVoid',reported,f.editor.actor),{code:'conflict'});
});

test('withdrawal resolves the void-request deadlock so the trip can be closed', async t => {
  const f = await fixture(t);
  await f.changePayment('payment.requestVoid',f.paymentId);
  // The other party can no longer be demoted while the request is open, and may simply never answer it.
  await assert.rejects(f.manage(f.editor.memberId,'viewer',true),{code:'conflict',reason:'settlement_pending'});
  await f.run({type:'settlement.finalize',date:null});
  assert.equal((await f.get()).settlement.canClose,false);
  await assert.rejects(f.run({type:'settlement.close'}),{code:'conflict'});
  await assert.rejects(f.changePayment('payment.confirmVoid',f.paymentId),{code:'forbidden'});
  await f.changePayment('payment.withdrawVoid',f.paymentId);
  const ready = await f.get();
  assert.deepEqual(ready.settlement.final.transfers,[]);
  assert.equal(ready.settlement.canClose,true);
  await f.run({type:'settlement.close'});
  assert.ok((await f.get()).settlement.closure);
});

test('withdrawal replays idempotently and rejects a stale payment revision', async t => {
  const f = await fixture(t);
  await f.changePayment('payment.requestVoid',f.paymentId);
  const ledger = await f.get(), requested = ledger.settlement.payments[0]!;
  const command = {type:'payment.withdrawVoid',id:f.paymentId,expectedPaymentRevision:requested.revision} as const;
  const operationId = randomUUID();
  const first = await f.ledgerService.execute(f.owner,f.id,command,ledger.revision,operationId);
  const replay = await f.ledgerService.execute(f.owner,f.id,command,ledger.revision,operationId);
  assert.equal(replay.replayed,true);
  assert.equal(replay.tripRevision,first.tripRevision);
  const after = await f.get();
  assert.equal(after.revision,first.tripRevision);
  assert.equal(after.history.filter(h => h.action === 'payment.withdrawVoid').length,1);
  await f.changePayment('payment.requestVoid',f.paymentId);
  await assert.rejects(f.ledgerService.execute(f.owner,f.id,command,(await f.get()).revision,randomUUID()),{code:'conflict'});
  assert.equal((await f.paymentOf(f.paymentId)).status,'void_requested');
});

test('withdrawal is refused after closure with the settlement lock', async t => {
  const f = await fixture(t);
  await f.changePayment('payment.requestVoid',f.paymentId);
  await f.changePayment('payment.withdrawVoid',f.paymentId);
  await f.run({type:'settlement.finalize',date:null});
  await f.run({type:'settlement.close'});
  const ledger = await f.get(), payment = ledger.settlement.payments[0]!;
  await assert.rejects(f.ledgerService.execute(f.owner,f.id,{type:'payment.withdrawVoid',id:f.paymentId,
    expectedPaymentRevision:payment.revision},ledger.revision,randomUUID()),{code:'validation',field:'settlementLocked'});
  assert.deepEqual(await f.get(),ledger);
});

test('request then withdraw leaves balances, daily results and the confirmed-payment marker unchanged', async t => {
  const f = await fixture(t);
  await f.run({type:'settlement.finalize',date:day});
  const marker = (await f.get()).settlement.snapshots[0]!.confirmedPaymentRevision;
  await f.run({type:'settlement.reopen',date:day});
  const before = await f.get();
  await f.changePayment('payment.requestVoid',f.paymentId);
  await f.changePayment('payment.withdrawVoid',f.paymentId);
  const after = await f.get();
  assert.deepEqual(balances(after),balances(before));
  await f.run({type:'settlement.finalize',date:day});
  assert.equal((await f.get()).settlement.snapshots.at(-1)!.confirmedPaymentRevision,marker);
});

test('a disabled withdrawal capability rejects the command and reports canWithdrawVoid false', async t => {
  const f = await fixture(t);
  await f.changePayment('payment.requestVoid',f.paymentId);
  const before = await f.get();
  await assert.rejects(f.changePayment('payment.withdrawVoid',f.paymentId,f.owner,f.disabled),
    {code:'unavailable',message:'지급 취소 요청 철회는 로컬 체험에서 사용할 수 있습니다.'});
  assert.deepEqual(await f.get(),before);
  const reported = await f.disabled.get(f.owner,f.id);
  assert.equal(reported.settlement.canWithdrawVoid,false);
  assert.deepEqual({...reported,settlement:{...reported.settlement,canWithdrawVoid:undefined}},
    {...before,settlement:{...before.settlement,canWithdrawVoid:undefined}});
});

const project = 'agddopryfqsyfshoowgk';
const encoded = (n: number) => Buffer.alloc(32,n).toString('base64url');
const liveEnv = () => ({CUSTOMER_PUBLIC_ORIGIN:'https://tripmoney.example.invalid',
  CUSTOMER_DB_TEST_URL:`postgresql://customer_app_login:fixture@db.${project}.supabase.co:5432/postgres`,
  CUSTOMER_DB_AUTH_URL:`postgresql://customer_auth_login:fixture@db.${project}.supabase.co:5432/postgres`,
  CUSTOMER_SUPABASE_URL:`https://${project}.supabase.co`,CUSTOMER_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture',
  CUSTOMER_AUTH_KEYS:JSON.stringify({active:encoded(1)}),CUSTOMER_AUTH_ACTIVE_KID:'active',
  CUSTOMER_INVITE_KEYS:JSON.stringify({active:encoded(2)}),CUSTOMER_INVITE_ACTIVE_KID:'active',
  CUSTOMER_AUTH_RATE_KEY:encoded(3),CUSTOMER_HTTP_CLIENT_KEY:encoded(4),CUSTOMER_LIVE_MAIL_APPROVED:'true'});

test('the prepared database runtime keeps void withdrawal disabled', async () => {
  const store = createLocalAuthStore(), provider = createLocalAuthProvider();
  const repositories = createLocalTravelRepositories({assertActor:actor => store.assertActor(actor)});
  const runtime = createPreparedRuntime(readLiveConfig(liveEnv()),{authStore:store,authProvider:provider,repositories,
    dispose:async () => { store.close(); provider.close(); }},
    {mailDeliveryApproved:true,mailRecipient:'owner@example.invalid',mailPermit:{consume() {}}});
  const challenge = await runtime.authService.requestCode('owner@example.invalid','a'.repeat(64));
  const login = await runtime.authService.verifyCode(challenge.challengeToken,'123456');
  const {actor} = await runtime.authService.authenticate(login.sessionToken);
  const created = await runtime.identityService.createTrip(actor,{name:'연결 준비',destination:'방콕',startDate:'2026-11-08',
    endDate:'2026-11-09',timeZone:'Asia/Bangkok',budgetKrw:100000,alias:'소유자',settlementMode:'daily',dailyTime:'20:00'},randomUUID());
  const tripId = created.value.trip.id;
  assert.equal((await runtime.ledgerService.get(actor,tripId)).settlement.canWithdrawVoid,false);
  await assert.rejects(runtime.ledgerService.execute(actor,tripId,{type:'payment.withdrawVoid',id:randomUUID(),
    expectedPaymentRevision:1},created.tripRevision,randomUUID()),{code:'unavailable'});
  await runtime.close();
});

const tripId = '10000000-0000-4000-8000-000000000001';
const account = '20000000-0000-4000-8000-000000000001';
const meId = '30000000-0000-4000-8000-000000000001';
const otherId = '30000000-0000-4000-8000-000000000002';
const paymentId = '60000000-0000-4000-8000-000000000003';
const at = '2026-11-05T00:00:00.000Z';
const result = {spentKrw:0,balances:[],transfers:[]};
const voidRequested = (requester: string) => ({id:paymentId,fromMemberId:otherId,toMemberId:meId,amountKrw:5000,revision:5,
  status:'void_requested' as const,reportedAt:at,confirmedAt:at,confirmedDate:'2026-11-05',
  voidRequestedByMemberId:requester,voidRequestedAt:at,voidedAt:null,voidedByMemberId:null});
function webLedger(requester: string, canWithdrawVoid?: boolean): LedgerDTO {
  return {tripId,revision:5,role:'editor',startDate:'2026-11-05',endDate:'2026-11-06',timeZone:'Asia/Bangkok',
    budgetKrw:100_000,fx:{rateMilli:38600,source:'demo'},
    members:[{id:meId,tripId,alias:'지수',role:'owner',active:true,isMe:true},
      {id:otherId,tripId,alias:'현우',role:'editor',active:true,isMe:false}],
    items:[],expenses:[],history:[],
    summary:{allocatedKrw:0,spentKrw:0,remainingKrw:100_000,unassignedKrw:0,byItem:[],byDate:[],byMember:[]},
    settlement:{mode:'end_of_trip',today:'2026-11-05',dailyTime:'20:00',due:false,closure:null,canClose:false,
      ...(canWithdrawVoid === undefined ? {} : {canWithdrawVoid}),
      days:[{date:'2026-11-05',spentKrw:0,current:result},{date:'2026-11-06',spentKrw:0,current:result}],
      final:result,snapshots:[],payments:[voidRequested(requester)]}};
}
const trip = {id:tripId,name:'방콕 여행',destination:'방콕',startDate:'2026-11-05',endDate:'2026-11-06',
  timeZone:'Asia/Bangkok',budgetKrw:100_000,settlementMode:'end_of_trip' as const,dailyTime:'20:00',revision:5,
  status:'active' as const,createdAt:at,ownerMemberId:meId,role:'owner' as const,memberCount:2};
const change = {value:{targetId:paymentId},tripRevision:6,replayed:false};

test('the web client offers withdrawal only to the requester and only while the capability is on', async () => {
  const formsPath = '../../web/ledger/forms.mjs';
  const {paymentAction, actionLabels} = await import(formsPath);
  assert.equal(paymentAction(webLedger(meId),voidRequested(meId)),'payment.withdrawVoid');
  assert.equal(paymentAction(webLedger(meId,true),voidRequested(meId)),'payment.withdrawVoid');
  assert.equal(paymentAction(webLedger(meId,false),voidRequested(meId)),null);
  assert.equal(paymentAction(webLedger(otherId),voidRequested(otherId)),'payment.confirmVoid');
  assert.equal(paymentAction(webLedger(otherId,false),voidRequested(otherId)),'payment.confirmVoid');
  assert.equal(actionLabels['payment.withdrawVoid'],'지급 취소 요청 철회');
});

test('the web controller sends the withdrawal command with the payment version the requester saw', async t => {
  const {createLedgerController} = await import('../../web/ledger/controller.mjs');
  let current = webLedger(meId);
  const sent: unknown[] = [];
  const api: LedgerApi = {me:async () => ({me:{userId:account,email:'fixture@example.invalid',expiresAt:at}}),
    getLedger:async () => current,executeLedger:async (...args) => { sent.push(args[1]); return change; }};
  const c = createLedgerController(api,{});
  t.after(() => c.destroy());
  await c.setContext(account,trip);
  assert.equal(await c.changePayment('payment.confirmVoid',paymentId,5),false);
  assert.equal(await c.changePayment('payment.withdrawVoid',paymentId,4),false);
  assert.equal(await c.changePayment('payment.withdrawVoid',paymentId,5),true);
  current = {...webLedger(meId,false),revision:6};
  await c.refresh();
  assert.equal(await c.changePayment('payment.withdrawVoid',paymentId,5),false);
  assert.deepEqual(sent,[{type:'payment.withdrawVoid',id:paymentId,expectedPaymentRevision:5}]);
});

test('the payment row shows the withdrawal action label for the requester and hides it when disabled', async t => {
  const settlementPath = '../../web/ledger/settlement-view.mjs';
  const {mountSettlement} = await import(settlementPath);
  const {createLedgerController} = await import('../../web/ledger/controller.mjs');
  let current = webLedger(meId);
  const c = createLedgerController({me:async () => ({me:{userId:account,email:'fixture@example.invalid',expiresAt:at}}),
    getLedger:async () => current,executeLedger:async () => change},{});
  t.after(() => c.destroy());
  await c.setContext(account,trip);
  const refs = fakeRefs();
  const render = mountSettlement(refs.proxy,c,{on() {}});
  render(c.state);
  const row = () => refs.get('ledger-payments-history').children[0]!;
  const control = () => row().children[2]!;
  assert.equal(control().hidden,false);
  assert.equal(control().textContent,'취소 요청 철회');
  assert.equal(control().dataset.ledgerAction,'payment.withdrawVoid');
  current = {...webLedger(meId,false),revision:6};
  await c.refresh();
  render(c.state);
  assert.equal(control().hidden,true);
  current = {...webLedger(otherId),revision:7};
  await c.refresh();
  render(c.state);
  assert.equal(control().hidden,false);
  assert.equal(control().dataset.ledgerAction,'payment.confirmVoid');
});

test('the ledger client accepts canWithdrawVoid only as an optional boolean', async () => {
  let value: unknown = webLedger(meId,false).settlement;
  const api = createApi(async () => new Response(JSON.stringify({ledger:{...webLedger(meId),settlement:value}})));
  assert.equal((await api.getLedger(tripId,account)).settlement?.canWithdrawVoid,false);
  value = webLedger(meId).settlement;
  assert.equal(Object.hasOwn((await api.getLedger(tripId,account)).settlement!,'canWithdrawVoid'),false);
  value = webLedger(meId,true).settlement;
  assert.equal((await api.getLedger(tripId,account)).settlement?.canWithdrawVoid,true);
  for (const bad of ['false',0,null,1]) {
    value = {...webLedger(meId).settlement,canWithdrawVoid:bad};
    await assert.rejects(api.getLedger(tripId,account),{code:'invalid_response'});
  }
});

function fakeRefs() {
  const doc = {body:{} as object,activeElement:null as object | null,createElement:(tag: string) => new Node(tag)};
  class Node {
    ownerDocument = doc; children: Node[] = []; dataset: Record<string,string> = {}; parent: Node | null = null;
    isConnected = true; disabled = false; hidden = false; textContent = ''; value = ''; tabIndex = 0;
    constructor(readonly tagName: string) {}
    get firstElementChild() { return this.children[0]; }
    get lastElementChild() { return this.children.at(-1); }
    setAttribute() {}
    append(...nodes: Node[]) { for (const node of nodes) this.insertBefore(node,null); }
    contains(node: object): boolean { return node === this || this.children.some(child => child.contains(node)); }
    closest(): Node | null { return null; }
    focus() { doc.activeElement = this; }
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this),1); this.parent = null; }
    insertBefore(node: Node, before: Node | null) {
      node.remove();
      this.children.splice(before ? this.children.indexOf(before) : this.children.length,0,node);
      node.parent = this;
    }
    addEventListener() {}
  }
  const controls = new Map<string,Node>();
  const get = (key: string) => {
    if (!controls.has(key)) controls.set(key,new Node(''));
    return controls.get(key)!;
  };
  return {get,proxy:new Proxy({},{get:(_,key: string) => get(key)})};
}
