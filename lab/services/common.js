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
// amount stays the original sale / authorized amount, and captured_amount / tip_amount /
// refunded_amount carry what changed after authorization.
function toEvent(row, { seq = 1, eventType = 'card.transaction', money = {} } = {}) {
  const iso = row.iso8583_message || {};
  const n = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  return {
    event_type: eventType,
    event_version: 2,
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

module.exports = { RESPONSE_TEXT, sleep, log, toIsoUtc, toEvent, retry, testCardExp };
