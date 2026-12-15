// tx-sinks: two independent Kafka consumer groups.
//   postgres-sink -> pos.transactions: upserts into card_transactions (latest version wins, by seq)
//                    pos.settlements:  settlement_batches + settlement_items (event v3; a replay
//                    is a no-op, and UNIQUE(item_type, ref_id) mirrors the host's "nothing
//                    settles twice")
//   splunk-sink   -> sends each event to Splunk HEC (sourcetype pos:transaction); every
//                    version is kept there as an audit trail, dashboards dedupe by seq
//
// Separate groups = each sink gets every message and tracks its own offsets,
// so Splunk being slow to boot never holds up Postgres (and vice versa).
//
// Delivery: a message is committed only after its sink succeeds; transient errors
// (database or HEC down) are retried forever. Errors that can never succeed on retry
// (unparseable JSON, Postgres data/constraint errors) go to the dead-letter topic
// pos.transactions.dlq with the reason, so one bad message can't stall a partition.

const { Kafka, logLevel } = require('kafkajs');
const { Pool } = require('pg');
const { log, retry, sleep } = require('./common');

const SERVICE = 'tx-sinks';
const TOPIC = process.env.TOPIC || 'pos.transactions';
const SETTLEMENT_TOPIC = process.env.SETTLEMENT_TOPIC || 'pos.settlements';
const DLQ_TOPIC = process.env.DLQ_TOPIC || 'pos.transactions.dlq';
const brokers = (process.env.KAFKA_BROKERS || 'localhost:9094').split(',');
const HEC_URL = process.env.SPLUNK_HEC_URL || 'http://localhost:8088/services/collector/event';
const HEC_TOKEN = process.env.SPLUNK_HEC_TOKEN || '11111111-2222-3333-4444-555555555555';

const kafka = new Kafka({ clientId: SERVICE, brokers, logLevel: logLevel.WARN });
const dlqProducer = kafka.producer({ allowAutoTopicCreation: true });
const pool = new Pool(); // uses PGHOST / PGUSER / PGPASSWORD / PGDATABASE

// Idempotent schema migration for existing pg-data volumes (init.sql only runs on a fresh
// volume). Safe to run on every start.
const MIGRATION = `
  ALTER TABLE card_transactions ALTER COLUMN response_code DROP NOT NULL;
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS captured_amount NUMERIC(12,2);
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS tip_amount      NUMERIC(12,2);
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS seq             INT NOT NULL DEFAULT 1;
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS updated_at      TIMESTAMPTZ;
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS batch_id        TEXT;
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS batch_no        INT;
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS settled_at      TIMESTAMPTZ;
  ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS refunds_settled_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS ix_card_txn_batch ON card_transactions (batch_id);
  CREATE TABLE IF NOT EXISTS settlement_batches (
      batch_id        TEXT PRIMARY KEY,
      merchant_id     TEXT NOT NULL,
      terminal_id     TEXT,
      batch_no        INT NOT NULL,
      closed_at       TIMESTAMPTZ NOT NULL,
      item_count      INT NOT NULL,
      currency_totals JSONB NOT NULL,
      kafka_partition INT,
      kafka_offset    BIGINT,
      loaded_at       TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS settlement_items (
      batch_id       TEXT NOT NULL REFERENCES settlement_batches (batch_id),
      item_type      TEXT NOT NULL,
      ref_id         TEXT NOT NULL,
      transaction_id TEXT NOT NULL,
      card_brand     TEXT,
      currency       CHAR(3) NOT NULL,
      amount         NUMERIC(12,2) NOT NULL,
      item_time      TIMESTAMPTZ,
      UNIQUE (item_type, ref_id)
  );
  CREATE INDEX IF NOT EXISTS ix_settle_items_batch ON settlement_items (batch_id);
  CREATE INDEX IF NOT EXISTS ix_settle_items_txn   ON settlement_items (transaction_id);
  INSERT INTO response_codes (code, description, category) VALUES
      ('10', 'Partial Approval',    'approval'),
      ('30', 'Format Error',        'terminal / format'),
      ('75', 'PIN Tries Exceeded',  'card status'),
      ('91', 'Issuer Inoperative',  'issuer unavailable'),
      ('96', 'System Malfunction',  'issuer unavailable'),
      ('Z3', 'Unable To Go Online', 'terminal / host timeout')
  ON CONFLICT (code) DO NOTHING;`;

// A newer version (higher seq) replaces an older one; a replayed older version is ignored.
// txn_time stays as first published. amount follows the newest version: it only changes when an
// incremental authorization raises an open tab's hold (the new authorized total).
const UPSERT = `
  INSERT INTO card_transactions
    (id, txn_time, card_masked, card_brand, amount, currency, merchant_id,
     status, response_code, response_text, auth_code, mti, kafka_partition, kafka_offset,
     captured_amount, tip_amount, refunded_amount, seq, updated_at,
     batch_id, batch_no, settled_at, refunds_settled_amount)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
          CASE WHEN $18 > 1 THEN now() END, $19,$20,$21,$22)
  ON CONFLICT (id) DO UPDATE SET
     amount = EXCLUDED.amount,
     status = EXCLUDED.status,
     response_code = EXCLUDED.response_code,
     response_text = EXCLUDED.response_text,
     captured_amount = EXCLUDED.captured_amount,
     tip_amount = EXCLUDED.tip_amount,
     refunded_amount = EXCLUDED.refunded_amount,
     batch_id = EXCLUDED.batch_id,
     batch_no = EXCLUDED.batch_no,
     settled_at = EXCLUDED.settled_at,
     refunds_settled_amount = EXCLUDED.refunds_settled_amount,
     seq = EXCLUDED.seq,
     updated_at = CASE WHEN EXCLUDED.seq > card_transactions.seq THEN now() ELSE card_transactions.updated_at END,
     kafka_partition = EXCLUDED.kafka_partition,
     kafka_offset = EXCLUDED.kafka_offset,
     loaded_at = now()
  WHERE card_transactions.seq <= EXCLUDED.seq`;

async function toPostgres(e, partition, offset) {
  await pool.query(UPSERT, [
    e.transaction_id, e.txn_time, e.card_masked, e.card_brand, e.amount, e.currency,
    e.merchant_id, e.status, e.response_code, e.response_text, e.auth_code, e.mti,
    partition, Number(offset),
    e.captured_amount ?? null, e.tip_amount ?? null, e.refunded_amount ?? 0, Number(e.seq) || 1,
    e.batch_id ?? null, e.batch_no ?? null, e.settled_at ?? null, e.refunds_settled_amount ?? 0,
  ]);
}

const INSERT_BATCH = `
  INSERT INTO settlement_batches
    (batch_id, merchant_id, terminal_id, batch_no, closed_at, item_count, currency_totals, kafka_partition, kafka_offset)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
  ON CONFLICT (batch_id) DO NOTHING`;
const INSERT_ITEM = `
  INSERT INTO settlement_items
    (batch_id, item_type, ref_id, transaction_id, card_brand, currency, amount, item_time)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  ON CONFLICT (item_type, ref_id) DO NOTHING`;

// One closed batch, written atomically: the batch row and all its items, or nothing.
async function toPostgresSettlement(e, partition, offset) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(INSERT_BATCH, [e.batch_id, e.merchant_id, e.terminal_id ?? null, e.batch_no, e.closed_at,
      e.item_count, JSON.stringify(e.currency_totals || []), partition, Number(offset)]);
    for (const i of e.items || []) {
      await client.query(INSERT_ITEM, [e.batch_id, i.item_type, i.ref_id, i.transaction_id, i.card_brand ?? null,
        i.currency, i.amount, i.item_time ?? null]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// postgres-sink handler: route by event type (both topics share the consumer group).
async function toPostgresAny(e, partition, offset) {
  if (e.event_type === 'settlement.batch.closed') return toPostgresSettlement(e, partition, offset);
  return toPostgres(e, partition, offset);
}

// Splunk sourcetype per Kafka topic
const SOURCETYPES = {
  'pos.transactions': 'pos:transaction',
  'pos.fraud.alerts': 'pos:fraud',
  'pos.disputes': 'pos:dispute',
  [SETTLEMENT_TOPIC]: 'pos:settlement',
};
const SPLUNK_TOPICS = (process.env.SPLUNK_TOPICS || Object.keys(SOURCETYPES).join(',')).split(',');

async function toSplunk(e, partition, offset, topic) {
  const ts = Date.parse(e.txn_time || e.event_time || e.created_at) || Date.now();
  const res = await fetch(HEC_URL, {
    method: 'POST',
    headers: { Authorization: `Splunk ${HEC_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      time: ts / 1000,
      host: 'pos-simulator',
      source: `kafka:${topic}`,
      sourcetype: SOURCETYPES[topic] || 'pos:event',
      event: { ...e, kafka_partition: partition, kafka_offset: Number(offset) },
    }),
  });
  if (!res.ok) throw new Error(`HEC HTTP ${res.status}: ${await res.text()}`);
}

// Errors that retrying can't fix: Postgres data exceptions (SQLSTATE class 22) and
// integrity constraint violations (class 23). Connection and HEC errors are transient.
function isPermanent(err) {
  return Boolean(err && typeof err.code === 'string' && /^(22|23)/.test(err.code));
}

async function deadLetter(groupId, topic, partition, message, reason, code) {
  const value = message.value ? message.value.toString() : null;
  await retry(() => dlqProducer.send({
    topic: DLQ_TOPIC,
    messages: [{
      key: message.key ? message.key.toString() : null,
      value: JSON.stringify({
        failed_at: new Date().toISOString(), group: groupId, topic, partition,
        offset: message.offset, error: reason, error_code: code || null, original_value: value,
      }),
    }],
  }), { service: SERVICE, label: 'dead-letter send' });
  log(SERVICE, 'dead-lettered', { groupId, topic, partition, offset: message.offset, error: reason, error_code: code || null, dlq: DLQ_TOPIC });
}

// Run one consumer group. A message is only committed after the sink succeeds or the
// message has been dead-lettered; transient failures are retried (at-least-once delivery).
async function runGroup(groupId, handler, topics = [TOPIC]) {
  const consumer = kafka.consumer({ groupId });
  await retry(() => consumer.connect(), { service: SERVICE, label: `${groupId} connect` });
  await retry(() => consumer.subscribe({ topics, fromBeginning: true }), { service: SERVICE, label: `${groupId} subscribe` });
  log(SERVICE, 'consumer started', { groupId, topics });

  await consumer.run({
    eachMessage: async ({ topic, partition, message, heartbeat }) => {
      let event;
      try {
        event = JSON.parse(message.value.toString());
      } catch (err) {
        await deadLetter(groupId, topic, partition, message, `unparseable JSON: ${err.message}`);
        return;
      }
      for (let attempt = 1; ; attempt++) {
        try {
          await handler(event, partition, message.offset, topic);
          log(SERVICE, 'delivered', { groupId, topic, id: event.transaction_id || event.batch_id, seq: event.seq, partition, offset: message.offset });
          return;
        } catch (err) {
          if (isPermanent(err)) {
            await deadLetter(groupId, topic, partition, message, err.message, err.code);
            return;
          }
          if (attempt === 1 || attempt % 10 === 0) {
            log(SERVICE, 'sink not ready, retrying', { groupId, attempt, error: err.message });
          }
          await sleep(3000);
          await heartbeat(); // keep group membership while the sink is down
        }
      }
    },
  });
  return consumer;
}

async function main() {
  await retry(() => pool.query(MIGRATION), { service: SERVICE, label: 'postgres migration' });
  log(SERVICE, 'schema migration applied');
  await retry(() => dlqProducer.connect(), { service: SERVICE, label: 'dead-letter producer connect' });

  const consumers = await Promise.all([
    runGroup('postgres-sink', toPostgresAny, [TOPIC, SETTLEMENT_TOPIC]),
    runGroup('splunk-sink', toSplunk, SPLUNK_TOPICS),
  ]);

  const stop = async () => {
    await Promise.all(consumers.map((c) => c.disconnect().catch(() => {})));
    await dlqProducer.disconnect().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) {
  main().catch((err) => {
    log(SERVICE, 'fatal', { error: err.message });
    process.exit(1);
  });
}

module.exports = { isPermanent, toPostgres, toPostgresSettlement, toPostgresAny, UPSERT, MIGRATION, INSERT_BATCH, INSERT_ITEM };
