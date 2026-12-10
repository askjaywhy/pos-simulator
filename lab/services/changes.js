// Change tracking for tx-producer (pure logic + the state file; no Kafka, no HTTP).
//
// The producer publishes a transaction when it first appears in the simulator's history
// (seq 1, event_type card.transaction) and again whenever its fingerprint changes
// (seq + 1, event_type card.transaction.updated). The fingerprint covers what can change
// after authorization: status (REVERSED, CAPTURED, fault statuses), the captured amount and
// the refunded total. State survives restarts in a small JSON file, so a restart doesn't
// republish the history window.

const fs = require('fs');
const path = require('path');

// Statuses whose money can still change (refunds, capture). Only these get extra lookups.
const MONEY_STATUSES = new Set(['APPROVED', 'AUTHORIZED', 'CAPTURED']);

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

function fingerprint(row, money = {}) {
  const captured = num(money.captured_amount);
  const refunded = num(money.refunded_amount) || 0;
  return `${row.status}|${captured === null ? '' : captured.toFixed(2)}|${refunded.toFixed(2)}`;
}

// rows: simulator history rows, oldest first. state: Map id -> { seq, fp, captured_amount, tip_amount }.
// moneyById: Map id -> { captured_amount, tip_amount, refunded_amount } (missing = none known).
// Returns [{ row, seq, eventType, money, fp }] to publish, in order. Does not mutate state.
function planPublish(rows, state, moneyById = new Map()) {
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
    const fp = fingerprint(row, money);
    if (!prev) out.push({ row, seq: 1, eventType: 'card.transaction', money, fp });
    else if (prev.fp !== fp) out.push({ row, seq: prev.seq + 1, eventType: 'card.transaction.updated', money, fp });
  }
  return out;
}

// Record what was published. Re-inserting moves the id to the newest end, so pruning keeps
// the most recently active transactions.
function applyPublished(state, published, maxEntries = 1000) {
  for (const p of published) {
    state.delete(p.row.id);
    state.set(p.row.id, {
      seq: p.seq,
      fp: p.fp,
      captured_amount: p.money.captured_amount ?? null,
      tip_amount: p.money.tip_amount ?? null,
    });
  }
  while (state.size > maxEntries) state.delete(state.keys().next().value);
  return state;
}

function loadState(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) return new Map();
    return new Map(raw.entries);
  } catch {
    return new Map(); // missing or unreadable: start fresh (first sight of each id republishes once)
  }
}

// Atomic write: temp file in the same folder, then rename.
function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, saved_at: new Date().toISOString(), entries: [...state] }));
  fs.renameSync(tmp, file);
}

module.exports = { MONEY_STATUSES, fingerprint, planPublish, applyPublished, loadState, saveState };
