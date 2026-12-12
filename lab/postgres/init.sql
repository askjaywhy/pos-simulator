-- POS Lab: downstream store for transactions streamed from Kafka.
-- Later (AWS week) this database plays the "on-prem source" for migration testing.

CREATE TABLE IF NOT EXISTS card_transactions (
    id              TEXT PRIMARY KEY,          -- simulator transaction id (UUID)
    txn_time        TIMESTAMPTZ NOT NULL,
    card_masked     TEXT NOT NULL,             -- last 4 only, never a full PAN
    card_brand      TEXT,
    amount          NUMERIC(12,2) NOT NULL,
    currency        CHAR(3) NOT NULL DEFAULT 'USD',
    merchant_id     TEXT,
    status          TEXT NOT NULL,             -- latest: APPROVED / DECLINED / AUTHORIZED / CAPTURED / REVERSED / fault statuses
    response_code   CHAR(2),                   -- ISO 8583 DE39; NULL when the terminal ended it (TERMINATED)
    response_text   TEXT,
    auth_code       TEXT,
    mti             CHAR(4),                   -- ISO 8583 message type
    kafka_partition INT,
    kafka_offset    BIGINT,
    captured_amount NUMERIC(12,2),             -- pre-auth capture: base + tip (amount stays the authorized amount)
    tip_amount      NUMERIC(12,2),
    refunded_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    seq             INT NOT NULL DEFAULT 1,    -- event version from tx-producer; the highest seq wins
    updated_at      TIMESTAMPTZ,               -- set when a later version (seq > 1) is applied
    batch_id        TEXT,                      -- event v3: batch that settled the sale / capture (NULL = not settled)
    batch_no        INT,
    settled_at      TIMESTAMPTZ,
    refunds_settled_amount NUMERIC(12,2) NOT NULL DEFAULT 0,  -- refunds of this transaction in a closed batch
    loaded_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Existing volumes get the same columns from the idempotent migration in services/sinks.js.

CREATE INDEX IF NOT EXISTS ix_card_txn_time   ON card_transactions (txn_time);
CREATE INDEX IF NOT EXISTS ix_card_txn_status ON card_transactions (status, response_code);
CREATE INDEX IF NOT EXISTS ix_card_txn_batch  ON card_transactions (batch_id);

-- Event v3: closed batches from topic pos.settlements (one row per batch, one per settled item).
-- UNIQUE (item_type, ref_id) mirrors the host's rule that nothing settles twice.
CREATE TABLE IF NOT EXISTS settlement_batches (
    batch_id        TEXT PRIMARY KEY,
    merchant_id     TEXT NOT NULL,
    terminal_id     TEXT,
    batch_no        INT NOT NULL,
    closed_at       TIMESTAMPTZ NOT NULL,
    item_count      INT NOT NULL,
    currency_totals JSONB NOT NULL,            -- per currency: sale/refund counts and amounts, net (as the host reported)
    kafka_partition INT,
    kafka_offset    BIGINT,
    loaded_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settlement_items (
    batch_id       TEXT NOT NULL REFERENCES settlement_batches (batch_id),
    item_type      TEXT NOT NULL,              -- sale (debit) | refund (credit)
    ref_id         TEXT NOT NULL,              -- transaction id for a sale, refund id for a refund
    transaction_id TEXT NOT NULL,
    card_brand     TEXT,
    currency       CHAR(3) NOT NULL,
    amount         NUMERIC(12,2) NOT NULL,
    item_time      TIMESTAMPTZ,
    UNIQUE (item_type, ref_id)
);
CREATE INDEX IF NOT EXISTS ix_settle_items_batch ON settlement_items (batch_id);
CREATE INDEX IF NOT EXISTS ix_settle_items_txn   ON settlement_items (transaction_id);

-- Reference table for DE39 response codes (join practice)
CREATE TABLE IF NOT EXISTS response_codes (
    code        CHAR(2) PRIMARY KEY,
    description TEXT NOT NULL,
    category    TEXT NOT NULL
);

INSERT INTO response_codes (code, description, category) VALUES
    ('00', 'Approved',            'approval'),
    ('10', 'Partial Approval',    'approval'),
    ('05', 'Do Not Honor',        'issuer decline'),
    ('41', 'Lost Card',           'fraud / pick-up'),
    ('43', 'Stolen Card',         'fraud / pick-up'),
    ('51', 'Insufficient Funds',  'issuer decline'),
    ('54', 'Expired Card',        'card status'),
    ('59', 'Suspected Fraud',     'fraud'),
    ('30', 'Format Error',        'terminal / format'),
    ('75', 'PIN Tries Exceeded',  'card status'),
    ('91', 'Issuer Inoperative',  'issuer unavailable'),
    ('96', 'System Malfunction',  'issuer unavailable'),
    ('Z3', 'Unable To Go Online', 'terminal / host timeout')
ON CONFLICT (code) DO NOTHING;
