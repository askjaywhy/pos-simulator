// Shared helpers for the POS lab services.

const RESPONSE_TEXT = {
  '00': 'Approved',
  '05': 'Do Not Honor',
  '41': 'Lost Card',
  '43': 'Stolen Card',
  '10': 'Partial Approval',
  '51': 'Insufficient Funds',
  '54': 'Expired Card',
  '59': 'Suspected Fraud',
  '30': 'Format Error',
  '75': 'PIN Tries Exceeded',
  '91': 'Issuer Inoperative',
  '96': 'System Malfunction',
  'Z3': 'Unable To Go Online',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(service, msg, extra) {
  const line = { ts: new Date().toISOString(), service, msg, ...(extra || {}) };
  console.log(JSON.stringify(line));
}

// Simulator stores SQLite CURRENT_TIMESTAMP ("YYYY-MM-DD HH:MM:SS", UTC, no zone).
function toIsoUtc(ts) {
  if (!ts) return new Date().toISOString();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ts)) return ts.replace(' ', 'T') + 'Z';
  return new Date(ts).toISOString();
}

// Turn a simulator history row into the event published to Kafka.
// Card data is masked (last 4) by the simulator; never add a full PAN here.
// event_version 2 (additive over v1): event_type is card.transaction on first publish and
// card.transaction.updated on a later change; seq counts versions per transaction (1, 2, ...);
// amount is the sale / authorized amount (an incremental authorization raises an open tab's
// amount to the new authorized total), and captured_amount / tip_amount /
// refunded_amount carry what changed after authorization.
// event_version 3 (additive over v2): batch_id / batch_no / settled_at name the batch that
// settled the sale or capture (null until then); refunds_settled_amount is the total of this
// transaction's refunds that are in a closed batch.
function toEvent(row, { seq = 1, eventType = 'card.transaction', money = {}, settle = {} } = {}) {
  const iso = row.iso8583_message || {};
  const n = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  return {
    event_type: eventType,
    event_version: 3,
    seq,
    transaction_id: row.id,
    txn_time: toIsoUtc(row.timestamp),
    card_masked: row.card_number_masked,
    card_brand: row.card_brand,
    amount: Number(row.amount),
    captured_amount: n(money.captured_amount),
    tip_amount: n(money.tip_amount),
    refunded_amount: n(money.refunded_amount) || 0,
    currency: row.currency || 'USD',
    merchant_id: row.merchant_id,
    status: row.status,
    response_code: row.response_code,
    response_text: RESPONSE_TEXT[row.response_code] || (row.response_code ? 'Unknown' : 'No host response'),
    auth_code: row.auth_code || null,
    mti: iso.mti || null,
    batch_id: settle.batch_id || null,
    batch_no: settle.batch_no ?? null,
    settled_at: settle.settled_at || null,
    refunds_settled_amount: n(settle.refunds_settled_amount) || 0,
    published_at: new Date().toISOString(),
  };
}

// A closed batch from GET /api/batches/:id, published once to pos.settlements (key = merchant).
// Items carry no card data beyond the brand; amounts are in major units.
function toSettlementEvent(b) {
  return {
    event_type: 'settlement.batch.closed',
    event_version: 3,
    batch_id: b.batch_id,
    batch_no: b.batch_no,
    merchant_id: b.merchant_id,
    terminal_id: b.terminal_id,
    closed_at: b.closed_at,
    event_time: b.closed_at,
    item_count: b.item_count,
    currency_totals: b.currency_totals || [],
    items: (b.items || []).map((i) => ({
      item_type: i.item_type,
      ref_id: i.ref_id,
      transaction_id: i.transaction_id,
      card_brand: i.card_brand || null,
      currency: i.currency,
      amount: i.amount !== undefined ? Number(i.amount) : Number(i.amount_minor) / 100,
      item_time: i.item_time ? toIsoUtc(i.item_time) : null,
    })),
    published_at: new Date().toISOString(),
  };
}

async function retry(fn, { tries = 30, delayMs = 2000, label = 'operation', service = 'lab' } = {}) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      log(service, `${label} failed, retrying`, { attempt: i, error: err.message });
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

// Test-card expiry from the simulator (GET /health -> test_card_exp, the TEST_EXP rule).
// No fallback on purpose: a missing value means the simulator is down or out of date.
async function testCardExp(posApi) {
  const res = await fetch(`${posApi}/health`);
  if (!res.ok) throw new Error(`simulator /health returned HTTP ${res.status}: is it running on :3001?`);
  const exp = (await res.json()).test_card_exp;
  if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(exp || '')) throw new Error('simulator /health has no test_card_exp: restart it on the current code');
  return exp;
}

module.exports = { RESPONSE_TEXT, sleep, log, toIsoUtc, toEvent, toSettlementEvent, retry, testCardExp };
