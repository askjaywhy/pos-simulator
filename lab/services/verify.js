// verify: end-to-end data synchronization check.
//
//   A. Sale: send one known transaction to the POS simulator (source of truth), wait for it
//      in Postgres (via Kafka) and Splunk, and compare field by field. Then refund part of it
//      and check the change reaches both targets as a new version (seq 2).
//   B. Reversal: reverse a second sale; both targets must show REVERSED, and the risk API
//      must refuse a chargeback on it (lab test D2, now expected to pass).
//   C. Pre-auth tab: authorize, capture with a tip; Postgres keeps the authorized amount and
//      adds the captured total and tip.
//   D. Partial approval: prepaid card (balance 25.00) asked for 40.00 with partial_auth; both
//      targets must show APPROVED with DE39 10 at the approved amount (25.00).
//   E. Batch settlement: a sale with a refund, a partial approval and a captured tab for a
//      merchant of its own; wait until Postgres has the final versions, close the batch, then
//      reconcile the host's batch totals with Postgres (count, sales, refunds, net) and the
//      clearing file with the batch (hash total, record count, trailer net). Event v3: the
//      close must reach the pipeline (settlement_batches / settlement_items = the host's batch,
//      the three transactions carry its batch_id); then a refund of the settled sale settles in
//      batch 2 as a credit, while the sale keeps batch 1 and its refunds_settled_amount grows.
//   F. Incremental authorization: open a 30.00 tab, raise it by 12.00; both targets must show
//      the tab still AUTHORIZED at the new authorized total (42.00) as a new version (seq 2).
//
// Each scenario waits until the first version is in Postgres before changing the
// transaction, so versions are deterministic (seq 1, then seq 2).
// This is source-to-target validation: the same check you'd run on a real payments
// pipeline or a data migration. Exit code 0 = all checks passed.

const https = require('https');
const { Pool } = require('pg');
const { sleep, testCardExp } = require('./common');

const POS_API = process.env.POS_API || 'http://host.docker.internal:3001/api';
const RISK_API = process.env.RISK_API || 'http://localhost:3002/api';
const SPLUNK_API = process.env.SPLUNK_API || 'https://localhost:8089';
const SPLUNK_USER = process.env.SPLUNK_USER || 'admin';
const SPLUNK_PASSWORD = process.env.SPLUNK_PASSWORD || 'PosLab#2026';
const TIMEOUT_MS = Number(process.env.VERIFY_TIMEOUT_MS || 90000);

const pool = new Pool();
const results = [];
const money = (v) => (v === null || v === undefined ? 'null' : Number(v).toFixed(2));

function check(target, field, expected, actual) {
  const pass = String(expected) === String(actual);
  results.push({ target, field, expected: String(expected), actual: String(actual), result: pass ? 'PASS' : 'FAIL' });
}

async function waitFor(label, fn) {
  const start = Date.now();
  while (Date.now() - start < TIMEOUT_MS) {
    const v = await fn().catch(() => null);
    if (v) return { value: v, ms: Date.now() - start };
    await sleep(2000);
  }
  throw new Error(`${label}: not found within ${TIMEOUT_MS / 1000}s`);
}

// Splunk's management port uses a self-signed certificate in this local lab container,
// so certificate checks are relaxed for this one local call only.
function splunkSearch(spl) {
  const body = new URLSearchParams({ search: spl, output_mode: 'json', earliest_time: '-24h' }).toString();
  const url = new URL('/services/search/jobs/export', SPLUNK_API);
  const auth = Buffer.from(`${SPLUNK_USER}:${SPLUNK_PASSWORD}`).toString('base64');
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      rejectUnauthorized: false,
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`Splunk HTTP ${res.statusCode}`));
        const rows = data.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.result);
        resolve(rows.map((o) => o.result));
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// All Splunk versions of a transaction, parsed from _raw (doesn't depend on search-time
// field extraction, which the REST API omits). Returns them sorted by seq, newest last.
async function splunkVersions(id) {
  const rows = await splunkSearch(`search sourcetype="pos:transaction" "${id}" | fields _raw`);
  return rows.filter((r) => r._raw).map((r) => JSON.parse(r._raw)).sort((a, b) => (a.seq || 1) - (b.seq || 1));
}

async function sim(method, path, body) {
  const res = await fetch(`${POS_API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`simulator ${method} ${path} returned HTTP ${res.status}: is it running on :3001?`);
  return res.json();
}

let EXP; // test-card expiry from the simulator (TEST_EXP rule), read in main()
const sale = (amount, extra = {}) => sim('POST', '/transactions/process', {
  card_number: '4111111111111111', exp_date: EXP, cvv: '123', amount: Number(amount),
  merchant_id: 'VERIFY-01', description: 'pipeline verify', ...extra,
});

const pgRow = async (id) => (await pool.query('SELECT * FROM card_transactions WHERE id = $1', [id])).rows[0];
const pgWhen = (id, label, pred) => waitFor(`Postgres ${label}`, async () => { const r = await pgRow(id); return r && pred(r) ? r : null; });
const splunkWhen = (id, label, pred) => waitFor(`Splunk ${label}`, async () => {
  const v = await splunkVersions(id);
  const latest = v[v.length - 1];
  return latest && pred(latest, v) ? { latest, versions: v } : null;
});

async function scenarioSale() {
  const amount = (10 + Math.random() * 90).toFixed(2);
  const created = await sale(amount);
  const src = await sim('GET', `/transactions/${created.transaction_id}`);
  console.log(`\nA. Sale ${src.id}  ${src.card_number_masked}  $${src.amount}  ${src.status} ${src.response_code}`);

  const pg = await pgWhen(src.id, 'sale', () => true);
  console.log(`   Postgres: arrived in ${(pg.ms / 1000).toFixed(1)}s (Kafka partition ${pg.value.kafka_partition}, offset ${pg.value.kafka_offset})`);
  check('postgres', 'card_masked', src.card_number_masked, pg.value.card_masked);
  check('postgres', 'card_brand', src.card_brand, pg.value.card_brand);
  check('postgres', 'amount', money(src.amount), money(pg.value.amount));
  check('postgres', 'status', src.status, pg.value.status);
  check('postgres', 'response_code', src.response_code, pg.value.response_code);
  check('postgres', 'auth_code', src.auth_code, pg.value.auth_code);
  check('postgres', 'merchant_id', src.merchant_id, pg.value.merchant_id);
  check('postgres', 'mti', src.iso8583_message.mti, pg.value.mti);
  check('postgres', 'seq', 1, pg.value.seq);

  const sp = await splunkWhen(src.id, 'sale', () => true);
  console.log(`   Splunk:   searchable in ${(sp.ms / 1000).toFixed(1)}s`);
  check('splunk', 'card_masked', src.card_number_masked, sp.value.latest.card_masked);
  check('splunk', 'amount', money(src.amount), money(sp.value.latest.amount));
  check('splunk', 'status', src.status, sp.value.latest.status);
  check('splunk', 'response_code', src.response_code, sp.value.latest.response_code);

  // Partial refund: status stays APPROVED, refunded_amount changes -> version 2
  await sim('POST', `/transactions/${src.id}/refund`, { amount: 5 });
  const pr = await pgWhen(src.id, 'refund', (r) => Number(r.refunded_amount) > 0);
  console.log(`   Refund $5.00: Postgres updated in ${(pr.ms / 1000).toFixed(1)}s`);
  check('postgres', 'refund: refunded_amount', '5.00', money(pr.value.refunded_amount));
  check('postgres', 'refund: status (unchanged)', 'APPROVED', pr.value.status);
  check('postgres', 'refund: seq', 2, pr.value.seq);
  const sr = await splunkWhen(src.id, 'refund', (l) => Number(l.refunded_amount) > 0);
  check('splunk', 'refund: refunded_amount (latest)', '5.00', money(sr.value.latest.refunded_amount));
  check('splunk', 'refund: versions kept', 2, sr.value.versions.length);
}

async function scenarioReversal() {
  const created = await sale((10 + Math.random() * 40).toFixed(2));
  const id = created.transaction_id;
  console.log(`\nB. Reversal of ${id}`);
  await pgWhen(id, 'sale before reversal', () => true);
  await sim('POST', `/transactions/${id}/reversal`);
  const pg = await pgWhen(id, 'reversal', (r) => r.status === 'REVERSED');
  console.log(`   Postgres: REVERSED in ${(pg.ms / 1000).toFixed(1)}s`);
  check('postgres', 'reversal: status', 'REVERSED', pg.value.status);
  check('postgres', 'reversal: seq', 2, pg.value.seq);
  const sp = await splunkWhen(id, 'reversal', (l) => l.status === 'REVERSED');
  check('splunk', 'reversal: status (latest)', 'REVERSED', sp.value.latest.status);

  const res = await fetch(`${RISK_API}/disputes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ transaction_id: id, reason_code: '13.1', note: 'verify: must be refused' }),
  }).catch((err) => ({ status: `unreachable (${err.message})` }));
  check('risk-api', 'reversal: chargeback refused (D2)', 422, res.status);
}

async function scenarioPreauth() {
  const tab = await sale('40.00', { capture_mode: 'preauth' });
  const id = tab.transaction_id;
  console.log(`\nC. Pre-auth tab ${id}  $40.00  ${tab.status}`);
  await pgWhen(id, 'tab before capture', () => true);
  await sim('POST', `/transactions/${id}/capture`, { tip_amount: 6 });
  const pg = await pgWhen(id, 'capture', (r) => r.status === 'CAPTURED');
  console.log(`   Postgres: CAPTURED in ${(pg.ms / 1000).toFixed(1)}s`);
  check('postgres', 'tab: status', 'CAPTURED', pg.value.status);
  check('postgres', 'tab: amount (authorized, unchanged)', '40.00', money(pg.value.amount));
  check('postgres', 'tab: captured_amount', '46.00', money(pg.value.captured_amount));
  check('postgres', 'tab: tip_amount', '6.00', money(pg.value.tip_amount));
  check('postgres', 'tab: seq', 2, pg.value.seq);
  const sp = await splunkWhen(id, 'capture', (l) => l.status === 'CAPTURED');
  check('splunk', 'tab: status (latest)', 'CAPTURED', sp.value.latest.status);
  check('splunk', 'tab: captured_amount (latest)', '46.00', money(sp.value.latest.captured_amount));
}

async function scenarioPartial() {
  const tx = await sale('40.00', { card_number: '4000000000000606', partial_auth: true });
  const id = tx.transaction_id;
  console.log(`\nD. Partial approval ${id}  requested $40.00  ${tx.status} ${tx.response_code}  approved $${tx.approved_amount}`);
  const pg = await pgWhen(id, 'partial approval', () => true);
  check('postgres', 'partial: response_code', '10', pg.value.response_code);
  check('postgres', 'partial: response_text', 'Partial Approval', pg.value.response_text);
  check('postgres', 'partial: amount (approved)', '25.00', money(pg.value.amount));
  const sp = await splunkWhen(id, 'partial approval', () => true);
  check('splunk', 'partial: response_code', '10', sp.value.latest.response_code);
}

async function scenarioSettlement() {
  const merchant = `VERIFY-E-${Date.now().toString(36).toUpperCase()}`;
  const visa = await sale('30.00', { merchant_id: merchant });
  await sale('40.00', { merchant_id: merchant, card_number: '4000000000000606', partial_auth: true });
  const tab = await sale('20.00', { merchant_id: merchant, capture_mode: 'preauth' });
  await sim('POST', `/transactions/${tab.transaction_id}/capture`, { tip_amount: 4 });
  await sim('POST', `/transactions/${visa.transaction_id}/refund`, { amount: 3 });
  console.log(`\nE. Settlement for ${merchant}: Visa 30.00 (refund 3.00), partial 25.00 of 40.00, tab 20.00 + tip 4.00`);

  // Wait until Postgres holds the final version of every transaction (refund and capture applied)
  const pgSettle = await waitFor('Postgres settlement rows', async () => {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n,
              COALESCE(SUM(COALESCE(captured_amount, amount)), 0) AS sales,
              COALESCE(SUM(refunded_amount), 0) AS refunds,
              COUNT(*) FILTER (WHERE status = 'CAPTURED')::int AS captured
       FROM card_transactions WHERE merchant_id = $1 AND status IN ('APPROVED', 'CAPTURED')`, [merchant]);
    const r = rows[0];
    return r.n === 3 && r.captured === 1 && Number(r.refunds) === 3 ? r : null;
  });
  console.log(`   Postgres: final versions in ${(pgSettle.ms / 1000).toFixed(1)}s`);

  const res = await fetch(`${POS_API}/batches/close`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ merchant_id: merchant }),
  });
  check('simulator', 'settlement: batch closed', 201, res.status);
  const batch = await res.json();
  const usd = (batch.currency_totals || []).find((t) => t.currency === 'USD') || {};
  const pg = pgSettle.value;
  console.log(`   Batch ${batch.batch_no}: ${batch.item_count} items, net ${money(usd.net_amount)}`);
  check('postgres', 'settlement: sale count = batch', usd.sale_count, pg.n);
  check('postgres', 'settlement: sales = batch', money(usd.sale_amount), money(pg.sales));
  check('postgres', 'settlement: refunds = batch', money(usd.refund_amount), money(pg.refunds));
  check('postgres', 'settlement: net = batch', money(usd.net_amount), money(Number(pg.sales) - Number(pg.refunds)));

  // Clearing file vs batch: F record (record count, hash total) and the USD trailer's net
  const file = await (await fetch(`${POS_API.replace(/\/api$/, '')}${batch.clearing_file.url}`)).text();
  const lines = file.split('\n').filter((l) => l.length);
  const f = lines[lines.length - 1];
  const t = lines.find((l) => l[0] === 'T' && l.slice(1, 4) === 'USD') || '';
  check('clearing-file', 'settlement: record count', lines.length, Number(f.slice(1, 9)));
  check('clearing-file', 'settlement: hash total = sales + refunds', money(usd.sale_amount + usd.refund_amount), money(Number(f.slice(17, 35)) / 100));
  check('clearing-file', 'settlement: trailer net = batch', money(usd.net_amount), money((t[52] === 'D' ? -1 : 1) * Number(t.slice(53, 69)) / 100));

  // Event v3: the close reaches Postgres through pos.settlements, and the transactions it
  // settled carry its batch_id (published as a new version on pos.transactions).
  const v3 = await waitFor('Postgres settlement (event v3)', async () => {
    const b = (await pool.query('SELECT item_count FROM settlement_batches WHERE batch_id = $1', [batch.batch_id])).rows[0];
    if (!b) return null;
    const tagged = (await pool.query(
      'SELECT COUNT(*)::int AS n FROM card_transactions WHERE merchant_id = $1 AND batch_id = $2', [merchant, batch.batch_id])).rows[0].n;
    if (tagged !== 3) return null;
    const items = (await pool.query(
      `SELECT COUNT(*)::int AS n,
              COALESCE(SUM(amount) FILTER (WHERE item_type = 'sale'), 0) AS sales,
              COALESCE(SUM(amount) FILTER (WHERE item_type = 'refund'), 0) AS refunds
       FROM settlement_items WHERE batch_id = $1`, [batch.batch_id])).rows[0];
    return { b, items, tagged };
  });
  console.log(`   Pipeline: batch ${batch.batch_no} in Postgres with its items in ${(v3.ms / 1000).toFixed(1)}s`);
  check('postgres', 'v3: settlement_batches item_count', batch.item_count, v3.value.b.item_count);
  check('postgres', 'v3: settlement_items = batch items', batch.item_count, v3.value.items.n);
  check('postgres', 'v3: settled sales = batch', money(usd.sale_amount), money(v3.value.items.sales));
  check('postgres', 'v3: settled refunds = batch', money(usd.refund_amount), money(v3.value.items.refunds));
  check('postgres', 'v3: transactions carry batch_id', 3, v3.value.tagged);
  const spB = await waitFor('Splunk settlement event', async () => {
    const rows = await splunkSearch(`search sourcetype="pos:settlement" "${batch.batch_id}" | fields _raw`);
    const ev = rows.filter((r) => r._raw).map((r) => JSON.parse(r._raw)).find((e) => e.batch_id === batch.batch_id);
    return ev || null;
  });
  check('splunk', 'v3: settlement event item_count', batch.item_count, spB.value.item_count);

  // A refund of a settled sale settles in the next batch, as a credit; the sale stays in batch 1
  await sim('POST', `/transactions/${visa.transaction_id}/refund`, { amount: 1 });
  const res2 = await fetch(`${POS_API}/batches/close`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ merchant_id: merchant }),
  });
  check('simulator', 'v3: batch 2 closed (refund after close)', 201, res2.status);
  const batch2 = await res2.json();
  const v3b = await waitFor('Postgres batch 2 (event v3)', async () => {
    const items = (await pool.query(
      'SELECT item_type, amount FROM settlement_items WHERE batch_id = $1 ORDER BY item_type', [batch2.batch_id])).rows;
    const row = await pgRow(visa.transaction_id);
    return items.length && row && Number(row.refunds_settled_amount) === 4 ? { items, row } : null;
  });
  console.log(`   Batch ${batch2.batch_no}: ${v3b.value.items.map((i) => `${i.item_type} ${money(i.amount)}`).join(', ')}`);
  check('postgres', 'v3: batch 2 holds only the refund', 'refund:1.00', v3b.value.items.map((i) => `${i.item_type}:${money(i.amount)}`).join(','));
  check('postgres', 'v3: sale keeps batch 1', batch.batch_no, v3b.value.row.batch_no);
  check('postgres', 'v3: refunds_settled_amount', '4.00', money(v3b.value.row.refunds_settled_amount));
}

async function scenarioIncremental() {
  const tab = await sale('30.00', { capture_mode: 'preauth' });
  const id = tab.transaction_id;
  console.log(`\nF. Incremental authorization ${id}  tab $30.00  ${tab.status}`);
  await pgWhen(id, 'tab before the increment', () => true);
  const inc = await sim('POST', `/transactions/${id}/incremental`, { amount: '12.00' });
  console.log(`   Increment $12.00: DE39 ${inc.response_code}, authorized total $${inc.authorized_total}`);
  const pg = await pgWhen(id, 'incremented tab', (r) => Number(r.amount) === 42);
  console.log(`   Postgres: amount ${money(pg.value.amount)} in ${(pg.ms / 1000).toFixed(1)}s`);
  check('postgres', 'incremental: amount (new authorized total)', '42.00', money(pg.value.amount));
  check('postgres', 'incremental: status / seq', 'AUTHORIZED/2', `${pg.value.status}/${pg.value.seq}`);
  const sp = await splunkWhen(id, 'incremented tab', (l) => Number(l.amount) === 42);
  check('splunk', 'incremental: amount (latest)', '42.00', money(sp.value.latest.amount));
}

async function main() {
  console.log('verify v8 (sale, refund, reversal, pre-auth capture, partial approval, batch settlement + event v3, incremental authorization; Splunk parses _raw, latest by seq)');
  EXP = await testCardExp(POS_API);
  console.log(`test-card expiry ${EXP} (from the simulator)`);
  await scenarioSale();
  await scenarioReversal();
  await scenarioPreauth();
  await scenarioPartial();
  await scenarioSettlement();
  await scenarioIncremental();

  console.log('');
  console.table(results);
  const failed = results.filter((r) => r.result === 'FAIL').length;
  console.log(failed === 0 ? `\nALL ${results.length} CHECKS PASSED` : `\n${failed} of ${results.length} CHECKS FAILED`);
  await pool.end();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`\nVERIFY ERROR: ${err.message}`);
  if (results.length) console.table(results);
  await pool.end().catch(() => {});
  process.exit(2);
});
