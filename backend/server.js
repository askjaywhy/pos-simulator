const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const cors = require('cors');
const bodyParser = require('body-parser');
const {
  EMVTags, ISO8583Message, EMVTransaction, isCardExpired, simNow,
  currencyNumeric, CURRENCIES, buildFollowUpMessage, additionalAmount, buildCompletionResponse,
  buildReversalResponse, buildRefundResponse, buildIncrementalResponse, maskPan, retrievalRef, buildReconciliation, buildReconciliationResponse
} = require('./emv-iso8583');
const { buildClearingFile } = require('./clearing-file');
const isoPack = require('./iso8583-pack');
const { testCardExpiryInfo } = require('./test-expiry');
const { FAULTS, listFaults, buildTrace, TTQ, TERMINAL_ERRORS } = require('./apdu-trace');
const decoder = require('./emv-decoder');
const terminalConfig = require('./terminal-config');
const { formatDeviceLog } = require('./device-log');

// Opt-in POS entry modes: DE22 (n3) and tag 9F39. Sent only when the request supplies entry_mode.
const ENTRY_MODES = {
  chip: { de22: '051', tag9F39: '05' },
  contactless: { de22: '071', tag9F39: '07' },
  swipe: { de22: '901', tag9F39: null },
  fallback: { de22: '801', tag9F39: null }
};

// Opt-in capture modes on /process. sale (default) = today's behavior. preauth = restaurant tab:
// the approval is stored as AUTHORIZED and settled later by POST /:id/capture (0220, with tip).
const CAPTURE_MODES = ['sale', 'preauth'];

// Tip tolerance: a capture (base + tip) may exceed the authorized amount by at most this percent.
// Env var, not a terminal-profile key (terminal-config.spec asserts the exact default profile).
const TIP_TOLERANCE_PCT = (() => {
  const v = Number(process.env.TIP_TOLERANCE_PCT);
  return Number.isInteger(v) && v >= 0 && v <= 100 ? v : 20;
})();

// Prepaid test card with a fixed available balance (stateless: every transaction sees the full
// balance). Over the balance it declines 51, or, when the request opts in with partial_auth: true,
// it is approved for the balance with DE39 10 (partial approval). Kept out of TEST_CARDS:
// SimulatorApiTest pins six published cards and the UI dropdown reads that list.
const PREPAID_CARDS = {
  '4000000000000606': { balance_minor: 2500, description: 'Prepaid, available balance 25.00' }
};

// C1: issuer-side card status. The simulator recognises a card again by a PAN token (HMAC-SHA256
// of the PAN), never by storing the PAN. Deterministic default key so tokens survive restarts;
// a lab key, not a secret. Override with PAN_TOKEN_KEY.
const PAN_TOKEN_KEY = process.env.PAN_TOKEN_KEY || 'pos-sim-dev-pan-token-key';
function panToken(pan) {
  return crypto.createHmac('sha256', PAN_TOKEN_KEY).update(pan).digest('hex');
}
const BLOCK_DECLINE = { code: '59', reason: 'Card blocked (suspected fraud)' };

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// In-memory SQLite database
const db = new sqlite3.Database(':memory:');

// Database initialization
function initializeDatabase() {
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      // Create transactions table
      db.run(`
        CREATE TABLE IF NOT EXISTS transactions (
          id TEXT PRIMARY KEY,
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
          card_number_masked TEXT,
          card_brand TEXT,
          exp_date TEXT,
          amount REAL,
          currency TEXT DEFAULT 'USD',
          merchant_id TEXT,
          description TEXT,
          status TEXT,
          response_code TEXT,
          auth_code TEXT,
          emv_tags TEXT,
          iso8583_message TEXT,
          iso8583_response TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });

      // Create refunds table (DEF-007): one row per refund, amounts in minor units for exact sums
      db.run(`
        CREATE TABLE IF NOT EXISTS refunds (
          id TEXT PRIMARY KEY,
          transaction_id TEXT NOT NULL,
          amount REAL,
          amount_minor INTEGER NOT NULL,
          timestamp TEXT,
          iso8583_message TEXT,
          iso8583_response TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });

      // Reversals: one per transaction (0400). An APPROVED transaction with no refunds can be
      // reversed; its status becomes REVERSED, so it can't then be refunded or reversed again.
      db.run(`
        CREATE TABLE IF NOT EXISTS reversals (
          id TEXT PRIMARY KEY,
          transaction_id TEXT NOT NULL UNIQUE,
          amount_minor INTEGER NOT NULL,
          timestamp TEXT,
          iso8583_message TEXT,
          iso8583_response TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });

      // Captures (pre-auth completions): one per AUTHORIZED transaction. The 0220 carries the final
      // amount (base + tip, DE4) and the tip (DE54); the transaction becomes CAPTURED.
      db.run(`
        CREATE TABLE IF NOT EXISTS captures (
          id TEXT PRIMARY KEY,
          transaction_id TEXT NOT NULL UNIQUE,
          base_minor INTEGER NOT NULL,
          tip_minor INTEGER NOT NULL,
          total_minor INTEGER NOT NULL,
          timestamp TEXT,
          iso8583_message TEXT,
          iso8583_response TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });

      // Split-tender orders: one check paid by several tenders (cards and/or cash). Card tenders are
      // ordinary transactions; the link lives only in order_tenders, so transactions rows and
      // /history keep their shape. Cash never enters transactions (no ISO message).
      db.run(`
        CREATE TABLE IF NOT EXISTS orders (
          id TEXT PRIMARY KEY,
          total_minor INTEGER NOT NULL,
          currency TEXT NOT NULL,
          merchant_id TEXT,
          description TEXT,
          status TEXT NOT NULL,
          created_at TEXT,
          updated_at TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });
      db.run(`
        CREATE TABLE IF NOT EXISTS order_tenders (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          tender_type TEXT NOT NULL,
          transaction_id TEXT UNIQUE,
          requested_minor INTEGER NOT NULL,
          approved_minor INTEGER NOT NULL,
          change_minor INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          response_code TEXT,
          timestamp TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });

      // Incremental authorizations on an open tab (AUTHORIZED pre-auth): one row per request,
      // approved or declined. An approval raises transactions.amount to the new authorized total.
      db.run(`
        CREATE TABLE IF NOT EXISTS incrementals (
          id TEXT PRIMARY KEY,
          transaction_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          amount_minor INTEGER NOT NULL,
          response_code TEXT NOT NULL,
          timestamp TEXT,
          iso8583_message TEXT,
          iso8583_response TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });

      // C1: PAN token per transaction (lets a block be placed from a transaction id), and the
      // issuer's card blocks keyed by token. At most one active block per token.
      db.run(`
        CREATE TABLE IF NOT EXISTS pan_tokens (
          transaction_id TEXT PRIMARY KEY,
          token TEXT NOT NULL
        )
      `, (err) => {
        if (err) reject(err);
      });
      db.run(`
        CREATE TABLE IF NOT EXISTS card_blocks (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL,
          card_masked TEXT NOT NULL,
          card_brand TEXT,
          reason TEXT NOT NULL,
          source TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          released_at TEXT,
          released_by TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });
      db.run('CREATE UNIQUE INDEX IF NOT EXISTS ux_card_blocks_active ON card_blocks (token) WHERE active = 1', (err) => {
        if (err) reject(err);
      });

      // Batch settlement: a close freezes what settles for one merchant (batch_items), with
      // totals, an 0500/0510 per currency and a clearing file. Items are assigned at close time
      // only, so authorization never changes; UNIQUE(item_type, ref_id) stops double settlement.
      db.run(`
        CREATE TABLE IF NOT EXISTS batches (
          id TEXT PRIMARY KEY,
          merchant_id TEXT NOT NULL,
          terminal_id TEXT NOT NULL,
          batch_no INTEGER NOT NULL,
          status TEXT NOT NULL,
          closed_at TEXT NOT NULL,
          summary TEXT NOT NULL,
          clearing_file TEXT NOT NULL,
          UNIQUE (merchant_id, batch_no)
        )
      `, (err) => {
        if (err) reject(err);
      });
      db.run(`
        CREATE TABLE IF NOT EXISTS batch_items (
          batch_id TEXT NOT NULL,
          item_type TEXT NOT NULL,
          ref_id TEXT NOT NULL,
          transaction_id TEXT NOT NULL,
          card_brand TEXT,
          currency TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          item_time TEXT,
          UNIQUE (item_type, ref_id)
        )
      `, (err) => {
        if (err) reject(err);
      });

      // APDU traces: one per transaction (card <-> terminal dialogue, host events, terminal decision).
      // Kept out of the transactions table so existing rows and responses keep their shape.
      db.run(`
        CREATE TABLE IF NOT EXISTS apdu_traces (
          transaction_id TEXT PRIMARY KEY,
          fault TEXT,
          trace TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });

      // Create decline rules table
      db.run(`
        CREATE TABLE IF NOT EXISTS decline_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          card_pattern TEXT UNIQUE,
          response_code TEXT,
          decline_reason TEXT
        )
      `, (err) => {
        if (err) reject(err);
      });

      // Insert default decline rules
      const declineRules = [
        ['4000000000000002', '51', 'Insufficient Funds'],
        ['4000000000009987', '41', 'Lost Card'],
        ['4000000000000010', '54', 'Expired Card'],
        ['5105105105105100', '05', 'Generic Decline']
      ];

      declineRules.forEach(rule => {
        db.run(`
          INSERT OR IGNORE INTO decline_rules (card_pattern, response_code, decline_reason)
          VALUES (?, ?, ?)
        `, rule, (err) => {
          if (err && !err.message.includes('UNIQUE')) reject(err);
        });
      });

      resolve();
    });
  });
}

// Luhn Algorithm validation
function validateLuhn(cardNumber) {
  let sum = 0;
  let isEven = false;

  for (let i = cardNumber.length - 1; i >= 0; i--) {
    let digit = parseInt(cardNumber[i], 10);

    if (isEven) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }

    sum += digit;
    isEven = !isEven;
  }

  return sum % 10 === 0;
}

// Get card brand
function getCardBrand(cardNumber) {
  const cardPatterns = {
    'VISA': /^4[0-9]{12}(?:[0-9]{3})?$/,
    'MASTERCARD': /^5[1-5][0-9]{14}$/,
    'AMEX': /^3[47][0-9]{13}$/,
    'DISCOVER': /^6(?:011|5[0-9]{2})[0-9]{12}$/
  };

  for (const [brand, pattern] of Object.entries(cardPatterns)) {
    if (pattern.test(cardNumber)) return brand;
  }
  return 'UNKNOWN';
}

// Mask card number
// DEF-006: a positive decimal with at most 2 places that fits DE4 (n12, minor units).
// Checked on the decimal text, so 0.001, 19.999, -5, "abc" and 1e21 are all rejected.
// Returns the amount in minor units (cents), or null if invalid. Used by payments and refunds.
function parseAmountMinor(amount) {
  const text = typeof amount === 'number' || typeof amount === 'string' ? String(amount).trim() : '';
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const minor = Math.round(Number(text) * 100);
  return minor > 0 && minor <= 999999999999 ? minor : null;
}

function maskCardNumber(cardNumber) {
  return '•••• ' + cardNumber.slice(-4);
}

// Test cards for reference. Expiry: TEST_EXP env, else rolling December of (year + 2);
// see test-expiry.js. Fixed at startup, like the rest of the in-memory state.
const TEST_EXP_INFO = testCardExpiryInfo();
const TEST_EXP = TEST_EXP_INFO.exp;
const TEST_CARDS = [
  { number: '4111111111111111', exp: TEST_EXP, cvv: '123', status: 'APPROVED', brand: 'VISA' },
  { number: '5555555555554444', exp: TEST_EXP, cvv: '123', status: 'APPROVED', brand: 'MASTERCARD' },
  { number: '378282246310005', exp: TEST_EXP, cvv: '123', status: 'APPROVED', brand: 'AMEX' },
  { number: '6011111111111117', exp: TEST_EXP, cvv: '123', status: 'APPROVED', brand: 'DISCOVER' },
  { number: '4000000000000002', exp: TEST_EXP, cvv: '123', status: 'DECLINED', reason: 'Insufficient Funds' },
  { number: '4000000000009987', exp: TEST_EXP, cvv: '123', status: 'DECLINED', reason: 'Lost Card' }
];

// Routes

// Health check
app.get('/api/health', (req, res) => {
  // test_card_exp: the test-card expiry (TEST_EXP rule), for clients that can't import
  // backend/test-expiry.js (Newman, the lab, the Java tests). No PANs here, unlike /test-cards.
  res.json({ status: 'healthy', timestamp: new Date().toISOString(), test_card_exp: TEST_EXP });
});

// Get test cards
app.get('/api/test-cards', (req, res) => {
  res.json({ cards: TEST_CARDS });
});

// Get EMV tags reference
app.get('/api/emv-tags', (req, res) => {
  const emvTags = new EMVTags();
  res.json({ tags: emvTags.getAll(), total: Object.keys(emvTags.getAll()).length });
});

// Get ISO 8583 fields reference
app.get('/api/iso8583-fields', (req, res) => {
  const iso8583 = new ISO8583Message();
  res.json({ fields: iso8583.getFields(), total: Object.keys(iso8583.getFields()).length });
});

// Inspect field 55 for a given scheme (visa/mastercard/amex/discover)
app.get('/api/field55/inspect', (req, res) => {
  const scheme = (req.query.scheme || 'visa').toLowerCase();
  const cfg = terminalConfig.get();
  const tx = new EMVTransaction('demo', '4111111111111111', 12.34, scheme, 'contact', { terminalId: cfg.terminal_id, countryCode: cfg.country_code });

  res.json({
    scheme,
    emv: tx.getEMVData(),
    iso8583: tx.getISO8583Data(),
    field55: tx.getField55Pretty()
  });
});

// Process transaction. The handler body is processPayment(input, res), so split-tender orders
// (POST /api/orders/:id/tenders) run card tenders through exactly the same path.
app.post('/api/transactions/process', (req, res) => processPayment(req.body || {}, res));

function processPayment(input, res) {
  const cfg = terminalConfig.get();
  const { card_number, exp_date, cvv, amount, currency = 'USD', merchant_id: merchantIdIn, description = 'Payment', fault, entry_mode, capture_mode, partial_auth } = input;
  // Default merchant comes from the terminal profile (MERCHANT01 unless changed)
  const merchant_id = merchantIdIn === undefined ? cfg.merchant_id : merchantIdIn;

  // Validation
  if (!card_number || !exp_date || !cvv || !amount) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Validate card number
  if (!validateLuhn(card_number.replace(/\s/g, ''))) {
    return res.status(400).json({ error: 'Invalid card number (Luhn check failed)' });
  }

  // Validate expiration date
  if (!/^\d{2}\/\d{2}$/.test(exp_date)) {
    return res.status(400).json({ error: 'Invalid expiration date format (MM/YY)' });
  }

  // DEF-004: the month must be 01-12
  const expMonth = parseInt(exp_date.slice(0, 2), 10);
  if (expMonth < 1 || expMonth > 12) {
    return res.status(400).json({ error: 'Invalid expiration month (01-12)' });
  }

  // DEF-006: amount must be a positive decimal with at most 2 places that fits DE4 (see parseAmountMinor)
  if (parseAmountMinor(amount) === null) {
    return res.status(400).json({ error: 'Invalid amount: must be a positive number with at most 2 decimal places' });
  }

  // DE49 comes from the request's currency (ISO 4217 alpha), 2-decimal currencies only
  if (currencyNumeric(currency) === null) {
    return res.status(400).json({ error: `Unsupported currency (supported: ${Object.keys(CURRENCIES).join(', ')})` });
  }
  const currencyCode = currency.trim().toUpperCase();

  // Opt-in fault injection (see GET /api/faults). Absent/empty = normal processing.
  const faultName = fault === undefined || fault === null || fault === '' ? null : String(fault).trim().toLowerCase();
  if (faultName && !FAULTS[faultName]) {
    return res.status(400).json({ error: `Unknown fault (supported: ${Object.keys(FAULTS).join(', ')})` });
  }

  // Opt-in entry mode. Absent/empty = today's behavior (contact trace, no DE22, no 9F39).
  const entryMode = entry_mode === undefined || entry_mode === null || entry_mode === '' ? null : String(entry_mode).trim().toLowerCase();
  if (entryMode && !ENTRY_MODES[entryMode]) {
    return res.status(400).json({ error: `Unsupported entry_mode (supported: ${Object.keys(ENTRY_MODES).join(', ')})` });
  }

  // Opt-in capture mode. Absent/empty/sale = today's behavior.
  const captureModeIn = capture_mode === undefined || capture_mode === null || capture_mode === '' ? 'sale' : String(capture_mode).trim().toLowerCase();
  if (!CAPTURE_MODES.includes(captureModeIn)) {
    return res.status(400).json({ error: `Unsupported capture_mode (supported: ${CAPTURE_MODES.join(', ')})` });
  }
  const preauth = captureModeIn === 'preauth';

  // Opt-in partial approval support (the terminal accepts DE39 10 for less than requested).
  // Absent/null = today's behavior. Must be a JSON boolean.
  const partialAuthSupplied = partial_auth !== undefined && partial_auth !== null;
  if (partialAuthSupplied && typeof partial_auth !== 'boolean') {
    return res.status(400).json({ error: 'partial_auth must be true or false' });
  }
  const partialAuth = partial_auth === true;
  if (partialAuth && preauth) {
    return res.status(400).json({ error: 'partial_auth is not supported with capture_mode preauth' });
  }

  const cleanCardNumber = card_number.replace(/\s/g, '');
  const cardBrand = getCardBrand(cleanCardNumber);
  const transactionId = uuidv4();
  const timestamp = new Date().toISOString();
  const token = panToken(cleanCardNumber);

  // Check decline rules, then the issuer's card status (C1)
  hostLookup(cleanCardNumber, token,
    (err, row, block) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }

      // Create EMV transaction
      const transaction = new EMVTransaction(
        transactionId,
        cleanCardNumber,
        amount,
        cardBrand.toLowerCase(),
        'contact',
        { currency: currencyCode, merchantId: merchant_id, terminalId: cfg.terminal_id, countryCode: cfg.country_code, now: simNow() }
      );

      let status, responseCode, declineReason, authCode;
      let partialMinor = null;
      const requestedMinor = parseAmountMinor(amount);
      const expired = !row && !block && isCardExpired(exp_date);

      if (row) {
        status = 'DECLINED';
        responseCode = row.response_code;
        declineReason = row.decline_reason;
        authCode = null;
      } else if (block) {
        // C1: an exact-PAN decline rule wins; otherwise a blocked card is declined 59
        status = 'DECLINED';
        responseCode = BLOCK_DECLINE.code;
        declineReason = BLOCK_DECLINE.reason;
        authCode = null;
      } else if (expired) {
        // DEF-005: an exact-PAN decline rule wins; otherwise an expired card is declined 54
        status = 'DECLINED';
        responseCode = '54';
        declineReason = 'Expired Card';
        authCode = null;
      } else if (PREPAID_CARDS[cleanCardNumber] && requestedMinor > PREPAID_CARDS[cleanCardNumber].balance_minor && !partialAuth) {
        // Prepaid over its balance, and the terminal doesn't accept partial approvals
        status = 'DECLINED';
        responseCode = '51';
        declineReason = 'Insufficient Funds';
        authCode = null;
      } else if (PREPAID_CARDS[cleanCardNumber] && requestedMinor > PREPAID_CARDS[cleanCardNumber].balance_minor) {
        // Partial approval: approved for the available balance, DE39 10
        status = 'APPROVED';
        responseCode = '10';
        declineReason = null;
        authCode = 'AUTH' + transactionId.substring(0, 6).toUpperCase();
        partialMinor = PREPAID_CARDS[cleanCardNumber].balance_minor;
      } else {
        status = 'APPROVED';
        responseCode = '00';
        declineReason = null;
        authCode = 'AUTH' + transactionId.substring(0, 6).toUpperCase();
      }

      // Card <-> terminal trace around the host decision. With no fault (or a fault that can't
      // apply) the trace only explains the decision above; it never changes it.
      const preTags = transaction.getEMVData().tags;
      const trace = buildTrace({
        transactionId,
        scheme: cardBrand.toLowerCase(),
        aid: preTags['9F06'].value,
        pan: cleanCardNumber,
        exp: exp_date,
        amountMinor: parseAmountMinor(amount),
        currencyNumeric: currencyNumeric(currencyCode),
        country: preTags['9F1A'].value,
        date: preTags['9A'].value,
        un: preTags['9F37'].value,
        stan: transaction.stan,
        cryptogram: preTags['9F26'].value,
        expired: Boolean(expired),
        host: { responseCode },
        fault: faultName,
        now: simNow(),
        entryMode,
        config: cfg
      });

      // The trace overrides the host decision when a fault applied, or when the terminal ended the
      // transaction itself (TERMINATED: AID not in profile, contactless limit, chip card swiped).
      const faultApplied = Boolean(faultName && trace.fault_applied);
      if (faultApplied || trace.outcome.status === 'TERMINATED') {
        status = trace.outcome.status;
        responseCode = trace.outcome.response_code;
        if (status === 'TERMINATED') {
          const r = trace.outcome.reason || 'transaction terminated by the terminal';
          declineReason = r.charAt(0).toUpperCase() + r.slice(1);
        } else {
          declineReason = FAULT_DECLINE_REASONS[status] || FAULT_DECLINE_REASONS[responseCode] || declineReason;
        }
        if (responseCode !== '00') authCode = null;
      }

      // Pre-auth: the same 0100/0110 as a sale; an approval opens a tab (AUTHORIZED) to capture later.
      if (preauth && status === 'APPROVED') status = 'AUTHORIZED';

      // Opt-in entry mode: DE22, 9F39 (chip/contactless), 9F66 TTQ (contactless)
      if (entryMode) {
        const em = ENTRY_MODES[entryMode];
        transaction.setEntryData({ posEntryMode: em.de22, entryModeTag: em.tag9F39, ttq: entryMode === 'contactless' ? TTQ : null });
      }
      // Magnetic stripe: no ICC data in the 0100/0110
      if (!trace.chip_data) transaction.removeICCData();

      // B2: DE55 95/9B carry the terminal's results at 1st GENERATE AC, as in the trace.
      if (trace.first_gen_ac) transaction.setTerminalResults(trace.first_gen_ac);

      // DEF-002: DE39 and tag 8A must reflect the decision, not a hard-coded 00.
      // The auth code becomes DE38 in the 0110 response.
      if (responseCode) transaction.setAuthorizationResult(responseCode, authCode);

      // Partial approval: only while the issuer's 10 stands (a fault outcome keeps DE39 10 when it
      // happened after the approval, e.g. card_removed). The 0110 DE4 and the stored amount are the
      // approved amount; the 0100 keeps the requested amount.
      const partial = partialMinor !== null && responseCode === '10';
      if (partial) transaction.setApprovedAmount(partialMinor);
      const storedAmount = partial ? partialMinor / 100 : amount;

      // malformed_tlv: the packer drops the last 2 bytes of DE55 in the 0100 (emv.tlv_hex stays intact)
      if (faultApplied && faultName === 'malformed_tlv') {
        const de55 = transaction.iso8583Message.fields['55'];
        transaction.iso8583Message.fields['55'] = de55.slice(0, -4);
      }

      const emvData = trace.chip_data ? transaction.getEMVData() : null;
      const terminated = status === 'TERMINATED';
      const noHostResponse = terminated || (faultApplied && faultName === 'host_timeout');
      const isoData = terminated ? null : transaction.getISO8583Data();
      const isoResponse = noHostResponse ? null : transaction.getResponseISO8583Data();
      const msgOut = (m) => (m ? { mti: m.mti, fields: m.fields, hex_message: m.hex_message } : null);

      // Store in database
      db.run(
        `INSERT INTO transactions (
          id, card_number_masked, card_brand, exp_date, amount,
          currency, merchant_id, description, status, response_code,
          auth_code, emv_tags, iso8583_message, iso8583_response
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          transactionId,
          maskCardNumber(cleanCardNumber),
          cardBrand,
          exp_date,
          storedAmount,
          currencyCode,
          merchant_id,
          description,
          status,
          responseCode,
          authCode,
          JSON.stringify(emvData),
          JSON.stringify(isoData),
          JSON.stringify(isoResponse)
        ],
        (err) => {
          if (err) {
            return res.status(500).json({ error: 'Failed to store transaction' });
          }

          const storedTrace = {
            interface: trace.interface,
            ...(trace.kernel ? { kernel: trace.kernel } : {}),
            entry_mode: entryMode,
            scheme: cardBrand.toLowerCase(),
            aid: preTags['9F06'].value,
            fault: faultName ? { name: faultName, applied: faultApplied, note: trace.fault_note, sdk_error: FAULTS[faultName].sdk_error } : null,
            outcome: { ...trace.outcome, status, response_code: responseCode },
            summary: trace.summary,
            steps: trace.steps,
            log: trace.log,
            log_entries: trace.log_entries,
            terminal: cfg
          };

          db.run('INSERT INTO pan_tokens (transaction_id, token) VALUES (?, ?)', [transactionId, token], (errP) => {
          if (errP) {
            return res.status(500).json({ error: 'Failed to store PAN token' });
          }
          db.run('INSERT INTO apdu_traces (transaction_id, fault, trace) VALUES (?, ?, ?)',
            [transactionId, faultName, JSON.stringify(storedTrace)], (errT) => {
              if (errT) {
                return res.status(500).json({ error: 'Failed to store APDU trace' });
              }

              const body = {
                success: status === 'APPROVED' || status === 'AUTHORIZED',
                transaction_id: transactionId,
                status: status,
                response_code: responseCode,
                decline_reason: declineReason,
                auth_code: authCode,
                amount: storedAmount,
                currency: currencyCode,
                timestamp: timestamp,
                card_masked: maskCardNumber(cleanCardNumber),
                card_brand: cardBrand,
                emv: emvData ? {
                  tags: emvData.tags,
                  tlv_hex: emvData.tlv_hex
                } : null,
                iso8583: msgOut(isoData),
                iso8583_response: msgOut(isoResponse)
              };

              // Default path: the response is exactly as before. Requests with a fault, entry_mode or
              // capture_mode preauth, and terminal-ended transactions, get extra keys.
              const sdkError = trace.outcome.sdk_error || null;
              if (!faultName && !entryMode && !sdkError && !preauth && !partialAuthSupplied) return res.json(body);

              if (entryMode) body.entry_mode = entryMode;
              if (partialAuthSupplied) {
                body.partial_auth = partialAuth;
                body.requested_amount = requestedMinor / 100;
                body.approved_amount = partial ? partialMinor / 100 : (status === 'APPROVED' ? requestedMinor / 100 : 0);
                body.balance_remaining = (requestedMinor - (partial ? partialMinor : (status === 'APPROVED' ? requestedMinor : 0))) / 100;
              }
              if (preauth) {
                body.capture_mode = 'preauth';
                body.tip_tolerance_percent = TIP_TOLERANCE_PCT;
                if (status === 'AUTHORIZED') body.capture = `/api/transactions/${transactionId}/capture`;
              }
              if (sdkError) body.sdk_error = sdkError;
              if (faultName) {
                body.fault = {
                  name: faultName,
                  applied: faultApplied,
                  sdk_error: FAULTS[faultName].sdk_error,
                  description: FAULTS[faultName].description,
                  note: trace.fault_note
                };
              }
              body.apdu_trace = `/api/transactions/${transactionId}/apdu-trace`;
              body.device_log = `/api/transactions/${transactionId}/device-log`;

              if (!(faultApplied && trace.outcome.reversal_required)) return res.json(body);

              // Terminal-initiated reversal (0400) for an auth the card or host flow did not complete
              // (for a partial approval, the amount the issuer actually approved)
              const amountMinor = partial ? partialMinor : parseAmountMinor(amount);
              const reversalId = uuidv4();
              const revIso = buildFollowUpMessage({
                mti: '0400',
                processingCode: '000000',
                amountMinor,
                originalTransactionId: transactionId,
                originalFields: isoData.fields
              });
              const revRsp = buildReversalResponse(revIso);
              db.run('INSERT INTO reversals (id, transaction_id, amount_minor, timestamp, iso8583_message, iso8583_response) VALUES (?, ?, ?, ?, ?, ?)',
                [reversalId, transactionId, amountMinor, new Date().toISOString(), JSON.stringify(revIso), JSON.stringify(revRsp)], (errR) => {
                  if (errR) {
                    return res.status(500).json({ error: 'Failed to store reversal' });
                  }
                  body.reversal = { reversal_id: reversalId, reason: 'terminal_initiated', iso8583: revIso, iso8583_response: revRsp };
                  res.json(body);
                });
            });
          });
        }
      );
    }
  );
}

// Host lookups before the decision: exact-PAN decline rule, then the card's active block (C1)
function hostLookup(pan, token, cb) {
  db.get('SELECT * FROM decline_rules WHERE card_pattern = ?', [pan], (err, row) => {
    if (err) return cb(err);
    db.get('SELECT * FROM card_blocks WHERE token = ? AND active = 1', [token], (errB, block) => {
      if (errB) return cb(errB);
      cb(null, row, block || null);
    });
  });
}

// Decline reasons for fault outcomes (by status first, then by response code)
const FAULT_DECLINE_REASONS = {
  TIMEOUT_REVERSED: 'Unable to go online (host timeout); authorization reversed',
  DECLINED_BY_CARD: 'Card declined after issuer approval (issuer authentication failed); authorization reversed',
  CARD_REMOVED_REVERSED: 'Card removed before completion; authorization reversed',
  '30': 'Format error (ICC data could not be parsed)',
  '75': 'Allowable number of PIN tries exceeded',
  '91': 'Issuer or switch inoperative',
  '96': 'System malfunction'
};

// Stored JSON columns -> objects
function parseRow(row) {
  return {
    ...row,
    emv_tags: JSON.parse(row.emv_tags),
    iso8583_message: JSON.parse(row.iso8583_message),
    iso8583_response: row.iso8583_response ? JSON.parse(row.iso8583_response) : null
  };
}

// Get transaction history (must be registered before /:id, or Express matches "history" as an id)
app.get('/api/transactions/history', (req, res) => {
  db.all(
    'SELECT * FROM transactions ORDER BY timestamp DESC LIMIT 50',
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }

      res.json({
        transactions: rows.map(parseRow)
      });
    }
  );
});

// Get transaction details
app.get('/api/transactions/:id', (req, res) => {
  db.get(
    'SELECT * FROM transactions WHERE id = ?',
    [req.params.id],
    (err, row) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      if (!row) {
        return res.status(404).json({ error: 'Transaction not found' });
      }

      res.json(parseRow(row));
    }
  );
});

// Get transaction EMV data
app.get('/api/transactions/:id/emv', (req, res) => {
  db.get(
    'SELECT id, emv_tags FROM transactions WHERE id = ?',
    [req.params.id],
    (err, row) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      if (!row) {
        return res.status(404).json({ error: 'Transaction not found' });
      }

      res.json({
        transaction_id: row.id,
        emv: JSON.parse(row.emv_tags)
      });
    }
  );
});

// Get transaction ISO 8583 data
app.get('/api/transactions/:id/iso8583', (req, res) => {
  db.get(
    'SELECT id, iso8583_message, iso8583_response FROM transactions WHERE id = ?',
    [req.params.id],
    (err, row) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      if (!row) {
        return res.status(404).json({ error: 'Transaction not found' });
      }

      res.json({
        transaction_id: row.id,
        iso8583: JSON.parse(row.iso8583_message),
        response: row.iso8583_response ? JSON.parse(row.iso8583_response) : null
      });
    }
  );
});

// Binary packing (POSSIM-BIN v1, backend/iso8583-pack.js): every stored message of a transaction,
// packed on request (nothing new is stored; hex_message is unchanged). DE2 is the stored truncated
// PAN, so masked digits pack as F nibbles and no packed message holds a full PAN.
const packOne = (role, m) => {
  const p = isoPack.pack(m);
  return { role, mti: p.mti, length: p.length, header_hex: p.header_hex, packed_hex: p.packed_hex, layout: p.layout };
};

app.get('/api/transactions/:id/iso8583/packed', async (req, res) => {
  try {
    const row = await dbGet('SELECT id, iso8583_message, iso8583_response FROM transactions WHERE id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Transaction not found' });
    const parse = (t) => (t ? JSON.parse(t) : null);
    const messages = [];
    const add = (role, m) => { if (m && m.mti) messages.push(packOne(role, m)); };
    add('authorization request', parse(row.iso8583_message));
    add('authorization response', parse(row.iso8583_response));
    const incs = await dbAll('SELECT iso8583_message, iso8583_response FROM incrementals WHERE transaction_id = ? ORDER BY seq', [row.id]);
    for (const i of incs) { add('incremental request', parse(i.iso8583_message)); add('incremental response', parse(i.iso8583_response)); }
    const cap = await dbGet('SELECT iso8583_message, iso8583_response FROM captures WHERE transaction_id = ?', [row.id]);
    if (cap) { add('completion (capture)', parse(cap.iso8583_message)); add('completion response', parse(cap.iso8583_response)); }
    const refunds = await dbAll('SELECT iso8583_message, iso8583_response FROM refunds WHERE transaction_id = ? ORDER BY timestamp, id', [row.id]);
    for (const r of refunds) { add('refund', parse(r.iso8583_message)); add('refund response', parse(r.iso8583_response)); }
    const rev = await dbGet('SELECT iso8583_message, iso8583_response FROM reversals WHERE transaction_id = ?', [row.id]);
    if (rev) { add('reversal', parse(rev.iso8583_message)); add('reversal response', parse(rev.iso8583_response)); }
    res.json({ transaction_id: row.id, profile: isoPack.PROFILE, messages });
  } catch (e) {
    if (e instanceof isoPack.PackError) return res.status(500).json({ error: `Could not pack a stored message: ${e.message}` });
    res.status(500).json({ error: 'Database error' });
  }
});

// Refunds (DEF-007): APPROVED transactions only, persisted, total capped at the original amount.
// Body (optional): { "amount": 25.50 }. Omitted = refund whatever is still refundable.
// Refunds and reversals are serialized in-process so two concurrent requests can't both pass
// the cap/status checks. Each refund builds a 0200 (DE3 200000); a reversal builds a 0400.
let refundLock = Promise.resolve();
function withRefundLock(work) {
  const run = refundLock.then(() => new Promise((release) => work(release)));
  refundLock = run.catch(() => {});
  return run;
}

app.post('/api/transactions/:id/refund', (req, res) => {
  withRefundLock((release) => {
    const reply = (code, body) => { release(); res.status(code).json(body); };

    db.get('SELECT * FROM transactions WHERE id = ?', [req.params.id], (err, row) => {
      if (err) return reply(500, { error: 'Database error' });
      if (!row) return reply(404, { error: 'Transaction not found' });
      if (row.status === 'AUTHORIZED') {
        return reply(422, { error: 'Capture or void the authorization before refunding', status: row.status });
      }
      // The exact message below is pinned by refunds.spec.js and SimulatorApiTest: keep it.
      if (row.status !== 'APPROVED' && row.status !== 'CAPTURED') {
        return reply(422, { error: 'Only APPROVED transactions can be refunded', status: row.status });
      }

      // A card tender of an order that isn't PAID yet: void the order instead (keeps its balance true)
      orderOfTransaction(row.id, (errO, order) => {
        if (errO) return reply(500, { error: 'Database error' });
        if (order && order.status !== 'PAID') {
          return reply(422, { error: `Tender belongs to order ${order.id}; void the order`, order_id: order.id, order_status: order.status });
        }

      refundableMinor(row, (errC, originalMinor) => {
        if (errC) return reply(500, { error: 'Database error' });
      db.get('SELECT COALESCE(SUM(amount_minor), 0) AS refunded FROM refunds WHERE transaction_id = ?',
        [row.id], (err2, sum) => {
          if (err2) return reply(500, { error: 'Database error' });

          const remainingMinor = originalMinor - sum.refunded;
          const body = req.body || {};
          const hasAmount = body.amount !== undefined && body.amount !== null && body.amount !== '';
          const requestedMinor = hasAmount ? parseAmountMinor(body.amount) : remainingMinor;

          if (hasAmount && requestedMinor === null) {
            return reply(400, { error: 'Invalid amount: must be a positive number with at most 2 decimal places' });
          }
          if (requestedMinor <= 0 || requestedMinor > remainingMinor) {
            return reply(409, { error: 'Refund exceeds remaining refundable amount', remaining_amount: remainingMinor / 100 });
          }

          const refundId = uuidv4();
          const timestamp = new Date().toISOString();
          const iso = buildFollowUpMessage({
            mti: '0200',
            processingCode: '200000',
            amountMinor: requestedMinor,
            originalTransactionId: row.id,
            originalFields: JSON.parse(row.iso8583_message).fields
          });
          // 0210 from the host; DE38 = the refund's approval code (first 6 of its id, as the 0110 uses the sale's)
          const rsp = buildRefundResponse(iso, refundId.replace(/[^0-9a-zA-Z]/g, '').slice(0, 6).toUpperCase());
          db.run('INSERT INTO refunds (id, transaction_id, amount, amount_minor, timestamp, iso8583_message, iso8583_response) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [refundId, row.id, requestedMinor / 100, requestedMinor, timestamp, JSON.stringify(iso), JSON.stringify(rsp)], (err3) => {
              if (err3) return reply(500, { error: 'Failed to store refund' });
              const leftMinor = remainingMinor - requestedMinor;
              reply(200, {
                success: true,
                original_transaction_id: row.id,
                refund_id: refundId,
                amount: requestedMinor / 100,
                remaining_amount: leftMinor / 100,
                status: leftMinor === 0 ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
                timestamp,
                iso8583: iso,
                iso8583_response: rsp
              });
            });
        });
      });
      });
    });
  });
});

// The split-tender order a card transaction belongs to, or null.
function orderOfTransaction(transactionId, cb) {
  db.get('SELECT o.* FROM order_tenders t JOIN orders o ON o.id = t.order_id WHERE t.transaction_id = ?',
    [transactionId], (err, order) => cb(err, order || null));
}

// Refundable base for a transaction: the captured total (tip included) once CAPTURED, else the sale amount.
function refundableMinor(row, cb) {
  if (row.status !== 'CAPTURED') return cb(null, Math.round(Number(row.amount) * 100));
  db.get('SELECT total_minor FROM captures WHERE transaction_id = ?', [row.id], (err, c) => {
    if (err) return cb(err);
    cb(null, c ? c.total_minor : Math.round(Number(row.amount) * 100));
  });
}

// List a transaction's refunds (DEF-007)
app.get('/api/transactions/:id/refunds', (req, res) => {
  db.get('SELECT id, amount, status FROM transactions WHERE id = ?', [req.params.id], (err, row) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (!row) return res.status(404).json({ error: 'Transaction not found' });
    refundableMinor(row, (errC, baseMinor) => {
    if (errC) return res.status(500).json({ error: 'Database error' });
    db.all('SELECT id, amount, amount_minor, timestamp, iso8583_message, iso8583_response FROM refunds WHERE transaction_id = ? ORDER BY timestamp',
      [row.id], (err2, refunds) => {
        if (err2) return res.status(500).json({ error: 'Database error' });
        const refundedMinor = refunds.reduce((t, r) => t + r.amount_minor, 0);
        res.json({
          transaction_id: row.id,
          refunds: refunds.map(({ id, amount, timestamp, iso8583_message, iso8583_response }) => ({
            refund_id: id, amount, timestamp,
            iso8583: iso8583_message ? JSON.parse(iso8583_message) : null,
            iso8583_response: iso8583_response ? JSON.parse(iso8583_response) : null
          })),
          total_refunded: refundedMinor / 100,
          remaining_amount: (baseMinor - refundedMinor) / 100
        });
      });
    });
  });
});

// Reverse an APPROVED authorization (0400). Not allowed once any refund exists: use refunds then.
app.post('/api/transactions/:id/reversal', (req, res) => {
  withRefundLock((release) => {
    const reply = (code, body) => { release(); res.status(code).json(body); };

    db.get('SELECT * FROM transactions WHERE id = ?', [req.params.id], (err, row) => {
      if (err) return reply(500, { error: 'Database error' });
      if (!row) return reply(404, { error: 'Transaction not found' });
      if (row.status === 'CAPTURED') {
        return reply(422, { error: 'Captured transactions must be refunded', status: row.status });
      }
      // AUTHORIZED = void an open tab (0400 at the authorized amount). Other statuses keep the old message.
      if (row.status !== 'APPROVED' && row.status !== 'AUTHORIZED') {
        return reply(422, { error: 'Only APPROVED transactions can be reversed', status: row.status });
      }

      settledBatchOf(row.id, (errS, batch) => {
        if (errS) return reply(500, { error: 'Database error' });
        // A reversal voids an unsettled authorization; once settled, only a refund moves money back.
        if (batch) {
          return reply(422, { error: `Transaction is settled (batch ${batch.batch_no}); refund it instead`, batch_id: batch.id, batch_no: batch.batch_no });
        }

      orderOfTransaction(row.id, (errO, order) => {
        if (errO) return reply(500, { error: 'Database error' });
        if (order) {
          const error = order.status === 'PAID'
            ? `Tender belongs to paid order ${order.id}; refund it instead`
            : `Tender belongs to order ${order.id}; void the order`;
          return reply(422, { error, order_id: order.id, order_status: order.status });
        }

      db.get('SELECT COUNT(*) AS n FROM refunds WHERE transaction_id = ?', [row.id], (err2, c) => {
        if (err2) return reply(500, { error: 'Database error' });
        if (c.n > 0) return reply(409, { error: 'Transaction has refunds and cannot be reversed' });

        const amountMinor = Math.round(Number(row.amount) * 100);
        const reversalId = uuidv4();
        const timestamp = new Date().toISOString();
        const iso = buildFollowUpMessage({
          mti: '0400',
          processingCode: '000000',
          amountMinor,
          originalTransactionId: row.id,
          originalFields: JSON.parse(row.iso8583_message).fields
        });

        const rsp = buildReversalResponse(iso);
        db.run('INSERT INTO reversals (id, transaction_id, amount_minor, timestamp, iso8583_message, iso8583_response) VALUES (?, ?, ?, ?, ?, ?)',
          [reversalId, row.id, amountMinor, timestamp, JSON.stringify(iso), JSON.stringify(rsp)], (err3) => {
            if (err3) return reply(500, { error: 'Failed to store reversal' });
            db.run("UPDATE transactions SET status = 'REVERSED' WHERE id = ?", [row.id], (err4) => {
              if (err4) return reply(500, { error: 'Failed to update transaction' });
              reply(200, {
                success: true,
                original_transaction_id: row.id,
                reversal_id: reversalId,
                amount: amountMinor / 100,
                status: 'REVERSED',
                timestamp,
                iso8583: iso,
                iso8583_response: rsp
              });
            });
          });
      });
      });
      });
    });
  });
});

// Pre-auth completion (restaurant tab): capture an AUTHORIZED transaction with an optional tip.
// Body (optional): { "amount": 42.50, "tip_amount": 8.00 }. amount = final check before tip
// (default: the authorized amount); tip_amount default 0. base + tip may exceed the authorized
// amount by at most TIP_TOLERANCE_PCT. Builds a 0220 (DE4 = base + tip, DE38 = original auth
// code, DE54 = tip) and its 0230; the transaction becomes CAPTURED. Shares the refund lock.
function parseTipMinor(tip) {
  if (tip === undefined || tip === null || tip === '') return 0;
  if (Number(tip) === 0 && /^\s*0+(\.0{1,2})?\s*$/.test(String(tip))) return 0;
  return parseAmountMinor(tip);
}

app.post('/api/transactions/:id/capture', (req, res) => {
  withRefundLock((release) => {
    const reply = (code, body) => { release(); res.status(code).json(body); };

    db.get('SELECT * FROM transactions WHERE id = ?', [req.params.id], (err, row) => {
      if (err) return reply(500, { error: 'Database error' });
      if (!row) return reply(404, { error: 'Transaction not found' });
      if (row.status === 'CAPTURED') return reply(409, { error: 'Transaction already captured', status: row.status });
      if (row.status !== 'AUTHORIZED') {
        return reply(422, { error: 'Only AUTHORIZED (pre-auth) transactions can be captured', status: row.status });
      }

      const body = req.body || {};
      const authorizedMinor = Math.round(Number(row.amount) * 100);
      const hasAmount = body.amount !== undefined && body.amount !== null && body.amount !== '';
      const baseMinor = hasAmount ? parseAmountMinor(body.amount) : authorizedMinor;
      if (baseMinor === null) {
        return reply(400, { error: 'Invalid amount: must be a positive number with at most 2 decimal places' });
      }
      const tipMinor = parseTipMinor(body.tip_amount);
      if (tipMinor === null) {
        return reply(400, { error: 'Invalid tip_amount: must be zero or a positive number with at most 2 decimal places' });
      }
      const totalMinor = baseMinor + tipMinor;
      const maxMinor = Math.floor(authorizedMinor * (100 + TIP_TOLERANCE_PCT) / 100);
      if (totalMinor > maxMinor) {
        return reply(422, {
          error: `Capture exceeds authorized amount plus ${TIP_TOLERANCE_PCT}% tolerance`,
          authorized_amount: authorizedMinor / 100,
          max_capture_amount: maxMinor / 100,
          requested_amount: totalMinor / 100,
          status: row.status
        });
      }

      const iso0100 = JSON.parse(row.iso8583_message);
      const iso0110 = row.iso8583_response ? JSON.parse(row.iso8583_response) : null;
      const de38 = iso0110 && iso0110.fields['38'] ? iso0110.fields['38'].value : (row.auth_code ? String(row.auth_code).slice(-6) : null);
      const de49 = iso0100.fields['49'] ? iso0100.fields['49'].value : currencyNumeric(row.currency);
      const iso = buildFollowUpMessage({
        mti: '0220',
        processingCode: '000000',
        amountMinor: totalMinor,
        originalTransactionId: row.id,
        originalFields: iso0100.fields,
        extraFields: {
          '38': de38,
          '39': '00',
          '54': tipMinor > 0 ? additionalAmount({ amountMinor: tipMinor, currencyNumeric: de49 }) : null
        }
      });
      const isoResponse = buildCompletionResponse(iso, '00');
      const captureId = uuidv4();
      const timestamp = new Date().toISOString();

      db.run('INSERT INTO captures (id, transaction_id, base_minor, tip_minor, total_minor, timestamp, iso8583_message, iso8583_response) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [captureId, row.id, baseMinor, tipMinor, totalMinor, timestamp, JSON.stringify(iso), JSON.stringify(isoResponse)], (err2) => {
          if (err2) return reply(500, { error: 'Failed to store capture' });
          db.run("UPDATE transactions SET status = 'CAPTURED' WHERE id = ?", [row.id], (err3) => {
            if (err3) return reply(500, { error: 'Failed to update transaction' });
            reply(200, {
              success: true,
              original_transaction_id: row.id,
              capture_id: captureId,
              authorized_amount: authorizedMinor / 100,
              base_amount: baseMinor / 100,
              tip_amount: tipMinor / 100,
              captured_amount: totalMinor / 100,
              status: 'CAPTURED',
              timestamp,
              iso8583: iso,
              iso8583_response: isoResponse
            });
          });
        });
    });
  });
});

app.get('/api/transactions/:id/capture', (req, res) => {
  db.get('SELECT id, amount FROM transactions WHERE id = ?', [req.params.id], (err, row) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (!row) return res.status(404).json({ error: 'Transaction not found' });
    db.get('SELECT * FROM captures WHERE transaction_id = ?', [row.id], (err2, c) => {
      if (err2) return res.status(500).json({ error: 'Database error' });
      if (!c) return res.status(404).json({ error: 'No capture for this transaction' });
      res.json({
        transaction_id: row.id,
        capture_id: c.id,
        authorized_amount: Math.round(Number(row.amount) * 100) / 100,
        base_amount: c.base_minor / 100,
        tip_amount: c.tip_minor / 100,
        captured_amount: c.total_minor / 100,
        timestamp: c.timestamp,
        iso8583: JSON.parse(c.iso8583_message),
        iso8583_response: JSON.parse(c.iso8583_response)
      });
    });
  });
});

// ------------------------------------------------------------------------------------------------
// Incremental authorization: raise the hold on an open tab (AUTHORIZED pre-auth).
//   POST /api/transactions/:id/incremental  { amount }   amount = the increment, not the new total
//   GET  /api/transactions/:id/incrementals
// Sends an 0100 with DE4 = the increment, DE37 = the tab's retrieval ref and DE38 = its auth code
// (simulator convention: an 0100 carrying an open tab's DE37 + DE38 is incremental; networks use
// their own indicators). No DE55 / DE22: the card isn't present. The issuer checks an active card
// block (59, by the stored PAN token) and the prepaid balance (51; no partial approval here).
// An approval raises transactions.amount to the new total, so capture tolerance, a void's 0400
// and the lab's events all use it. A decline is recorded and changes nothing.
// ------------------------------------------------------------------------------------------------
const MAX_DE4_MINOR = 999999999999;

async function incrementalSummary(row) {
  const incs = await dbAll('SELECT * FROM incrementals WHERE transaction_id = ? ORDER BY seq', [row.id]);
  const totalMinor = Math.round(Number(row.amount) * 100);
  const approvedMinor = incs.filter((i) => i.response_code === '00').reduce((t, i) => t + i.amount_minor, 0);
  return { incs, totalMinor, originalMinor: totalMinor - approvedMinor };
}

const incrementalOut = (i) => ({
  incremental_id: i.id,
  seq: i.seq,
  increment_amount: i.amount_minor / 100,
  approved: i.response_code === '00',
  response_code: i.response_code,
  timestamp: i.timestamp,
  iso8583: JSON.parse(i.iso8583_message),
  iso8583_response: JSON.parse(i.iso8583_response)
});

app.post('/api/transactions/:id/incremental', (req, res) => {
  withRefundLock(async (release) => {
    const reply = (code, body) => { release(); res.status(code).json(body); };
    try {
      const row = await dbGet('SELECT * FROM transactions WHERE id = ?', [req.params.id]);
      if (!row) return reply(404, { error: 'Transaction not found' });
      if (row.status !== 'AUTHORIZED') {
        return reply(422, { error: 'Only an open tab (AUTHORIZED) can be incremented', status: row.status });
      }
      const body = req.body || {};
      const incMinor = parseAmountMinor(body.amount);
      if (incMinor === null) {
        return reply(400, { error: 'Invalid amount: the increment must be a positive number with at most 2 decimal places' });
      }
      const { incs, totalMinor, originalMinor } = await incrementalSummary(row);
      if (totalMinor + incMinor > MAX_DE4_MINOR) {
        return reply(400, { error: 'Invalid amount: the new authorized total does not fit DE4' });
      }

      const iso0100 = JSON.parse(row.iso8583_message);
      const iso0110 = row.iso8583_response ? JSON.parse(row.iso8583_response) : null;
      const de38 = iso0110 && iso0110.fields['38'] ? iso0110.fields['38'].value : String(row.auth_code || '').slice(-6);

      // Issuer decision: active card block -> 59; prepaid over its balance -> 51; else 00.
      let responseCode = '00';
      const tok = await dbGet('SELECT token FROM pan_tokens WHERE transaction_id = ?', [row.id]);
      const block = tok ? await dbGet('SELECT id FROM card_blocks WHERE token = ? AND active = 1', [tok.token]) : null;
      const de2 = iso0100.fields['2'] ? iso0100.fields['2'].value : '';
      const prepaid = Object.entries(PREPAID_CARDS).find(([pan]) => maskPan(pan) === de2);
      if (block) responseCode = '59';
      else if (prepaid && totalMinor + incMinor > prepaid[1].balance_minor) responseCode = '51';

      const id = uuidv4();
      const seq = incs.length + 1;
      const timestamp = new Date().toISOString();
      const iso = buildFollowUpMessage({
        mti: '0100',
        processingCode: '000000',
        amountMinor: incMinor,
        originalTransactionId: row.id,
        originalFields: iso0100.fields,
        extraFields: { '38': de38 }
      });
      const rsp = buildIncrementalResponse(iso, responseCode, id.replace(/[^0-9a-zA-Z]/g, '').slice(0, 6).toUpperCase());
      await dbRun('INSERT INTO incrementals (id, transaction_id, seq, amount_minor, response_code, timestamp, iso8583_message, iso8583_response) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, row.id, seq, incMinor, responseCode, timestamp, JSON.stringify(iso), JSON.stringify(rsp)]);
      const approved = responseCode === '00';
      const newTotalMinor = approved ? totalMinor + incMinor : totalMinor;
      if (approved) await dbRun('UPDATE transactions SET amount = ? WHERE id = ?', [newTotalMinor / 100, row.id]);
      reply(200, {
        success: approved,
        original_transaction_id: row.id,
        incremental_id: id,
        seq,
        increment_amount: incMinor / 100,
        original_amount: originalMinor / 100,
        authorized_total: newTotalMinor / 100,
        status: 'AUTHORIZED',
        response_code: responseCode,
        ...(approved ? {} : { decline_reason: responseCode === '59' ? 'Card blocked (suspected fraud)' : 'Insufficient Funds' }),
        timestamp,
        iso8583: iso,
        iso8583_response: rsp
      });
    } catch (e) {
      reply(500, { error: 'Database error' });
    }
  });
});

app.get('/api/transactions/:id/incrementals', async (req, res) => {
  try {
    const row = await dbGet('SELECT id, amount FROM transactions WHERE id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Transaction not found' });
    const { incs, totalMinor, originalMinor } = await incrementalSummary(row);
    res.json({
      transaction_id: row.id,
      original_amount: originalMinor / 100,
      authorized_total: totalMinor / 100,
      incrementals: incs.map(incrementalOut)
    });
  } catch (e) {
    res.status(500).json({ error: 'Database error' });
  }
});

// ------------------------------------------------------------------------------------------------
// Split tender: an order (one check) paid by several tenders, cards and/or cash.
//   POST /api/orders                 { total_amount, currency?, merchant_id?, description? } -> 201 OPEN
//   POST /api/orders/:id/tenders     { tender_type: card|cash, amount, card fields...,
//                                      entry_mode?, fault?, partial_auth? }                   -> 201
//   GET  /api/orders/:id
//   POST /api/orders/:id/void        0400 for each approved card tender; cash RETURNED      -> VOIDED
// OPEN -> PARTIALLY_PAID -> PAID. A card tender runs through processPayment (same 0100/0110, trace,
// device log); its approved amount (partial approvals included) reduces the balance. A declined
// tender is recorded and pays nothing. Cash may exceed the balance (change due). Tenders and voids
// share withRefundLock with refunds, reversals and captures, so concurrent tenders can't overpay.
// ------------------------------------------------------------------------------------------------
const TENDER_TYPES = ['card', 'cash'];

const dbGet = (sql, params = []) => new Promise((ok, fail) => db.get(sql, params, (e, r) => (e ? fail(e) : ok(r))));
const dbAll = (sql, params = []) => new Promise((ok, fail) => db.all(sql, params, (e, r) => (e ? fail(e) : ok(r))));
const dbRun = (sql, params = []) => new Promise((ok, fail) => db.run(sql, params, (e) => (e ? fail(e) : ok())));

// Card tenders and cash still counting toward the order (not declined, reversed or returned)
const ACTIVE_TENDER = (t) => (t.tender_type === 'card' ? t.status === 'APPROVED' : t.status === 'PAID');

async function orderSummary(orderId) {
  const o = await dbGet('SELECT * FROM orders WHERE id = ?', [orderId]);
  if (!o) return null;
  const tenders = await dbAll('SELECT * FROM order_tenders WHERE order_id = ? ORDER BY seq', [orderId]);
  const refunds = await dbAll(
    `SELECT r.transaction_id, COALESCE(SUM(r.amount_minor), 0) AS refunded FROM refunds r
       JOIN order_tenders t ON t.transaction_id = r.transaction_id WHERE t.order_id = ? GROUP BY r.transaction_id`, [orderId]);
  const refundedBy = Object.fromEntries(refunds.map((r) => [r.transaction_id, r.refunded]));
  const paidMinor = tenders.filter(ACTIVE_TENDER).reduce((t, x) => t + x.approved_minor, 0);
  const changeMinor = tenders.filter(ACTIVE_TENDER).reduce((t, x) => t + x.change_minor, 0);
  const refundedMinor = Object.values(refundedBy).reduce((t, x) => t + x, 0);
  return {
    order_id: o.id,
    status: o.status,
    total_amount: o.total_minor / 100,
    paid_amount: paidMinor / 100,
    balance_due: o.status === 'VOIDED' ? 0 : (o.total_minor - paidMinor) / 100,
    change_due: changeMinor / 100,
    refunded_amount: refundedMinor / 100,
    currency: o.currency,
    merchant_id: o.merchant_id,
    description: o.description,
    created_at: o.created_at,
    updated_at: o.updated_at,
    tenders: tenders.map((t) => ({
      tender_id: t.id,
      seq: t.seq,
      tender_type: t.tender_type,
      status: t.status,
      requested_amount: t.requested_minor / 100,
      approved_amount: t.approved_minor / 100,
      ...(t.tender_type === 'cash' ? { change_due: t.change_minor / 100 } : {}),
      ...(t.tender_type === 'card' ? {
        transaction_id: t.transaction_id,
        response_code: t.response_code,
        refunded_amount: (refundedBy[t.transaction_id] || 0) / 100
      } : {}),
      timestamp: t.timestamp
    }))
  };
}

function orderStatusFor(totalMinor, paidMinor) {
  if (paidMinor >= totalMinor) return 'PAID';
  return paidMinor > 0 ? 'PARTIALLY_PAID' : 'OPEN';
}

// Run processPayment and collect its (status code, body) instead of writing an HTTP response.
function runPayment(input) {
  return new Promise((resolve) => {
    let code = 200;
    const res = {
      status(c) { code = c; return res; },
      json(body) { resolve({ code, body }); return res; }
    };
    processPayment(input, res);
  });
}

// Lock-holding async handler: one reply, lock always released.
function lockedAsync(res, work) {
  withRefundLock((release) => {
    let done = false;
    const reply = (code, body) => { if (done) return; done = true; release(); res.status(code).json(body); };
    work(reply).catch((e) => { console.error(e); reply(500, { error: 'Database error' }); });
  });
}

app.post('/api/orders', async (req, res) => {
  const cfg = terminalConfig.get();
  const { total_amount, currency = 'USD', merchant_id: merchantIdIn, description = 'Order' } = req.body || {};
  const totalMinor = parseAmountMinor(total_amount);
  if (totalMinor === null) {
    return res.status(400).json({ error: 'Invalid total_amount: must be a positive number with at most 2 decimal places' });
  }
  if (currencyNumeric(currency) === null) {
    return res.status(400).json({ error: `Unsupported currency (supported: ${Object.keys(CURRENCIES).join(', ')})` });
  }
  const id = uuidv4();
  const now = new Date().toISOString();
  try {
    await dbRun('INSERT INTO orders (id, total_minor, currency, merchant_id, description, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, totalMinor, String(currency).trim().toUpperCase(), merchantIdIn === undefined ? cfg.merchant_id : merchantIdIn, description, 'OPEN', now, now]);
    res.status(201).json(await orderSummary(id));
  } catch (e) {
    res.status(500).json({ error: 'Failed to store order' });
  }
});

app.get('/api/orders/:id', async (req, res) => {
  try {
    const summary = await orderSummary(req.params.id);
    if (!summary) return res.status(404).json({ error: 'Order not found' });
    res.json(summary);
  } catch (e) {
    res.status(500).json({ error: 'Database error' });
  }
});

app.post('/api/orders/:id/tenders', (req, res) => {
  lockedAsync(res, async (reply) => {
    const order = await dbGet('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!order) return reply(404, { error: 'Order not found' });
    if (order.status === 'VOIDED') return reply(422, { error: 'Order is voided', status: order.status });
    if (order.status === 'PAID') return reply(409, { error: 'Order already paid', status: order.status });

    const body = req.body || {};
    const tenderType = String(body.tender_type || '').trim().toLowerCase();
    if (!TENDER_TYPES.includes(tenderType)) {
      return reply(400, { error: `Unsupported tender_type (supported: ${TENDER_TYPES.join(', ')})` });
    }
    const amountMinor = parseAmountMinor(body.amount);
    if (amountMinor === null) {
      return reply(400, { error: 'Invalid amount: must be a positive number with at most 2 decimal places' });
    }
    if (body.currency !== undefined && body.currency !== null && String(body.currency).trim().toUpperCase() !== order.currency) {
      return reply(400, { error: `Tender currency must match the order (${order.currency})` });
    }

    const tenders = await dbAll('SELECT * FROM order_tenders WHERE order_id = ? ORDER BY seq', [order.id]);
    const paidMinor = tenders.filter(ACTIVE_TENDER).reduce((t, x) => t + x.approved_minor, 0);
    const balanceMinor = order.total_minor - paidMinor;
    const seq = tenders.length + 1;
    const tenderId = uuidv4();
    const timestamp = new Date().toISOString();
    let tender;
    let transaction = null;

    if (tenderType === 'cash') {
      const applied = Math.min(amountMinor, balanceMinor);
      tender = { id: tenderId, seq, tender_type: 'cash', transaction_id: null, requested_minor: amountMinor,
        approved_minor: applied, change_minor: amountMinor - applied, status: 'PAID', response_code: null };
    } else {
      if (amountMinor > balanceMinor) {
        return reply(422, { error: 'Tender exceeds balance due', balance_due: balanceMinor / 100, requested_amount: amountMinor / 100 });
      }
      const mode = body.capture_mode === undefined || body.capture_mode === null || body.capture_mode === '' ? 'sale' : String(body.capture_mode).trim().toLowerCase();
      if (mode !== 'sale') {
        return reply(400, { error: 'Order tenders are sales; capture_mode preauth is not supported' });
      }
      const { tender_type, capture_mode, ...cardFields } = body;
      const result = await runPayment({
        ...cardFields,
        amount: amountMinor / 100,
        currency: order.currency,
        merchant_id: order.merchant_id,
        description: `Order ${order.id} tender ${seq}`
      });
      if (result.code !== 200) return reply(result.code, result.body);
      transaction = result.body;
      const approved = transaction.status === 'APPROVED' ? Math.round(Number(transaction.amount) * 100) : 0;
      tender = { id: tenderId, seq, tender_type: 'card', transaction_id: transaction.transaction_id, requested_minor: amountMinor,
        approved_minor: approved, change_minor: 0, status: transaction.status, response_code: transaction.response_code };
    }

    await dbRun(`INSERT INTO order_tenders (id, order_id, seq, tender_type, transaction_id, requested_minor, approved_minor,
      change_minor, status, response_code, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tender.id, order.id, seq, tender.tender_type, tender.transaction_id, tender.requested_minor, tender.approved_minor,
        tender.change_minor, tender.status, tender.response_code, timestamp]);
    const newPaid = paidMinor + (ACTIVE_TENDER(tender) ? tender.approved_minor : 0);
    await dbRun('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [orderStatusFor(order.total_minor, newPaid), timestamp, order.id]);

    const summary = await orderSummary(order.id);
    reply(201, {
      tender: summary.tenders.find((t) => t.tender_id === tenderId),
      order: summary,
      ...(transaction ? { transaction } : {})
    });
  });
});

app.post('/api/orders/:id/void', (req, res) => {
  lockedAsync(res, async (reply) => {
    const order = await dbGet('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!order) return reply(404, { error: 'Order not found' });
    if (order.status === 'VOIDED') return reply(409, { error: 'Order already voided', status: order.status });
    if (order.status === 'PAID') return reply(422, { error: 'Order is paid; refund the tenders instead', status: order.status });

    const tenders = await dbAll('SELECT * FROM order_tenders WHERE order_id = ? ORDER BY seq', [order.id]);
    const reversals = [];
    const timestamp = new Date().toISOString();
    for (const t of tenders) {
      if (t.tender_type === 'cash') {
        if (t.status === 'PAID') await dbRun("UPDATE order_tenders SET status = 'RETURNED' WHERE id = ?", [t.id]);
        continue;
      }
      if (t.status !== 'APPROVED') continue;
      const row = await dbGet('SELECT * FROM transactions WHERE id = ?', [t.transaction_id]);
      const amountMinor = Math.round(Number(row.amount) * 100);
      const iso = buildFollowUpMessage({
        mti: '0400',
        processingCode: '000000',
        amountMinor,
        originalTransactionId: row.id,
        originalFields: JSON.parse(row.iso8583_message).fields
      });
      const reversalId = uuidv4();
      const rsp = buildReversalResponse(iso);
      await dbRun('INSERT INTO reversals (id, transaction_id, amount_minor, timestamp, iso8583_message, iso8583_response) VALUES (?, ?, ?, ?, ?, ?)',
        [reversalId, row.id, amountMinor, timestamp, JSON.stringify(iso), JSON.stringify(rsp)]);
      await dbRun("UPDATE transactions SET status = 'REVERSED' WHERE id = ?", [row.id]);
      await dbRun("UPDATE order_tenders SET status = 'REVERSED' WHERE id = ?", [t.id]);
      reversals.push({ tender_id: t.id, transaction_id: row.id, reversal_id: reversalId, amount: amountMinor / 100, iso8583: iso, iso8583_response: rsp });
    }
    await dbRun("UPDATE orders SET status = 'VOIDED', updated_at = ? WHERE id = ?", [timestamp, order.id]);
    reply(200, { success: true, order: await orderSummary(order.id), reversals });
  });
});

// APDU trace for a transaction: C-APDU/R-APDU steps, host events, TVR/TSI/CVM/CID explained,
// a logcat-style log, and a DE55 required-tag check of the 0100 actually sent.
app.get('/api/transactions/:id/apdu-trace', (req, res) => {
  db.get('SELECT t.id, t.iso8583_message, a.trace FROM transactions t LEFT JOIN apdu_traces a ON a.transaction_id = t.id WHERE t.id = ?',
    [req.params.id], (err, row) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!row) return res.status(404).json({ error: 'Transaction not found' });
      if (!row.trace) return res.status(404).json({ error: 'No APDU trace for this transaction' });
      const iso = JSON.parse(row.iso8583_message);
      const de55 = iso && iso.fields && iso.fields['55'] ? iso.fields['55'].value : null;
      const { log_entries, terminal, ...trace } = JSON.parse(row.trace);
      res.json({
        transaction_id: row.id,
        ...trace,
        de55_check: de55 ? decoder.checkDE55(de55) : null
      });
    });
});

// Device log: the trace as an Android logcat (threadtime) log, as a terminal SDK would write it.
// text/plain by default; ?format=json returns { transaction_id, lines }.
app.get('/api/transactions/:id/device-log', (req, res) => {
  db.get('SELECT t.id, a.trace FROM transactions t LEFT JOIN apdu_traces a ON a.transaction_id = t.id WHERE t.id = ?',
    [req.params.id], (err, row) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      if (!row) return res.status(404).json({ error: 'Transaction not found' });
      if (!row.trace) return res.status(404).json({ error: 'No device log for this transaction' });
      const lines = formatDeviceLog(row.id, JSON.parse(row.trace));
      if (req.query.format === 'json') return res.json({ transaction_id: row.id, lines });
      res.type('text/plain').send(lines.join('\n') + '\n');
    });
});

// Terminal profile (what TMS would push). Defaults = the simulator's previous hard-coded values.
app.get('/api/terminal/config', (req, res) => {
  res.json({ config: terminalConfig.get(), defaults: terminalConfig.DEFAULTS, terminal_errors: TERMINAL_ERRORS });
});

app.put('/api/terminal/config', (req, res) => {
  const r = terminalConfig.update(req.body);
  if (!r.ok) return res.status(400).json({ error: 'Invalid terminal config', details: r.errors });
  res.json({ config: r.config });
});

app.delete('/api/terminal/config', (req, res) => {
  res.json({ config: terminalConfig.reset(), reset: true });
});

// Fault catalogue for POST /api/transactions/process { ..., "fault": "<name>" }
app.get('/api/faults', (req, res) => {
  res.json({ faults: listFaults() });
});

// Decoder for support work. Any subset of: tvr, tsi, cvm_results, cid, sw, cvm_list, tlv_hex
// (decoded + explained), de55 (required-tag check), log (APDU log text).
// Unpack a POSSIM-BIN v1 message (e.g. a hex dump from a host trace). header: true / false, or
// omitted to detect the 2-byte length header. Errors name the data element and byte offset.
app.post('/api/tools/iso8583/unpack', (req, res) => {
  const b = req.body || {};
  if (typeof b.hex !== 'string' || !b.hex.trim()) return res.status(400).json({ error: 'hex is required' });
  if (b.header !== undefined && typeof b.header !== 'boolean') return res.status(400).json({ error: 'header must be true or false' });
  try {
    res.json(isoPack.unpack(b.hex, { header: b.header }));
  } catch (e) {
    if (e instanceof isoPack.PackError) return res.status(400).json({ error: e.message, de: e.de, offset: e.offset });
    res.status(500).json({ error: 'Unpack failed' });
  }
});

app.post('/api/tools/emv-decode', (req, res) => {
  const b = req.body || {};
  const jobs = {
    tvr: decoder.decodeTVR, tsi: decoder.decodeTSI, cvm_results: decoder.decodeCVMResults, cid: decoder.decodeCID,
    sw: decoder.decodeSW, cvm_list: decoder.decodeCVMList, tlv_hex: decoder.explainTLV, de55: decoder.checkDE55, log: decoder.parseApduLog
  };
  const asked = Object.keys(jobs).filter((k) => typeof b[k] === 'string' && b[k].trim() !== '');
  if (asked.length === 0) {
    return res.status(400).json({ error: `Nothing to decode (send any of: ${Object.keys(jobs).join(', ')})` });
  }
  const out = {};
  for (const k of asked) {
    try { out[k] = jobs[k](b[k]); } catch (e) { out[k] = { error: e.message }; }
  }
  res.json(out);
});

// ---------- C1: issuer card status (blocks) ----------
// Block a card so the next authorization on it declines 59. Identify the card by a transaction
// it made (transaction_id: how the risk service, which only sees masked cards, blocks it) or by
// its PAN (card_number). Responses carry the masked card only, never the PAN or the token.
const blockOut = (b) => ({
  block_id: b.id,
  card_masked: b.card_masked,
  card_brand: b.card_brand,
  reason: b.reason,
  source: b.source,
  active: b.active === 1,
  created_at: b.created_at,
  released_at: b.released_at,
  released_by: b.released_by
});

const textField = (v) => (typeof v === 'string' ? v.trim() : '');

app.post('/api/cards/blocks', async (req, res) => {
  const b = req.body || {};
  const hasTxn = b.transaction_id !== undefined && b.transaction_id !== null && b.transaction_id !== '';
  const hasPan = b.card_number !== undefined && b.card_number !== null && b.card_number !== '';
  if (hasTxn === hasPan) {
    return res.status(400).json({ error: 'Send exactly one of transaction_id or card_number' });
  }
  const reason = textField(b.reason);
  if (!reason || reason.length > 200) {
    return res.status(400).json({ error: 'reason is required (1-200 characters)' });
  }
  const sourceIn = b.source === undefined || b.source === null ? 'api' : textField(b.source);
  if (!sourceIn || sourceIn.length > 100) {
    return res.status(400).json({ error: 'source must be a non-empty string (max 100 characters)' });
  }
  try {
    let token, cardMasked, cardBrand;
    if (hasTxn) {
      if (typeof b.transaction_id !== 'string') return res.status(400).json({ error: 'transaction_id must be a string' });
      const t = await dbGet(
        'SELECT p.token, t.card_number_masked, t.card_brand FROM pan_tokens p JOIN transactions t ON t.id = p.transaction_id WHERE p.transaction_id = ?',
        [b.transaction_id]);
      if (!t) return res.status(404).json({ error: 'Transaction not found' });
      token = t.token; cardMasked = t.card_number_masked; cardBrand = t.card_brand;
    } else {
      const pan = typeof b.card_number === 'string' ? b.card_number.replace(/\s/g, '') : '';
      if (!/^\d{12,19}$/.test(pan) || !validateLuhn(pan)) {
        return res.status(400).json({ error: 'Invalid card number (Luhn check failed)' });
      }
      token = panToken(pan); cardMasked = maskCardNumber(pan); cardBrand = getCardBrand(pan);
    }
    const existing = await dbGet('SELECT id FROM card_blocks WHERE token = ? AND active = 1', [token]);
    if (existing) {
      return res.status(409).json({ error: `${cardMasked} already has an active block`, block_id: existing.id });
    }
    const id = uuidv4();
    await dbRun(
      'INSERT INTO card_blocks (id, token, card_masked, card_brand, reason, source, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
      [id, token, cardMasked, cardBrand, reason, sourceIn, new Date().toISOString()]);
    res.status(201).json(blockOut(await dbGet('SELECT * FROM card_blocks WHERE id = ?', [id])));
  } catch (e) {
    if (/UNIQUE/.test(e.message)) return res.status(409).json({ error: 'Card already has an active block' });
    res.status(500).json({ error: 'Database error' });
  }
});

app.post('/api/cards/blocks/:id/release', async (req, res) => {
  const by = textField((req.body || {}).released_by) || 'api';
  try {
    const cur = await dbGet('SELECT * FROM card_blocks WHERE id = ?', [req.params.id]);
    if (!cur) return res.status(404).json({ error: 'Block not found' });
    if (cur.active !== 1) return res.status(409).json({ error: 'Block already released' });
    await dbRun('UPDATE card_blocks SET active = 0, released_at = ?, released_by = ? WHERE id = ? AND active = 1',
      [new Date().toISOString(), by.slice(0, 100), req.params.id]);
    res.json(blockOut(await dbGet('SELECT * FROM card_blocks WHERE id = ?', [req.params.id])));
  } catch (e) {
    res.status(500).json({ error: 'Database error' });
  }
});

app.get('/api/cards/blocks', async (req, res) => {
  const a = req.query.active;
  if (a !== undefined && a !== 'true' && a !== 'false') {
    return res.status(400).json({ error: 'active must be true or false' });
  }
  try {
    const rows = a === undefined
      ? await dbAll('SELECT * FROM card_blocks ORDER BY created_at DESC', [])
      : await dbAll('SELECT * FROM card_blocks WHERE active = ? ORDER BY created_at DESC', [a === 'true' ? 1 : 0]);
    res.json({ blocks: rows.map(blockOut) });
  } catch (e) {
    res.status(500).json({ error: 'Database error' });
  }
});

// ---------- Batch settlement (end-of-day close) ----------
// What settles for a merchant (never assigned at authorization, only here):
//   sale    APPROVED (DE39 00 or 10, stored = approved amount) or CAPTURED (captured total)
//   refund  every refund row, in the batch open when it was made (credit)
// Held back: AUTHORIZED tabs (settle once captured) and card tenders of unpaid orders (settle once
// the order is PAID, so a void never meets a settled tender). Declines, reversals, TERMINATED and
// fault statuses never settle; cash never enters transactions.

function settledBatchOf(transactionId, cb) {
  db.get(`SELECT b.id, b.batch_no FROM batch_items i JOIN batches b ON b.id = i.batch_id
          WHERE i.item_type = 'sale' AND i.ref_id = ?`, [transactionId], cb);
}

// transactions.timestamp is SQLite CURRENT_TIMESTAMP: UTC 'YYYY-MM-DD HH:MM:SS' with no zone
const isoTime = (ts) => (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ts) ? ts.replace(' ', 'T') + 'Z' : ts);

const truncatedPan = (row) => {
  try {
    const iso = JSON.parse(row.iso8583_message);
    return iso && iso.fields && iso.fields['2'] ? iso.fields['2'].value : row.card_number_masked;
  } catch (e) {
    return row.card_number_masked;
  }
};

async function pendingSettlement(merchantId) {
  const sales = await dbAll(
    `SELECT t.*, c.total_minor AS captured_minor, c.timestamp AS captured_at
     FROM transactions t
     LEFT JOIN captures c ON c.transaction_id = t.id
     LEFT JOIN batch_items bi ON bi.item_type = 'sale' AND bi.ref_id = t.id
     LEFT JOIN order_tenders ot ON ot.transaction_id = t.id
     LEFT JOIN orders o ON o.id = ot.order_id
     WHERE t.merchant_id IS ? AND t.status IN ('APPROVED', 'CAPTURED') AND bi.ref_id IS NULL
       AND (o.id IS NULL OR o.status = 'PAID')
     ORDER BY t.timestamp, t.id`, [merchantId]);
  const refunds = await dbAll(
    `SELECT r.id AS refund_id, r.amount_minor, r.timestamp AS refunded_at, t.*
     FROM refunds r JOIN transactions t ON t.id = r.transaction_id
     LEFT JOIN batch_items bi ON bi.item_type = 'refund' AND bi.ref_id = r.id
     WHERE t.merchant_id IS ? AND bi.ref_id IS NULL
     ORDER BY r.timestamp, r.id`, [merchantId]);
  const held = await dbGet(
    `SELECT
       (SELECT COUNT(*) FROM transactions WHERE merchant_id IS ? AND status = 'AUTHORIZED') AS open_tabs,
       (SELECT COUNT(*) FROM transactions t JOIN order_tenders ot ON ot.transaction_id = t.id
          JOIN orders o ON o.id = ot.order_id
        WHERE t.merchant_id IS ? AND t.status IN ('APPROVED', 'CAPTURED') AND o.status <> 'PAID') AS unpaid_order_tenders`,
    [merchantId, merchantId]);

  const items = [
    ...sales.map((t) => ({
      item_type: 'sale', ref_id: t.id, transaction_id: t.id, card_brand: t.card_brand, currency: t.currency,
      amount_minor: t.status === 'CAPTURED' && t.captured_minor !== null ? t.captured_minor : Math.round(Number(t.amount) * 100),
      item_time: t.status === 'CAPTURED' && t.captured_at ? t.captured_at : isoTime(t.timestamp),
      pan: truncatedPan(t), auth_code: t.auth_code, rrn: retrievalRef(t.id), status: t.status
    })),
    ...refunds.map((r) => ({
      item_type: 'refund', ref_id: r.refund_id, transaction_id: r.id, card_brand: r.card_brand, currency: r.currency,
      amount_minor: r.amount_minor, item_time: r.refunded_at, pan: truncatedPan(r), auth_code: r.auth_code,
      rrn: retrievalRef(r.id), status: 'REFUND'
    }))
  ];
  return { items, held: { open_tabs: held.open_tabs, unpaid_order_tenders: held.unpaid_order_tenders } };
}

// Totals per currency + brand and per currency, in minor units (and as decimals for output)
function settlementTotals(items) {
  const add = (map, key, base, it) => {
    const t = map.get(key) || { ...base, sale_count: 0, sale_minor: 0, refund_count: 0, refund_minor: 0 };
    if (it.item_type === 'sale') { t.sale_count += 1; t.sale_minor += it.amount_minor; } else { t.refund_count += 1; t.refund_minor += it.amount_minor; }
    map.set(key, t);
  };
  const byBrand = new Map();
  const byCurrency = new Map();
  for (const it of items) {
    add(byBrand, `${it.currency}|${it.card_brand}`, { currency: it.currency, brand: it.card_brand }, it);
    add(byCurrency, it.currency, { currency: it.currency }, it);
  }
  const finish = (t) => ({ ...t, net_minor: t.sale_minor - t.refund_minor });
  const sortKey = (a, b) => (a.currency + (a.brand || '')).localeCompare(b.currency + (b.brand || ''));
  return { by_brand: [...byBrand.values()].map(finish).sort(sortKey), by_currency: [...byCurrency.values()].map(finish).sort(sortKey) };
}

const money = (minor) => Math.round(minor) / 100;
const totalsOut = (t) => ({
  currency: t.currency,
  ...(t.brand !== undefined ? { brand: t.brand } : {}),
  sale_count: t.sale_count, sale_amount: money(t.sale_minor),
  refund_count: t.refund_count, refund_amount: money(t.refund_minor),
  net_amount: money(t.net_minor)
});

function merchantParam(value, cfg) {
  if (value === undefined || value === null || value === '') return cfg.merchant_id;
  return typeof value === 'string' && value.trim() && value.length <= 40 ? value.trim() : null;
}

// What would settle if the merchant's batch were closed now
app.get('/api/batches/open', async (req, res) => {
  const merchantId = merchantParam(req.query.merchant_id, terminalConfig.get());
  if (merchantId === null) return res.status(400).json({ error: 'merchant_id must be a non-empty string (max 40)' });
  try {
    const { items, held } = await pendingSettlement(merchantId);
    const totals = settlementTotals(items);
    res.json({
      merchant_id: merchantId,
      status: 'OPEN',
      item_count: items.length,
      currency_totals: totals.by_currency.map(totalsOut),
      totals: totals.by_brand.map(totalsOut),
      held,
      items: items.map((it) => ({ item_type: it.item_type, transaction_id: it.transaction_id, card_brand: it.card_brand, currency: it.currency, amount: money(it.amount_minor) }))
    });
  } catch (e) {
    res.status(500).json({ error: 'Database error' });
  }
});

app.post('/api/batches/close', (req, res) => {
  const cfg = terminalConfig.get();
  const merchantId = merchantParam((req.body || {}).merchant_id, cfg);
  if (merchantId === null) return res.status(400).json({ error: 'merchant_id must be a non-empty string (max 40)' });

  lockedAsync(res, async (reply) => {
    const { items, held } = await pendingSettlement(merchantId);
    if (items.length === 0) return reply(422, { error: 'Nothing to settle', merchant_id: merchantId, held });

    const totals = settlementTotals(items);
    const last = await dbGet('SELECT MAX(batch_no) AS n FROM batches WHERE merchant_id = ?', [merchantId]);
    const batchNo = (last && last.n ? last.n : 0) + 1;
    const batchId = uuidv4();
    const closedAt = new Date().toISOString();
    const terminalId = cfg.terminal_id;

    // 0500/0510 per currency: sales are debits, refunds credits; in balance -> DE39 00
    const reconciliation = totals.by_currency.map((t) => {
      const request = buildReconciliation({
        terminalId, merchantId, currencyNumeric: currencyNumeric(t.currency),
        debitsCount: t.sale_count, debitsMinor: t.sale_minor, creditsCount: t.refund_count, creditsMinor: t.refund_minor,
        now: simNow()
      });
      return { currency: t.currency, request, response: buildReconciliationResponse(request, '00') };
    });

    const batchRow = { id: batchId, merchant_id: merchantId, terminal_id: terminalId, batch_no: batchNo, closed_at: closedAt };
    const file = buildClearingFile(batchRow, items, totals.by_currency);

    const summary = {
      batch_id: batchId,
      batch_no: batchNo,
      merchant_id: merchantId,
      terminal_id: terminalId,
      status: 'CLOSED',
      closed_at: closedAt,
      item_count: items.length,
      currency_totals: totals.by_currency.map(totalsOut),
      totals: totals.by_brand.map(totalsOut),
      held,
      reconciliation,
      clearing_file: {
        file_id: file.file_id,
        record_count: file.record_count,
        hash_total: money(file.hash_total_minor),
        url: `/api/batches/${batchId}/clearing-file`
      }
    };

    // No BEGIN/COMMIT: the connection is shared with unlocked handlers (/process), which a
    // transaction would sweep in. Items go first in multi-row statements; the UNIQUE key makes
    // a second close of the same items fail rather than settle twice.
    for (let i = 0; i < items.length; i += 100) {
      const chunk = items.slice(i, i + 100);
      await dbRun(`INSERT INTO batch_items (batch_id, item_type, ref_id, transaction_id, card_brand, currency, amount_minor, item_time) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        chunk.flatMap((it) => [batchId, it.item_type, it.ref_id, it.transaction_id, it.card_brand, it.currency, it.amount_minor, it.item_time]));
    }
    await dbRun('INSERT INTO batches (id, merchant_id, terminal_id, batch_no, status, closed_at, summary, clearing_file) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [batchId, merchantId, terminalId, batchNo, 'CLOSED', closedAt, JSON.stringify(summary), file.content]);
    reply(201, summary);
  });
});

app.get('/api/batches', async (req, res) => {
  const merchantId = req.query.merchant_id;
  try {
    const rows = merchantId === undefined
      ? await dbAll('SELECT summary FROM batches ORDER BY closed_at DESC', [])
      : await dbAll('SELECT summary FROM batches WHERE merchant_id = ? ORDER BY batch_no DESC', [String(merchantId)]);
    res.json({
      batches: rows.map((r) => {
        const b = JSON.parse(r.summary);
        return { batch_id: b.batch_id, batch_no: b.batch_no, merchant_id: b.merchant_id, terminal_id: b.terminal_id,
          status: b.status, closed_at: b.closed_at, item_count: b.item_count, currency_totals: b.currency_totals };
      })
    });
  } catch (e) {
    res.status(500).json({ error: 'Database error' });
  }
});

app.get('/api/batches/:id', async (req, res) => {
  try {
    const row = await dbGet('SELECT summary FROM batches WHERE id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Batch not found' });
    const items = await dbAll('SELECT item_type, ref_id, transaction_id, card_brand, currency, amount_minor, item_time FROM batch_items WHERE batch_id = ? ORDER BY item_time, ref_id', [req.params.id]);
    res.json({ ...JSON.parse(row.summary), items: items.map((i) => ({ ...i, amount: money(i.amount_minor) })) });
  } catch (e) {
    res.status(500).json({ error: 'Database error' });
  }
});

// 0500/0510 per currency, packed (POSSIM-BIN v1): the only messages with a secondary bitmap.
app.get('/api/batches/:id/iso8583/packed', async (req, res) => {
  try {
    const row = await dbGet('SELECT summary FROM batches WHERE id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Batch not found' });
    const b = JSON.parse(row.summary);
    const messages = [];
    for (const r of b.reconciliation || []) {
      messages.push({ currency: r.currency, ...packOne('reconciliation request', r.request) });
      messages.push({ currency: r.currency, ...packOne('reconciliation response', r.response) });
    }
    res.json({ batch_id: b.batch_id, batch_no: b.batch_no, merchant_id: b.merchant_id, profile: isoPack.PROFILE, messages });
  } catch (e) {
    if (e instanceof isoPack.PackError) return res.status(500).json({ error: `Could not pack a stored message: ${e.message}` });
    res.status(500).json({ error: 'Database error' });
  }
});

app.get('/api/batches/:id/clearing-file', async (req, res) => {
  try {
    const row = await dbGet('SELECT summary, clearing_file FROM batches WHERE id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Batch not found' });
    const b = JSON.parse(row.summary);
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${b.clearing_file.file_id}.txt"`);
    res.send(row.clearing_file);
  } catch (e) {
    res.status(500).json({ error: 'Database error' });
  }
});

// Reset database
app.post('/api/admin/reset', (req, res) => {
  terminalConfig.reset();
  db.run('DELETE FROM apdu_traces');
  db.run('DELETE FROM card_blocks');
  db.run('DELETE FROM batch_items');
  db.run('DELETE FROM batches');
  db.run('DELETE FROM pan_tokens');
  db.run('DELETE FROM order_tenders');
  db.run('DELETE FROM orders');
  db.run('DELETE FROM captures');
  db.run('DELETE FROM incrementals');
  db.run('DELETE FROM reversals');
  db.run('DELETE FROM refunds');
  db.run('DELETE FROM transactions', (err) => {
    if (err) {
      return res.status(500).json({ error: 'Failed to reset database' });
    }
    res.json({ success: true, message: 'Database reset successfully' });
  });
});

// Initialize and start server
initializeDatabase().then(() => {
  console.log('✅ Connected to in-memory SQLite database');
  console.log('✅ Database schema initialized\n');
  console.log('============================================================');
  console.log('🏷️  POS Simulator Backend running on http://localhost:' + PORT);
  console.log('============================================================\n');
  console.log('🏷️  EMV TAG ENDPOINTS:');
  console.log('  GET  /api/emv-tags                    - View all EMV tags');
  console.log('  GET  /api/transactions/:id/emv        - Get transaction EMV data\n');
  console.log('📋 ISO 8583 ENDPOINTS:');
  console.log('  GET  /api/iso8583-fields              - View all ISO 8583 fields');
  console.log('  GET  /api/transactions/:id/iso8583    - Get transaction ISO 8583 format');
  console.log('  GET  /api/transactions/:id/iso8583/packed - Every message of it, binary packed (POSSIM-BIN v1)\n');
  console.log('💳 TRANSACTION ENDPOINTS:');
  console.log('  POST /api/transactions/process        - Process a payment');
  console.log('  GET  /api/transactions/history        - View transaction history');
  console.log('  GET  /api/transactions/:id            - Get transaction details');
  console.log('  POST /api/transactions/:id/refund     - Refund (APPROVED or CAPTURED; optional {amount}; capped)');
  console.log('  GET  /api/transactions/:id/refunds    - List refunds for a transaction');
  console.log('  POST /api/transactions/:id/reversal   - Reverse an APPROVED auth with no refunds, or void an AUTHORIZED tab (0400)');
  console.log('  POST /api/transactions/:id/capture    - Capture a pre-auth with optional tip (0220/0230; capture_mode preauth)');
  console.log('  GET  /api/transactions/:id/capture    - Stored capture (0220/0230)');
  console.log('  POST /api/transactions/:id/incremental - Raise an open tab\'s hold (incremental 0100/0110)');
  console.log('  GET  /api/transactions/:id/incrementals - Incremental authorizations of a tab');
  console.log('  POST /api/orders                      - Open a split-tender order {total_amount}');
  console.log('  POST /api/orders/:id/tenders          - Pay part of it: card (any /process options) or cash');
  console.log('  GET  /api/orders/:id                  - Order with its tenders and balance due');
  console.log('  POST /api/orders/:id/void             - Void an unpaid order (0400 per approved card tender)');
  console.log('  GET  /api/transactions/:id/apdu-trace - Card/terminal APDU trace, TVR/TSI/CVM/CID explained');
  console.log('  GET  /api/transactions/:id/device-log - Trace as a logcat (threadtime) device log');
  console.log('  POST /api/cards/blocks                - Block a card {transaction_id | card_number, reason}: next auth declines 59');
  console.log('  POST /api/cards/blocks/:id/release    - Release a card block');
  console.log('  GET  /api/cards/blocks                - Card blocks (masked; ?active=true|false)\n');
  console.log('📦 BATCH SETTLEMENT:');
  console.log('  GET  /api/batches/open?merchant_id=   - What would settle now (totals, held tabs/tenders)');
  console.log('  POST /api/batches/close               - Close the batch {merchant_id?}: totals, 0500/0510, clearing file');
  console.log('  GET  /api/batches[?merchant_id=]      - Closed batches');
  console.log('  GET  /api/batches/:id                 - Batch with items');
  console.log('  GET  /api/batches/:id/clearing-file   - Clearing file (POSSIM-CLR v1, fixed width)');
  console.log('  GET  /api/batches/:id/iso8583/packed  - 0500/0510 per currency, binary packed\n');
  console.log('🧰 SUPPORT TOOLS:');
  console.log('  GET  /api/faults                      - Fault catalogue (opt-in "fault" on /process)');
  console.log('  POST /api/tools/emv-decode            - Decode TVR/TSI/CVM/CID/SW/TLV/DE55/APDU log');
  console.log('  POST /api/tools/iso8583/unpack        - Unpack a binary ISO 8583 message {hex, header?}');
  console.log('  GET  /api/terminal/config             - Terminal profile (TID, MID, AIDs, CAPKs, limits)');
  console.log('  PUT  /api/terminal/config             - Update the profile (partial); DELETE restores defaults\n');
  console.log('🧪 UTILITY ENDPOINTS:');
  console.log('  GET  /api/test-cards                  - Get test card numbers');
  console.log('  GET  /api/health                      - Health check');
  console.log('  POST /api/admin/reset                 - Reset database');
  console.log('============================================================\n');

  app.listen(PORT, () => {
    // Server started
    console.log(`  Test-card expiry: ${TEST_EXP} (${TEST_EXP_INFO.source}${TEST_EXP_INFO.ignored ? `; ignored invalid TEST_EXP "${TEST_EXP_INFO.ignored}"` : ''})`);
    if (process.env.SIM_NOW) {
      console.log(`  SIM_NOW set: authorization date pinned to ${simNow().toISOString()}`);
    }
  });
}).catch(err => {
  console.error('❌ Failed to initialize database:', err);
  process.exit(1);
});
