// Change tracking for tx-producer (pure logic + the state file; no Kafka, no HTTP).
//
// The producer publishes a transaction when it first appears in the simulator's history
// (seq 1, event_type card.transaction) and again whenever its fingerprint changes
// (seq + 1, event_type card.transaction.updated). The fingerprint covers what can change
// after authorization: status (REVERSED, CAPTURED, fault statuses), the captured amount, the
// refunded total and, since event v3, settlement (the batch that settled the sale and the
// total of its refunds that have settled). State survives restarts in a small JSON file, so a
// restart doesn't republish the history window or the batches already published.

const fs = require('fs');
const path = require('path');

// Statuses whose money can still change (refunds, capture). Only these get extra lookups.
const MONEY_STATUSES = new Set(['APPROVED', 'AUTHORIZED', 'CAPTURED']);

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

// Settlement only extends the fingerprint once something has settled, so an unsettled
// transaction keeps its v2 fingerprint and upgrading the producer republishes nothing.
// The same rule for the authorized amount: an incremental authorization raises an open tab's
// amount, and the fingerprint gains `|amt:<amount>` only once the amount differs from the one
// first published (firstAmount). A state entry from before this change has no first amount, so
// nothing is republished on upgrade.
function fingerprint(row, money = {}, settle = {}, firstAmount = null) {
  const captured = num(money.captured_amount);
  const refunded = num(money.refunded_amount) || 0;
  let base = `${row.status}|${captured === null ? '' : captured.toFixed(2)}|${refunded.toFixed(2)}`;
  const amount = num(row.amount);
  const first = num(firstAmount);
  if (first !== null && amount !== null && Math.round(amount * 100) !== Math.round(first * 100)) {
    base += `|amt:${amount.toFixed(2)}`;
  }
  const batchId = settle.batch_id || '';
  const refundsSettled = num(settle.refunds_settled_amount) || 0;
  return batchId || refundsSettled ? `${base}|${batchId}|${refundsSettled.toFixed(2)}` : base;
}

// Settlement increments from batches seen for the first time in this poll.
// batches: [{ batch_id, batch_no, closed_at, items: [{ item_type, transaction_id, amount }] }]
// Returns Map transaction_id -> { batch_id, batch_no, settled_at } for sale items, and
// { refunds_settled_inc } summed over refund items (a refund settles in the batch open when it
// was made, which can be a later batch than its sale).
function settlementIndex(batches) {
  const out = new Map();
  for (const b of batches) {
    for (const it of b.items || []) {
      const cur = out.get(it.transaction_id) || {};
      if (it.item_type === 'sale') {
        Object.assign(cur, { batch_id: b.batch_id, batch_no: b.batch_no, settled_at: b.closed_at });
      } else if (it.item_type === 'refund') {
        const minor = Math.round((cur.refunds_settled_inc || 0) * 100) + Math.round(Number(it.amount) * 100);
        cur.refunds_settled_inc = minor / 100;
      }
      out.set(it.transaction_id, cur);
    }
  }
  return out;
}

// rows: simulator history rows, oldest first. state: Map id -> { seq, fp, captured_amount, tip_amount,
// first_amount, batch_id, batch_no, settled_at, refunds_settled_amount }.
// moneyById: Map id -> { captured_amount, tip_amount, refunded_amount } (missing = none known).
// settleById: settlementIndex() of the batches new in this poll (missing = nothing new settled).
// Returns [{ row, seq, eventType, money, settle, fp }] to publish, in order. Does not mutate state.
function planPublish(rows, state, moneyById = new Map(), settleById = new Map()) {
  const out = [];
  for (const row of rows) {
    const prev = state.get(row.id);
    const money = {
      captured_amount: null,
      tip_amount: null,
      refunded_amount: 0,
      ...(prev ? { captured_amount: prev.captured_amount ?? null, tip_amount: prev.tip_amount ?? null } : {}),
      ...(moneyById.get(row.id) || {}),
    };
    const inc = settleById.get(row.id) || {};
    const prevRefunds = Math.round((num(prev && prev.refunds_settled_amount) || 0) * 100);
    const settle = {
      batch_id: inc.batch_id ?? (prev && prev.batch_id) ?? null,
      batch_no: inc.batch_no ?? (prev && prev.batch_no) ?? null,
      settled_at: inc.settled_at ?? (prev && prev.settled_at) ?? null,
      refunds_settled_amount: (prevRefunds + Math.round((inc.refunds_settled_inc || 0) * 100)) / 100,
    };
    const firstAmount = prev ? (prev.first_amount ?? null) : num(row.amount);
    const fp = fingerprint(row, money, settle, firstAmount);
    if (!prev) out.push({ row, seq: 1, eventType: 'card.transaction', money, settle, fp, firstAmount });
    else if (prev.fp !== fp) out.push({ row, seq: prev.seq + 1, eventType: 'card.transaction.updated', money, settle, fp, firstAmount });
  }
  return out;
}

// Record what was published. Re-inserting moves the id to the newest end, so pruning keeps
// the most recently active transactions.
function applyPublished(state, published, maxEntries = 1000) {
  for (const p of published) {
    const s = p.settle || {};
    state.delete(p.row.id);
    state.set(p.row.id, {
      seq: p.seq,
      fp: p.fp,
      captured_amount: p.money.captured_amount ?? null,
      tip_amount: p.money.tip_amount ?? null,
      ...(p.firstAmount !== undefined && p.firstAmount !== null ? { first_amount: p.firstAmount } : {}),
      ...(s.batch_id || s.refunds_settled_amount
        ? { batch_id: s.batch_id ?? null, batch_no: s.batch_no ?? null, settled_at: s.settled_at ?? null,
            refunds_settled_amount: s.refunds_settled_amount || 0 }
        : {}),
    });
  }
  while (state.size > maxEntries) state.delete(state.keys().next().value);
  return state;
}

function readState(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && raw.version === 1 && Array.isArray(raw.entries) ? raw : null;
  } catch {
    return null; // missing or unreadable: start fresh (first sight of each id republishes once)
  }
}

function loadState(file) {
  const raw = readState(file);
  return raw ? new Map(raw.entries) : new Map();
}

// Ids of batches already published (absent in a pre-v3 state file: every closed batch is
// published once, which the sinks absorb idempotently).
function loadBatches(file) {
  const raw = readState(file);
  return new Set(raw && Array.isArray(raw.batches) ? raw.batches : []);
}

// Atomic write: temp file in the same folder, then rename. Keeps the newest maxBatches ids.
function saveState(file, state, batches = new Set(), maxBatches = 1000) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const ids = [...batches].slice(-maxBatches);
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, saved_at: new Date().toISOString(), entries: [...state], batches: ids }));
  fs.renameSync(tmp, file);
}

module.exports = { MONEY_STATUSES, fingerprint, settlementIndex, planPublish, applyPublished, loadState, loadBatches, saveState };
