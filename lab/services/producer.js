// tx-producer: polls the POS simulator and publishes transactions to Kafka.
//
// The simulator is not modified. It keeps transactions in memory, so this service
// watches GET /api/transactions/history (latest 50). A transaction is published when it
// first appears (seq 1, event_type card.transaction) and again whenever it changes
// (seq + 1, event_type card.transaction.updated): status (REVERSED, CAPTURED, fault
// statuses), captured amount / tip (pre-auth capture) or refunded total. See changes.js.
//
// Message key = masked card, so every version of a transaction (and every transaction for
// one card) lands on one partition in order (velocity rules and the sinks rely on that).
//
// Settlement (event v3): each poll also reads GET /api/batches. A closed batch not published
// yet is fetched with its items and published once to pos.settlements (key = merchant,
// event_type settlement.batch.closed). Its items also update the transactions they settle:
// batch_id / batch_no / settled_at for the sale or capture, refunds_settled_amount for refunds,
// published as a new version (seq + 1) on pos.transactions. The simulator is still unchanged.
//
// State (id -> seq + fingerprint + settlement, and the published batch ids) is saved to
// STATE_FILE after each successful send, so a restart doesn't republish the history window or
// the batches (lab test D5).
//
// Limit: only the latest 50 transactions are visible through /history, so a change to an
// older transaction isn't seen. Fixing that needs a simulator API change (out of scope).

const { Kafka, logLevel } = require('kafkajs');
const { sleep, log, toEvent, toSettlementEvent, retry } = require('./common');
const { MONEY_STATUSES, settlementIndex, planPublish, applyPublished, loadState, loadBatches, saveState } = require('./changes');

const SERVICE = 'tx-producer';
const POS_API = process.env.POS_API || 'http://host.docker.internal:3001/api';
const TOPIC = process.env.TOPIC || 'pos.transactions';
const SETTLEMENT_TOPIC = process.env.SETTLEMENT_TOPIC || 'pos.settlements';
const POLL_MS = Number(process.env.POLL_MS || 2000);
const STATE_FILE = process.env.STATE_FILE || '/data/producer-state.json';
const TRACK_MONEY = process.env.TRACK_MONEY !== 'false'; // refund / capture lookups
const brokers = (process.env.KAFKA_BROKERS || 'localhost:9094').split(',');

const kafka = new Kafka({ clientId: SERVICE, brokers, logLevel: logLevel.WARN });
const producer = kafka.producer({ allowAutoTopicCreation: true });

const state = loadState(STATE_FILE);
const publishedBatches = loadBatches(STATE_FILE);
let simWasUp = null;

async function getJson(path) {
  const res = await fetch(`${POS_API}${path}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
  return res.json();
}

// Closed batches not published yet, oldest first, each with its items. A simulator without
// batch endpoints (404) simply has none.
async function fetchNewBatches() {
  const body = await getJson('/batches');
  const list = ((body && body.batches) || [])
    .filter((b) => b.status === 'CLOSED' && !publishedBatches.has(b.batch_id))
    .sort((a, b) => String(a.closed_at).localeCompare(String(b.closed_at)));
  const out = [];
  for (const b of list) {
    const full = await getJson(`/batches/${b.batch_id}`);
    if (full) out.push(full);
  }
  return out;
}

async function fetchHistory() {
  const body = await getJson('/transactions/history');
  return (body && body.transactions) || [];
}

// Refunded total for APPROVED/CAPTURED rows; captured amount and tip for CAPTURED rows
// (fetched once, then remembered in state because a capture can't change).
async function moneyFor(rows) {
  const out = new Map();
  if (!TRACK_MONEY) return out;
  await Promise.all(rows.filter((r) => MONEY_STATUSES.has(r.status)).map(async (r) => {
    const m = {};
    if (r.status === 'APPROVED' || r.status === 'CAPTURED') {
      const refunds = await getJson(`/transactions/${r.id}/refunds`);
      if (refunds) m.refunded_amount = Number(refunds.total_refunded || 0);
    }
    const known = state.get(r.id);
    if (r.status === 'CAPTURED' && !(known && known.captured_amount !== null && known.captured_amount !== undefined)) {
      const cap = await getJson(`/transactions/${r.id}/capture`);
      if (cap) { m.captured_amount = Number(cap.captured_amount); m.tip_amount = Number(cap.tip_amount); }
    }
    out.set(r.id, m);
  }));
  return out;
}

async function pollOnce() {
  let rows;
  try {
    rows = await fetchHistory();
    if (simWasUp !== true) log(SERVICE, 'POS simulator reachable', { POS_API });
    simWasUp = true;
  } catch (err) {
    if (simWasUp !== false) log(SERVICE, 'POS simulator not reachable (is it running?)', { POS_API, error: err.message });
    simWasUp = false;
    return;
  }

  // History is newest-first; publish oldest-first so Kafka order matches simulator order.
  rows = rows.slice().reverse();
  const batches = await fetchNewBatches();
  const money = await moneyFor(rows);
  const plan = planPublish(rows, state, money, settlementIndex(batches));
  if (plan.length === 0 && batches.length === 0) return;

  const messages = plan.map((p) => {
    const event = toEvent(p.row, { seq: p.seq, eventType: p.eventType, money: p.money, settle: p.settle });
    return {
      key: event.card_masked,
      value: JSON.stringify(event),
      headers: { event_type: event.event_type, source: 'pos-simulator' },
    };
  });
  const settlementMessages = batches.map((b) => {
    const event = toSettlementEvent(b);
    return {
      key: event.merchant_id,
      value: JSON.stringify(event),
      headers: { event_type: event.event_type, source: 'pos-simulator' },
    };
  });

  // One request for both topics; state moves on only after the broker has accepted it, so a
  // failed send is retried whole on the next poll (no settlement counted twice).
  const topicMessages = [];
  if (settlementMessages.length) topicMessages.push({ topic: SETTLEMENT_TOPIC, messages: settlementMessages });
  if (messages.length) topicMessages.push({ topic: TOPIC, messages });
  await producer.sendBatch({ topicMessages });
  applyPublished(state, plan);
  for (const b of batches) publishedBatches.add(b.batch_id);
  try {
    saveState(STATE_FILE, state, publishedBatches);
  } catch (err) {
    log(SERVICE, 'could not save state (a restart may republish recent transactions)', { file: STATE_FILE, error: err.message });
  }
  const updates = plan.filter((p) => p.seq > 1).length;
  if (messages.length) log(SERVICE, 'published', { count: messages.length, new: messages.length - updates, updates, topic: TOPIC });
  for (const b of batches) log(SERVICE, 'published batch', { batch_id: b.batch_id, merchant_id: b.merchant_id, batch_no: b.batch_no, items: b.item_count, topic: SETTLEMENT_TOPIC });
}

async function main() {
  log(SERVICE, 'state loaded', { file: STATE_FILE, transactions: state.size, batches: publishedBatches.size, trackMoney: TRACK_MONEY });
  await retry(() => producer.connect(), { service: SERVICE, label: 'kafka connect' });
  log(SERVICE, 'connected to Kafka', { brokers, topic: TOPIC, settlementTopic: SETTLEMENT_TOPIC, pollMs: POLL_MS });

  let running = true;
  const stop = async () => {
    running = false;
    await producer.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  while (running) {
    try {
      await pollOnce();
    } catch (err) {
      log(SERVICE, 'poll error', { error: err.message });
    }
    await sleep(POLL_MS);
  }
}

if (require.main === module) {
  main().catch((err) => {
    log(SERVICE, 'fatal', { error: err.message });
    process.exit(1);
  });
}

module.exports = { pollOnce, producer, state, publishedBatches }; // for tests: pollOnce with a stubbed producer.sendBatch
