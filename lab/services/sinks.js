// tx-sinks: two independent Kafka consumer groups reading pos.transactions.
//   postgres-sink -> upserts into card_transactions (latest version wins, by seq)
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
  INSERT INTO response_codes (code, description, category) VALUES
      ('10', 'Partial Approval',    'approval'),
      ('30', 'Format Error',        'terminal / format'),
      ('75', 'PIN Tries Exceeded',  'card status'),
      ('91', 'Issuer Inoperative',  'issuer unavailable'),
      ('96', 'System Malfunction',  'issuer unavailable'),
      ('Z3', 'Unable To Go Online', 'terminal / host timeout')
  ON CONFLICT (code) DO NOTHING;`;

// A newer version (higher seq) replaces an older one; a replayed older version is ignored.
// amount and txn_time stay as first published (the original sale / authorization).
const UPSERT = `
  INSERT INTO card_transactions
    (id, txn_time, card_masked, card_brand, amount, currency, merchant_id,
     status, response_code, response_text, auth_code, mti, kafka_partition, kafka_offset,
     captured_amount, tip_amount, refunded_amount, seq, updated_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
          CASE WHEN $18 > 1 THEN now() END)
  ON CONFLICT (id) DO UPDATE SET
     status = EXCLUDED.status,
     response_code = EXCLUDED.response_code,
     response_text = EXCLUDED.response_text,
     captured_amount = EXCLUDED.captured_amount,
     tip_amount = EXCLUDED.tip_amount,
     refunded_amount = EXCLUDED.refunded_amount,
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
  ]);
}

// Splunk sourcetype per Kafka topic
const SOURCETYPES = {
  'pos.transactions': 'pos:transaction',
  'pos.fraud.alerts': 'pos:fraud',
  'pos.disputes': 'pos:dispute',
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
          log(SERVICE, 'delivered', { groupId, topic, id: event.transaction_id, seq: event.seq, partition, offset: message.offset });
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
    runGroup('postgres-sink', toPostgres),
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

module.exports = { isPermanent, toPostgres, UPSERT, MIGRATION };
