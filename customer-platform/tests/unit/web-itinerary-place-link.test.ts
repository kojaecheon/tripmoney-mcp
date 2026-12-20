import assert from 'node:assert/strict';
import test from 'node:test';

const formsPath = '../../web/ledger/forms.mjs';
const itineraryPath = '../../web/ledger/itinerary-view.mjs';
const memberId = '30000000-0000-4000-8000-000000000001';
const at = '2026-11-05T00:00:00.000Z';
const day = '2026-11-05';
const placeId = 'ChIJC3Cf2PuLGGAROO00ukl8JwA';

function parts(link: string) {
  const url = new URL(link);
  return {target: url.origin + url.pathname, params: [...url.searchParams]};
}

// Each assertion protects what leaves the browser when a traveller opens a place in Google Maps.
test('a place memo becomes a key-less Google Maps search link', async () => {
  const {placeMapLink} = await import(formsPath);
  assert.deepEqual(parts(placeMapLink({place: '  부산 국제시장 & 카페 #1? a+b  '})), {
    target: 'https://www.google.com/maps/search/',
    params: [['api', '1'], ['query', '부산 국제시장 & 카페 #1? a+b']],
  });
  assert.deepEqual(parts(placeMapLink({place: '시장', placeRef: {provider: 'demo', placeId: 'demo-1'}})).params,
    [['api', '1'], ['query', '시장']]);
  assert.deepEqual(parts(placeMapLink({place: '시장', placeRef: null})).params, [['api', '1'], ['query', '시장']]);
});

test('a stored Google place opens that exact place', async () => {
  const {placeMapLink} = await import(formsPath);
  assert.deepEqual(parts(placeMapLink({place: '도쿄역', placeRef: {provider: 'google', placeId}})), {
    target: 'https://www.google.com/maps/search/',
    params: [['api', '1'], ['query', '도쿄역'], ['query_place_id', placeId]],
  });
});

test('no link is offered without a usable place memo', async () => {
  const {placeMapLink} = await import(formsPath);
  for (const row of [undefined, null, {}, {place: ''}, {place: '   '}, {place: 123}, {place: null},
    {place: '', placeRef: {provider: 'google', placeId}}]) {
    assert.equal(placeMapLink(row), null);
  }
});

test('the link stays within the 2,048 character limit of Google Maps URLs', async () => {
  const {placeMapLink} = await import(formsPath);
  const long = '가'.repeat(200);
  const trimmed = placeMapLink({place: long, placeRef: {provider: 'google', placeId: 'x'.repeat(256)}});
  assert.ok(trimmed.length <= 2048);
  assert.deepEqual(parts(trimmed).params, [['api', '1'], ['query', long]]);
  assert.equal(placeMapLink({place: '😀'.repeat(200)}), null);
});

function itineraryDom() {
  const doc = {body: {} as object, activeElement: null as object | null, createElement: (tag: string) => new Node(tag)};
  class Node {
    [key: string]: any;
    ownerDocument = doc;
    children: Node[] = [];
    dataset: Record<string, string> = {};
    attributes: Record<string, string> = {};
    parent: Node | null = null;
    isConnected = true;
    disabled = false;
    hidden = false;
    textContent = '';
    value = '';
    constructor(readonly tagName: string) {}
    setAttribute(name: string, value: string) {this.attributes[name] = value;}
    removeAttribute(name: string) {delete this.attributes[name]; if (name === 'href') delete this.href;}
    append(...nodes: Node[]) {for (const node of nodes) this.insertBefore(node, null);}
    contains(node: object): boolean {return node === this || this.children.some(child => child.contains(node));}
    closest(): Node | null {return null;}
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
  const refs: Record<string, Node> = new Proxy({}, {get: (_, key: string) => {
    if (!controls.has(key)) controls.set(key, new Node(''));
    return controls.get(key);
  }});
  return {doc, refs};
}

const row = (id: string, extra: object = {}) => ({
  id, date: day, startTime: '', endTime: '', title: '시장', place: '', budgetKrw: 60_000, status: 'active', order: 0,
  createdAt: at, updatedAt: at, updatedByMemberId: memberId, ...extra,
});

async function mount(items: object[], canEdit = true) {
  const {mountItinerary} = await import(itineraryPath);
  const {blankSchedule} = await import(formsPath);
  const {refs} = itineraryDom();
  const render = mountItinerary(refs, {}, {on() {}, focus() {}, run: async () => {}, confirm() {}});
  const state = (rows: object[], edit = canEdit) => ({
    ledger: {startDate: day, endDate: day, items: rows, summary: {byDate: [], byItem: []},
      members: [{id: memberId, alias: '지수', active: true}], settlement: {closure: null}},
    day, canEdit: edit, busy: null, scheduleId: null, scheduleDraft: blankSchedule(day), error: null,
    pendingKind: null, conflict: null,
  });
  render(state(items));
  return {refs, render, state};
}

test('an itinerary row with a place memo offers an explained new-window map link', async () => {
  const {placeMapLink} = await import(formsPath);
  const first = row('40000000-0000-4000-8000-000000000001', {place: '부산 국제시장'});
  const {refs, render, state} = await mount([first]);
  const li = refs['ledger-schedule-list']!.children[0]!;
  assert.equal(li.mapLine.hidden, false);
  assert.equal(li.map.href, placeMapLink(first));
  assert.equal(li.map.target, '_blank');
  assert.equal(li.map.rel, 'noopener noreferrer');
  assert.equal(li.map.textContent, 'Google 지도에서 장소 검색 (새 창)');
  assert.equal(li.map.attributes['aria-label'], '시장 일정 장소를 Google 지도에서 검색 (새 창)');
  assert.equal(li.map.attributes['aria-describedby'], 'ledger-place-link-help');
  assert.equal(refs['ledger-place-link-help']!.hidden, false);
  assert.ok(li.children.indexOf(li.mapLine) > li.children.indexOf(li.meta));

  const exact = {...first, placeRef: {provider: 'google', placeId}};
  render(state([exact]));
  assert.equal(li.map.href, placeMapLink(exact));
  assert.equal(li.map.textContent, 'Google 지도에서 장소 열기 (새 창)');
  assert.equal(li.map.attributes['aria-label'], '시장 일정 장소를 Google 지도에서 열기 (새 창)');

  render(state([{...first, place: ''}]));
  assert.equal(li.mapLine.hidden, true);
  assert.equal(li.map.href, undefined);
  assert.equal(refs['ledger-place-link-help']!.hidden, true);
});

test('a viewer can open the map link while edit controls stay hidden', async () => {
  const {refs} = await mount([row('40000000-0000-4000-8000-000000000001', {place: '용두산공원'})], false);
  const li = refs['ledger-schedule-list']!.children[0]!;
  assert.equal(li.controls.hidden, true);
  assert.equal(li.mapLine.hidden, false);
});

test('cancelled itinerary rows carry no map link and do not show the explanation', async () => {
  const {refs} = await mount([row('40000000-0000-4000-8000-000000000001', {place: '국제시장', status: 'cancelled'})]);
  const li = refs['ledger-schedule-cancelled-list']!.children[0]!;
  assert.equal(li.map, undefined);
  assert.equal(refs['ledger-place-link-help']!.hidden, true);
});
