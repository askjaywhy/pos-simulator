// Unit tests for tx-producer change tracking, settlement (event v3) and the event shapes (no Kafka broker, no HTTP).
// Run:  npm test   (or: node --test tests/producer.test.js) from lab/services; needs no running services
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fingerprint, settlementIndex, planPublish, applyPublished, loadState, loadBatches, saveState } = require('../changes');
const { toEvent, toSettlementEvent } = require('../common');

const row = (o) => ({ id: 't1', timestamp: '2026-12-09 15:00:00', card_number_masked: '•••• 1111', card_brand: 'VISA',
  amount: 40, currency: 'USD', merchant_id: 'M1', status: 'APPROVED', response_code: '00', auth_code: 'AUTHABC123',
  iso8583_message: { mti: '0100' }, ...o });

test('first sight publishes seq 1 as card.transaction', () => {
  const plan = planPublish([row()], new Map());
  assert.equal(plan.length, 1);
  assert.equal(plan[0].seq, 1);
  assert.equal(plan[0].eventType, 'card.transaction');
});

test('nothing changes -> nothing published', () => {
  const state = applyPublished(new Map(), planPublish([row()], new Map()));
  assert.deepEqual(planPublish([row()], state), []);
});

test('status change (reversal) publishes seq 2 as card.transaction.updated', () => {
  const state = applyPublished(new Map(), planPublish([row()], new Map()));
  const plan = planPublish([row({ status: 'REVERSED' })], state);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].seq, 2);
  assert.equal(plan[0].eventType, 'card.transaction.updated');
});

test('refund (status unchanged) publishes an update; same refund total again does not', () => {
  const state = applyPublished(new Map(), planPublish([row()], new Map()));
  const m = new Map([['t1', { refunded_amount: 10 }]]);
  const plan = planPublish([row()], state, m);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].money.refunded_amount, 10);
  applyPublished(state, plan);
  assert.deepEqual(planPublish([row()], state, m), []);
});

test('capture: captured amount is remembered so later polls needn\'t fetch it again', () => {
  const state = applyPublished(new Map(), planPublish([row({ status: 'AUTHORIZED' })], new Map()));
  const cap = planPublish([row({ status: 'CAPTURED' })], state, new Map([['t1', { captured_amount: 46, tip_amount: 6, refunded_amount: 0 }]]));
  assert.equal(cap[0].seq, 2);
  applyPublished(state, cap);
  // next poll: only the refund total is looked up; captured/tip come from state
  assert.deepEqual(planPublish([row({ status: 'CAPTURED' })], state, new Map([['t1', { refunded_amount: 0 }]])), []);
  const refund = planPublish([row({ status: 'CAPTURED' })], state, new Map([['t1', { refunded_amount: 10 }]]));
  assert.equal(refund[0].seq, 3);
  assert.equal(refund[0].money.captured_amount, 46);
  assert.equal(refund[0].money.tip_amount, 6);
});

test('fingerprint treats 10 and "10.00" the same', () => {
  assert.equal(fingerprint(row(), { refunded_amount: 10 }), fingerprint(row(), { refunded_amount: '10.00' }));
});

test('state file round trip, atomic write, and pruning keeps the newest ids', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-state-'));
  const file = path.join(dir, 'sub', 'state.json');
  const rows = Array.from({ length: 5 }, (_, i) => row({ id: `id${i}` }));
  const state = applyPublished(new Map(), planPublish(rows, new Map()), 3);
  assert.deepEqual([...state.keys()], ['id2', 'id3', 'id4']);
  saveState(file, state);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
  const loaded = loadState(file);
  assert.deepEqual([...loaded.entries()], [...state.entries()]);
  // a restart with the loaded state republishes nothing (lab test D5)
  assert.deepEqual(planPublish(rows.slice(2), loaded), []);
});

test('missing or corrupt state file -> empty state, no crash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-state-'));
  assert.equal(loadState(path.join(dir, 'nope.json')).size, 0);
  fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
  assert.equal(loadState(path.join(dir, 'bad.json')).size, 0);
});

test('event v3 shape: seq, money fields, null response code text, no full PAN', () => {
  const e = toEvent(row({ status: 'TERMINATED', response_code: null, auth_code: null }), { seq: 1 });
  assert.equal(e.event_version, 3);
  assert.deepEqual([e.batch_id, e.batch_no, e.settled_at, e.refunds_settled_amount], [null, null, null, 0]);
  assert.equal(e.seq, 1);
  assert.equal(e.response_text, 'No host response');
  assert.equal(e.refunded_amount, 0);
  assert.equal(e.captured_amount, null);
  const u = toEvent(row({ status: 'CAPTURED' }), { seq: 3, eventType: 'card.transaction.updated', money: { captured_amount: 46, tip_amount: 6, refunded_amount: 10 } });
  assert.deepEqual([u.event_type, u.seq, u.amount, u.captured_amount, u.tip_amount, u.refunded_amount], ['card.transaction.updated', 3, 40, 46, 6, 10]);
  assert.doesNotMatch(JSON.stringify(u), /\d{13,19}/);
  assert.equal(toEvent(row({ response_code: 'Z3' })).response_text, 'Unable To Go Online');
});

// ---- Settlement (event v3) ----

const batch = (o) => ({ batch_id: 'b1', batch_no: 1, merchant_id: 'M1', terminal_id: 'TERM0001', status: 'CLOSED',
  closed_at: '2026-12-12T05:00:00.000Z', item_count: 2,
  currency_totals: [{ currency: 'USD', sale_count: 1, sale_amount: 40, refund_count: 1, refund_amount: 3, net_amount: 37 }],
  items: [
    { item_type: 'sale', ref_id: 't1', transaction_id: 't1', card_brand: 'VISA', currency: 'USD', amount_minor: 4000, amount: 40, item_time: '2026-12-09 15:00:00' },
    { item_type: 'refund', ref_id: 'r1', transaction_id: 't1', card_brand: 'VISA', currency: 'USD', amount_minor: 300, amount: 3, item_time: '2026-12-09T15:05:00.000Z' },
  ], ...o });

test('settlementIndex: sale item sets the batch, refund items add up per transaction', () => {
  const idx = settlementIndex([batch(), batch({ batch_id: 'b2', batch_no: 2, items: [
    { item_type: 'refund', ref_id: 'r2', transaction_id: 't1', amount: 0.1 },
    { item_type: 'refund', ref_id: 'r3', transaction_id: 't1', amount: 0.2 },
  ] })]);
  assert.deepEqual(idx.get('t1'), { batch_id: 'b1', batch_no: 1, settled_at: '2026-12-12T05:00:00.000Z', refunds_settled_inc: 3.3 });
});

test('an unsettled transaction keeps its v2 fingerprint (upgrading republishes nothing)', () => {
  assert.equal(fingerprint(row(), { refunded_amount: 3 }), 'APPROVED||3.00');
  assert.equal(fingerprint(row(), { refunded_amount: 3 }, { batch_id: null, refunds_settled_amount: 0 }), 'APPROVED||3.00');
  const v2State = new Map([['t1', { seq: 2, fp: 'APPROVED||3.00', captured_amount: null, tip_amount: null }]]);
  assert.deepEqual(planPublish([row()], v2State, new Map([['t1', { refunded_amount: 3 }]])), []);
});

test('settlement publishes a new version with the batch; later polls remember it', () => {
  const m = new Map([['t1', { refunded_amount: 3 }]]);
  const state = applyPublished(new Map(), planPublish([row()], new Map(), m));
  const plan = planPublish([row()], state, m, settlementIndex([batch()]));
  assert.equal(plan.length, 1);
  assert.equal(plan[0].seq, 2);
  assert.equal(plan[0].eventType, 'card.transaction.updated');
  assert.deepEqual(plan[0].settle, { batch_id: 'b1', batch_no: 1, settled_at: '2026-12-12T05:00:00.000Z', refunds_settled_amount: 3 });
  applyPublished(state, plan);
  assert.deepEqual(planPublish([row()], state, m), []);
  const e = toEvent(plan[0].row, { seq: 2, eventType: plan[0].eventType, money: plan[0].money, settle: plan[0].settle });
  assert.deepEqual([e.batch_id, e.batch_no, e.refunds_settled_amount], ['b1', 1, 3]);
});

test('a refund settled in a later batch adds to refunds_settled_amount; the sale keeps batch 1', () => {
  const m = new Map([['t1', { refunded_amount: 3 }]]);
  const state = applyPublished(new Map(), planPublish([row()], new Map(), m, settlementIndex([batch()])));
  const m2 = new Map([['t1', { refunded_amount: 4 }]]);
  const plan = planPublish([row()], state, m2, settlementIndex([batch({ batch_id: 'b2', batch_no: 2, items: [
    { item_type: 'refund', ref_id: 'r9', transaction_id: 't1', amount: 1 }] })]));
  assert.equal(plan.length, 1);
  assert.deepEqual([plan[0].settle.batch_id, plan[0].settle.batch_no, plan[0].settle.refunds_settled_amount], ['b1', 1, 4]);
});

test('published batch ids survive a restart; a pre-v3 state file loads with none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-state-'));
  const file = path.join(dir, 'state.json');
  const state = applyPublished(new Map(), planPublish([row()], new Map(), new Map(), settlementIndex([batch()])));
  saveState(file, state, new Set(['b1', 'b2']));
  assert.deepEqual([...loadBatches(file)], ['b1', 'b2']);
  assert.deepEqual([...loadState(file).entries()], [...state.entries()]);
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [['t1', { seq: 1, fp: 'APPROVED||0.00' }]] }));
  assert.equal(loadBatches(file).size, 0);
  assert.equal(loadState(file).size, 1);
});

test('settlement event shape: v3, merchant totals, items in major units, ISO times, no full PAN', () => {
  const e = toSettlementEvent(batch());
  assert.deepEqual([e.event_type, e.event_version, e.batch_id, e.batch_no, e.merchant_id, e.item_count],
    ['settlement.batch.closed', 3, 'b1', 1, 'M1', 2]);
  assert.equal(e.event_time, e.closed_at);
  assert.deepEqual(e.items.map((i) => [i.item_type, i.amount, i.item_time]),
    [['sale', 40, '2026-12-09T15:00:00Z'], ['refund', 3, '2026-12-09T15:05:00.000Z']]);
  assert.doesNotMatch(JSON.stringify(e), /\d{13,19}/);
});

test('pollOnce: a closed batch is published once to pos.settlements, with the v3 update of what it settled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-poll-'));
  process.env.STATE_FILE = path.join(dir, 'state.json');
  process.env.KAFKAJS_NO_PARTITIONER_WARNING = '1';
  delete require.cache[require.resolve('../producer')];
  const prod = require('../producer');
  let settled = false;
  const sim = {
    '/transactions/history': () => ({ transactions: [row({ timestamp: '2026-12-09 15:00:00' })] }),
    '/transactions/t1/refunds': () => ({ total_refunded: 0 }),
    '/batches': () => ({ batches: settled ? [{ batch_id: 'b1', status: 'CLOSED', closed_at: '2026-12-12T05:00:00.000Z' }] : [] }),
    '/batches/b1': () => batch({ item_count: 1, items: [batch().items[0]] }),
  };
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const p = String(url).replace(/^.*\/api/, '');
    const body = sim[p] ? sim[p]() : null;
    return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
  };
  const sent = [];
  prod.producer.sendBatch = async ({ topicMessages }) => { sent.push(topicMessages); };
  try {
    await prod.pollOnce();
    assert.deepEqual(sent[0].map((t) => [t.topic, t.messages.length]), [['pos.transactions', 1]]);
    settled = true;
    await prod.pollOnce();
    assert.deepEqual(sent[1].map((t) => t.topic), ['pos.settlements', 'pos.transactions']);
    const be = JSON.parse(sent[1][0].messages[0].value);
    assert.deepEqual([be.event_type, be.batch_id, sent[1][0].messages[0].key], ['settlement.batch.closed', 'b1', 'M1']);
    const te = JSON.parse(sent[1][1].messages[0].value);
    assert.deepEqual([te.seq, te.event_type, te.batch_id, te.batch_no], [2, 'card.transaction.updated', 'b1', 1]);
    await prod.pollOnce();
    assert.equal(sent.length, 2, 'nothing new: the batch and the update are not republished');
    assert.deepEqual([...loadBatches(process.env.STATE_FILE)], ['b1']);
  } finally {
    global.fetch = realFetch;
  }
});

test('incremental authorization: a raised tab amount publishes seq 2 with the new amount, once', () => {
  const tab = (amount) => row({ status: 'AUTHORIZED', amount });
  const state = applyPublished(new Map(), planPublish([tab(40)], new Map()));
  assert.equal(state.get('t1').first_amount, 40);
  assert.equal(state.get('t1').fp, 'AUTHORIZED||0.00', 'an unincremented tab keeps its v2 fingerprint');
  const plan = planPublish([tab(48)], state);
  assert.equal(plan.length, 1);
  assert.deepEqual([plan[0].seq, plan[0].eventType, toEvent(plan[0].row, plan[0]).amount], [2, 'card.transaction.updated', 48]);
  applyPublished(state, plan);
  assert.equal(state.get('t1').first_amount, 40, 'the first amount is carried forward');
  assert.deepEqual(planPublish([tab(48)], state), []);
  assert.equal(planPublish([tab(55)], state)[0].seq, 3);
});

test('incremental authorization: a state entry from before first_amount republishes nothing on upgrade', () => {
  const old = new Map([['t1', { seq: 1, fp: 'AUTHORIZED||0.00', captured_amount: null, tip_amount: null }]]);
  assert.deepEqual(planPublish([row({ status: 'AUTHORIZED', amount: 48 })], old), []);
  assert.equal(fingerprint(row({ amount: 48 }), {}, {}, 48), 'APPROVED||0.00');
  assert.equal(fingerprint(row({ amount: 48 }), {}, {}, 40), 'APPROVED||0.00|amt:48.00');
});
