// Unit tests for tx-producer change tracking and the v2 event shape (no Kafka, no HTTP).
// Run:  npm test   (or: node --test tests/producer.test.js) from lab/services; needs no running services
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fingerprint, planPublish, applyPublished, loadState, saveState } = require('../changes');
const { toEvent } = require('../common');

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

test('event v2 shape: seq, money fields, null response code text, no full PAN', () => {
  const e = toEvent(row({ status: 'TERMINATED', response_code: null, auth_code: null }), { seq: 1 });
  assert.equal(e.event_version, 2);
  assert.equal(e.seq, 1);
  assert.equal(e.response_text, 'No host response');
  assert.equal(e.refunded_amount, 0);
  assert.equal(e.captured_amount, null);
  const u = toEvent(row({ status: 'CAPTURED' }), { seq: 3, eventType: 'card.transaction.updated', money: { captured_amount: 46, tip_amount: 6, refunded_amount: 10 } });
  assert.deepEqual([u.event_type, u.seq, u.amount, u.captured_amount, u.tip_amount, u.refunded_amount], ['card.transaction.updated', 3, 40, 46, 6, 10]);
  assert.doesNotMatch(JSON.stringify(u), /\d{13,19}/);
  assert.equal(toEvent(row({ response_code: 'Z3' })).response_text, 'Unable To Go Online');
});
