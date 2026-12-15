// emv-iso8583.js
// EMV + ISO 8583 with realistic TLV, scheme-flavored sample data

const EMV_TAGS = {
  '9F06': { name: 'Application Identifier (AID) - terminal', category: 'Application' },
  '5F2A': { name: 'Transaction Currency Code', category: 'Transaction' },
  '82':   { name: 'Application Interchange Profile (AIP)', category: 'Application' },
  '9F26': { name: 'Application Cryptogram', category: 'Cryptography' },
  '95':   { name: 'Terminal Verification Results (TVR)', category: 'Security' },
  '9B':   { name: 'Transaction Status Information (TSI)', category: 'Security' },
  '9F27': { name: 'Cryptogram Information Data', category: 'Cryptography' },
  '9F36': { name: 'Application Transaction Counter (ATC)', category: 'Application' },
  '9F10': { name: 'Issuer Application Data (IAD)', category: 'Application' },
  '9F37': { name: 'Unpredictable Number', category: 'Security' },
  '9F02': { name: 'Amount, Authorised', category: 'Transaction' },
  '9F03': { name: 'Amount, Other', category: 'Transaction' },
  '9F1A': { name: 'Terminal Country Code', category: 'Terminal' },
  '9C':   { name: 'Transaction Type', category: 'Transaction' },
  '9A':   { name: 'Transaction Date', category: 'Transaction' },
  '9F21': { name: 'Transaction Time', category: 'Transaction' },
  '84':   { name: 'Dedicated File Name', category: 'Application' },
  '9F34': { name: 'CVM Results', category: 'Security' },
  '9F35': { name: 'Terminal Type', category: 'Terminal' },
  '9F1E': { name: 'IFD Serial Number', category: 'Terminal' },
  '9F39': { name: 'POS Entry Mode', category: 'Terminal' },
  '9F66': { name: 'Terminal Transaction Qualifiers (TTQ)', category: 'Terminal' },
  '9F33': { name: 'Terminal Capabilities', category: 'Terminal' },
  '9F1D': { name: 'Terminal Risk Management Data', category: 'Terminal' },
  '5F20': { name: 'Cardholder Name', category: 'Card' },
  '8A':   { name: 'Authorisation Response Code', category: 'Response' },
  '9F08': { name: 'Application Version Number', category: 'Application' },
  '9F07': { name: 'Application Usage Control', category: 'Application' }
};

const ISO8583_FIELDS = {
  '0':   { name: 'Message Type Indicator (MTI)', type: 'numeric', length: 4, category: 'Control' },
  '1':   { name: 'Bitmap', type: 'binary', length: 8, category: 'Control' },
  '2':   { name: 'Primary Account Number (PAN)', type: 'numeric', length: 19, category: 'Card' },
  '3':   { name: 'Processing Code', type: 'numeric', length: 6, category: 'Transaction' },
  '4':   { name: 'Amount, Transaction', type: 'numeric', length: 12, category: 'Transaction' },
  '11':  { name: 'System Trace Audit Number (STAN)', type: 'numeric', length: 6, category: 'Transaction' },
  '12':  { name: 'Time, Transaction (hhmmss)', type: 'numeric', length: 6, category: 'Transaction' },
  '13':  { name: 'Date, Transaction (MMDD)', type: 'numeric', length: 4, category: 'Transaction' },
  '15':  { name: 'Date, Settlement (MMDD)', type: 'numeric', length: 4, category: 'Settlement' },
  '22':  { name: 'POS Entry Mode', type: 'numeric', length: 3, category: 'Terminal' },
  '37':  { name: 'Retrieval Reference Number', type: 'alphanumeric', length: 12, category: 'Transaction' },
  '38':  { name: 'Authorization Identification Response', type: 'alphanumeric', length: 6, category: 'Response' },
  '39':  { name: 'Response Code', type: 'numeric', length: 2, category: 'Response' },
  '41':  { name: 'Card Acceptor Terminal Identification', type: 'alphanumeric', length: 8, category: 'Terminal' },
  '42':  { name: 'Card Acceptor Identification Code', type: 'alphanumeric', length: 15, category: 'Merchant' },
  '49':  { name: 'Currency Code, Transaction', type: 'numeric', length: 3, category: 'Transaction' },
  '50':  { name: 'Currency Code, Settlement', type: 'numeric', length: 3, category: 'Settlement' },
  '52':  { name: 'PIN Data', type: 'binary', length: 8, category: 'Security' },
  '54':  { name: 'Additional Amounts', type: 'alphanumeric', length: 120, category: 'Transaction' },
  '55':  { name: 'Integrated Circuit Card (ICC) Data', type: 'binary', length: 255, category: 'Security' },
  '61':  { name: 'Point of Service (POS) Data', type: 'alphanumeric', length: 8, category: 'Terminal' },
  '62':  { name: 'Card Issuer\'s Network Identification Code', type: 'alphanumeric', length: 255, category: 'Card' },
  '63':  { name: 'POS Data Code', type: 'alphanumeric', length: 255, category: 'Terminal' },
  '74':  { name: 'Credits, Number', type: 'numeric', length: 10, category: 'Settlement' },
  '76':  { name: 'Debits, Number', type: 'numeric', length: 10, category: 'Settlement' },
  '86':  { name: 'Credits, Amount', type: 'numeric', length: 16, category: 'Settlement' },
  '88':  { name: 'Debits, Amount', type: 'numeric', length: 16, category: 'Settlement' },
  '90':  { name: 'Original Data Elements', type: 'numeric', length: 42, category: 'Reversal' },
  '95':  { name: 'Terminal Verification Results', type: 'binary', length: 5, category: 'Security' },
  '99':  { name: 'Transaction PIN Data', type: 'binary', length: 8, category: 'Security' },
  '100': { name: 'Receiving Institution Identification Code', type: 'numeric', length: 11, category: 'Institutional' },
  '102': { name: 'Account Identification 1', type: 'alphanumeric', length: 28, category: 'Account' },
  '103': { name: 'Account Identification 2', type: 'alphanumeric', length: 28, category: 'Account' },
  '97':  { name: 'Amount, Net Settlement', type: 'x+n', length: 17, category: 'Settlement' }
};

// ------------------------
// PAN truncation (PCI DSS Req. 3.4: show at most first 6 / last 4)
// ------------------------

// DEF-003: the full PAN stays inside the message object; everything that leaves it
// (API response, hex_message, SQLite) carries the truncated form, e.g. 411111******1111.
function maskPan(pan) {
  const digits = String(pan || '');
  if (digits.length < 13) return '*'.repeat(digits.length);
  return digits.slice(0, 6) + '*'.repeat(digits.length - 10) + digits.slice(-4);
}

// ------------------------
// Card expiry (DEF-005)
// ------------------------

// "Now" for authorization. SIM_NOW pins it for tests (any Date-parsable value,
// e.g. 2028-12-31T23:59:59Z); otherwise the real clock. An invalid SIM_NOW is ignored.
function simNow() {
  const pinned = process.env.SIM_NOW;
  if (pinned) {
    const d = new Date(pinned);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

// A card with expiry MM/YY is valid through the last day of that month (20YY).
// Compared in UTC, like DE12/13. Expects a format- and month-validated "MM/YY".
function isCardExpired(expMMYY, now = simNow()) {
  const [mm, yy] = String(expMMYY).split('/').map(Number);
  const expMonthIndex = (2000 + yy) * 12 + (mm - 1);
  const nowMonthIndex = now.getUTCFullYear() * 12 + now.getUTCMonth();
  return nowMonthIndex > expMonthIndex;
}

// ------------------------
// Message helpers
// ------------------------

// DE49 / tag 5F2A: ISO 4217 numeric codes. Only 2-decimal currencies, because DE4 is built
// as amount * 100 (a 0-decimal currency such as JPY would need a different exponent).
const CURRENCIES = { USD: '840', EUR: '978', GBP: '826', CAD: '124', AUD: '036', MXN: '484' };

function currencyNumeric(code) {
  if (typeof code !== 'string') return null;
  return CURRENCIES[code.trim().toUpperCase()] || null;
}

// Card profile shared with the APDU trace (apdu-trace.js): AIP = DDA, cardholder verification,
// terminal risk management and issuer authentication supported.
const CARD_AIP = '3C00';

// Tag 9F36: the simulated card's ATC, derived from the STAN so the trace and DE55 agree.
function atcFromStan(stan) {
  return ((parseInt(stan, 10) || 1) % 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
}

// Terminal results at 1st GENERATE AC for a plain online-only contact sale (floor limit 0):
// TVR byte 4 bit 8 "exceeds floor limit"; TSI = ODA, CVM, card risk mgmt, terminal risk mgmt.
// The 0100 is sent after 1st GENERATE AC, so DE55 carries these pre-online values (no issuer
// authentication yet). The server overrides them from the transaction's APDU trace.
const DEFAULT_TVR = '0000008000';
const DEFAULT_TSI = 'E800';

// DE11: sequential STAN per backend process, 000001-999999, then wraps to 000001.
let stanCounter = 0;
function nextStan() {
  stanCounter = (stanCounter % 999999) + 1;
  return String(stanCounter).padStart(6, '0');
}

// DE12/DE13 and tags 9A/9F21 are the terminal's LOCAL date/time (the server's time zone).
function localStamp(now) {
  const p = (n) => String(n).padStart(2, '0');
  const yy = p(now.getFullYear() % 100);
  const mm = p(now.getMonth() + 1);
  const dd = p(now.getDate());
  const hhmmss = p(now.getHours()) + p(now.getMinutes()) + p(now.getSeconds());
  return { hhmmss, mmdd: mm + dd, yymmdd: yy + mm + dd };
}

// DE37: retrieval reference number (an12) derived from a transaction id, like the lab SOAP service.
function retrievalRef(transactionId) {
  return String(transactionId || '').replace(/[^0-9a-zA-Z]/g, '').slice(0, 12).toUpperCase().padEnd(12, '0');
}

const fixedAn = (v, len) => String(v == null ? '' : v).slice(0, len).padEnd(len, ' ');

// ------------------------
// TLV Utilities
// ------------------------

// Encoder: JSON {tag: valueHex} -> TLV hex
function buildTLV(tag, valueHex) {
  const cleanTag = tag.toUpperCase();
  const cleanValue = (valueHex || '').toUpperCase();
  const valueBytes = cleanValue.length / 2;

  let lengthHex;
  if (valueBytes < 128) {
    lengthHex = valueBytes.toString(16).padStart(2, '0').toUpperCase();
  } else {
    const len = valueBytes.toString(16).toUpperCase();
    lengthHex = '81' + len.padStart(2, '0');
  }

  return cleanTag + lengthHex + cleanValue;
}

// Decoder: TLV hex -> { tag: valueHex }
function decodeTLV(hex) {
  const result = {};
  let i = 0;

  while (i < hex.length) {
    // TAG
    let tag = hex.substring(i, i + 2);
    i += 2;

    if ((parseInt(tag, 16) & 0x1F) === 0x1F) {
      tag += hex.substring(i, i + 2);
      i += 2;
    }

    // LENGTH
    let lengthByte = hex.substring(i, i + 2);
    i += 2;

    let length = parseInt(lengthByte, 16);

    if (lengthByte === '81') {
      const nextByte = hex.substring(i, i + 2);
      i += 2;
      length = parseInt(nextByte, 16);
    }

    // VALUE
    const value = hex.substring(i, i + length * 2);
    i += length * 2;

    result[tag.toUpperCase()] = value.toUpperCase();
  }

  return result;
}

// Pretty printer: TLV hex -> { tag: { name, category, value } }
function prettyPrintTLV(hex) {
  const decoded = decodeTLV(hex);
  const pretty = {};

  for (const [tag, value] of Object.entries(decoded)) {
    const def = EMV_TAGS[tag] || { name: 'Unknown Tag', category: 'Unknown' };
    pretty[tag] = {
      name: def.name,
      category: def.category,
      value: value
    };
  }

  return pretty;
}

// Reverse encoder: JSON { tag: valueHex } -> TLV hex
function jsonToTLV(json) {
  let hex = '';
  for (const [tag, valueHex] of Object.entries(json)) {
    hex += buildTLV(tag, valueHex);
  }
  return hex;
}

// ------------------------
// EMVTags
// ------------------------

class EMVTags {
  constructor() {
    this.tags = {};
    this.initializeTags();
  }

  initializeTags() {
    Object.assign(this.tags, EMV_TAGS);
  }

  addTag(tagNumber, tagData) {
    this.tags[tagNumber] = tagData;
  }

  getTag(tagNumber) {
    return this.tags[tagNumber];
  }

  getAll() {
    return this.tags;
  }

  getTLVHex() {
    let hex = '';
    for (const [tag, data] of Object.entries(this.tags)) {
      const valueHex = (data.value || '').toUpperCase();
      if (!valueHex) continue;
      hex += buildTLV(tag, valueHex);
    }
    return hex;
  }

  decodeTLV() {
    return decodeTLV(this.getTLVHex());
  }

  prettyPrint() {
    return prettyPrintTLV(this.getTLVHex());
  }

  toJSON() {
    const result = {};
    for (const [tag, data] of Object.entries(this.tags)) {
      result[tag] = {
        name: data.name,
        value: data.value || '',
        category: data.category
      };
    }
    return result;
  }

  fromJSON(json) {
    for (const [tag, valueHex] of Object.entries(json)) {
      if (!this.tags[tag]) {
        this.tags[tag] = {
          name: 'Custom Tag',
          category: 'Custom',
          value: valueHex
        };
      } else {
        this.tags[tag].value = valueHex;
      }
    }
  }
}

// ------------------------
// ISO8583Message
// ------------------------

// Set bit n (1-based, left to right) in a 16-hex-character bitmap.
function setBit(bitmapHex, n) {
  const pos = Math.floor((n - 1) / 8) * 2;
  const byteValue = parseInt(bitmapHex.substr(pos, 2), 16) | (1 << (7 - ((n - 1) % 8)));
  return bitmapHex.slice(0, pos) + byteValue.toString(16).padStart(2, '0').toUpperCase() + bitmapHex.slice(pos + 2);
}

class ISO8583Message {
  constructor() {
    this.mti = '0100'; // Payment Request
    this.bitmap = '0000000000000000';
    // Secondary bitmap (DE65-128): null until such a field is set, so every message that only
    // uses DE2-64 keeps exactly its old primary bitmap and hex.
    this.secondaryBitmap = null;
    this.fields = {};
    this.fieldDefinitions = {};
    Object.assign(this.fieldDefinitions, ISO8583_FIELDS);
  }

  setMTI(mti) {
    this.mti = mti;
  }

  setField(fieldNumber, value) {
    this.fields[fieldNumber] = value;
    this.setBitmapBit(parseInt(fieldNumber, 10));
  }

  setBitmapBit(fieldNumber) {
    // DEF-008: the primary bitmap is 8 bytes held as 16 hex characters, so byte N lives at
    // hex characters 2N and 2N+1. (The old code read characters N and N+1, which misplaced
    // every bit from DE9 up.) Bit 1 flags a secondary bitmap and is never set here, and
    // DE65-128 are not supported, so only DE2-DE64 are marked.
    if (fieldNumber >= 2 && fieldNumber <= 64) {
      const byteIndex = Math.floor((fieldNumber - 1) / 8);
      const bitIndex = 7 - ((fieldNumber - 1) % 8);
      const pos = byteIndex * 2;
      const byteValue = parseInt(this.bitmap.substr(pos, 2), 16) | (1 << bitIndex);
      this.bitmap = this.bitmap.slice(0, pos)
        + byteValue.toString(16).padStart(2, '0').toUpperCase()
        + this.bitmap.slice(pos + 2);
    } else if (fieldNumber >= 65 && fieldNumber <= 128) {
      // Settlement (0500/0510): bit 1 of the primary bitmap flags the secondary bitmap,
      // which marks DE65-128 the same way (byte N at hex characters 2N and 2N+1).
      if (this.secondaryBitmap === null) this.secondaryBitmap = '0000000000000000';
      this.bitmap = setBit(this.bitmap, 1);
      this.secondaryBitmap = setBit(this.secondaryBitmap, fieldNumber - 64);
    }
  }

  // Remove a field and clear its bitmap bit (used when a magnetic-stripe 0100 carries no DE55).
  removeField(fieldNumber) {
    const n = parseInt(fieldNumber, 10);
    delete this.fields[String(n)];
    if (n >= 2 && n <= 64) {
      const byteIndex = Math.floor((n - 1) / 8);
      const pos = byteIndex * 2;
      const byteValue = parseInt(this.bitmap.substr(pos, 2), 16) & ~(1 << (7 - ((n - 1) % 8)));
      this.bitmap = this.bitmap.slice(0, pos) + byteValue.toString(16).padStart(2, '0').toUpperCase() + this.bitmap.slice(pos + 2);
    }
  }

  getBitmap() {
    return this.bitmap;
  }

  getSecondaryBitmap() {
    return this.secondaryBitmap;
  }

  getFields() {
    return this.fieldDefinitions;
  }

  toHex(fields = this.fields) {
    let hex = this.mti + this.bitmap + (this.secondaryBitmap || '');
    for (const [field, value] of Object.entries(fields)) {
      const str = value.toString();
      hex += Buffer.from(str, 'utf8').toString('hex').toUpperCase();
    }
    return hex;
  }

  toJSON() {
    return {
      mti: this.mti,
      bitmap: this.bitmap,
      fields: this.fields
    };
  }
}

// ------------------------
// EMVTransaction
// ------------------------

class EMVTransaction {
  constructor(
    transactionId,
    cardNumber,
    amount,
    scheme = 'visa',
    interfaceType = 'contact',
    options = {}
  ) {
    this.transactionId = transactionId;
    this.cardNumber = cardNumber;
    this.amount = amount;
    this.scheme = scheme.toLowerCase();
    this.interfaceType = interfaceType.toLowerCase();
    this.currency = currencyNumeric(options.currency || 'USD') || '840';
    this.merchantId = options.merchantId || 'MERCHANT01';
    this.terminalId = options.terminalId || 'TERM0001';
    this.countryCode = options.countryCode || '0840';
    this.now = options.now || new Date();
    this.authIdResponse = null;
    this.stan = this.generateSTAN();
    this.emvTags = new EMVTags();
    this.iso8583Message = new ISO8583Message();
    this.buildTransaction();
  }

  generateSTAN() {
    return nextStan();
  }

  buildTransaction() {
    const stamp = localStamp(this.now);

    // ISO 8583 core fields (0100 authorization request)
    this.iso8583Message.setField('2', this.cardNumber);
    this.iso8583Message.setField('3', '000000'); // purchase, default accounts
    this.iso8583Message.setField(
      '4',
      // DEF-001: round, don't floor. 19.99 * 100 = 1998.9999999999998 in binary floating point.
      Math.round(Number(this.amount) * 100).toString().padStart(12, '0')
    );
    this.iso8583Message.setField('11', this.stan);
    this.iso8583Message.setField('12', stamp.hhmmss); // local time
    this.iso8583Message.setField('13', stamp.mmdd);   // local date
    // DE39 in the 0100 is kept for backward compatibility (DEF-002 tests); the real
    // response code is in the 0110 (getResponseISO8583Data).
    this.iso8583Message.setField('39', '00');
    this.iso8583Message.setField('41', fixedAn(this.terminalId, 8));
    this.iso8583Message.setField('42', fixedAn(this.merchantId, 15));
    this.iso8583Message.setField('49', this.currency);

    // Scheme-flavored EMV values
    const dateYYMMDD = stamp.yymmdd;
    const timeHHMMSS = stamp.hhmmss;

    let aid;
    let appVersion;
    let usageControl;

    switch (this.scheme) {
      case 'mastercard':
        aid = 'A0000000041010';      // Mastercard AID (sample)
        appVersion = '0002';         // Sample version
        usageControl = 'F840';       // Sample usage control
        break;
      case 'amex':
        aid = 'A00000002501';        // Amex AID (sample)
        appVersion = '0001';
        usageControl = 'F800';
        break;
      case 'discover':
        aid = 'A0000001523010';      // Discover AID (sample)
        appVersion = '0001';
        usageControl = 'F800';
        break;
      case 'visa':
      default:
        aid = 'A0000000031010';      // Visa AID (sample)
        appVersion = '008C';         // Sample version
        usageControl = 'F800';       // Sample usage control
        break;
    }

    // EMV tags
    this.emvTags.addTag('9F06', {
      name: 'Application Identifier (AID) - terminal',
      category: 'Application',
      value: aid
    });
    this.emvTags.addTag('9F08', {
      name: 'Application Version Number',
      category: 'Application',
      value: appVersion
    });
    this.emvTags.addTag('9F07', {
      name: 'Application Usage Control',
      category: 'Application',
      value: usageControl
    });
    this.emvTags.addTag('9F26', {
      name: 'Application Cryptogram',
      category: 'Cryptography',
      value: 'ABCDEF0123456789'
    });
    this.emvTags.addTag('95', {
      name: 'Terminal Verification Results (TVR)',
      category: 'Security',
      value: DEFAULT_TVR
    });
    this.emvTags.addTag('9B', {
      name: 'Transaction Status Information (TSI)',
      category: 'Security',
      value: DEFAULT_TSI
    });
    this.emvTags.addTag('9F37', {
      name: 'Unpredictable Number',
      category: 'Security',
      value: '11223344'
    });
    this.emvTags.addTag('9F10', {
      name: 'Issuer Application Data (IAD)',
      category: 'Application',
      value: '06010A03A00000'
    });
    this.emvTags.addTag('9F1A', {
      name: 'Terminal Country Code',
      category: 'Terminal',
      value: this.countryCode
    });
    this.emvTags.addTag('5F2A', {
      name: 'Transaction Currency Code',
      category: 'Transaction',
      value: '0' + this.currency
    });
    this.emvTags.addTag('9C', {
      name: 'Transaction Type',
      category: 'Transaction',
      value: '00' // Purchase
    });
    this.emvTags.addTag('9A', {
      name: 'Transaction Date',
      category: 'Transaction',
      value: dateYYMMDD
    });
    this.emvTags.addTag('9F21', {
      name: 'Transaction Time',
      category: 'Transaction',
      value: timeHHMMSS
    });

    // DE55 completeness (B1): tags commonly required for an online (ARQC) authorization
    const amountN12 = this.iso8583Message.fields['4'];
    this.emvTags.addTag('82', { name: 'Application Interchange Profile (AIP)', category: 'Application', value: CARD_AIP });
    this.emvTags.addTag('9F02', { name: 'Amount, Authorised', category: 'Transaction', value: amountN12 });
    this.emvTags.addTag('9F03', { name: 'Amount, Other', category: 'Transaction', value: '000000000000' });
    this.emvTags.addTag('9F27', { name: 'Cryptogram Information Data', category: 'Cryptography', value: '80' }); // ARQC
    this.emvTags.addTag('9F36', { name: 'Application Transaction Counter (ATC)', category: 'Application', value: atcFromStan(this.stan) });

    // Field 55: EMV TLV
    const tlvHex = this.emvTags.getTLVHex();
    this.iso8583Message.setField('55', tlvHex);
  }

  // DEF-002: write the authorization decision: DE39 and EMV tag 8A (Authorisation Response Code,
  // an2, so '51' is stored as ASCII hex 3531). The 0100 keeps them for backward compatibility;
  // the 0110 from getResponseISO8583Data() is where they properly belong.
  // authCode (approvals only) becomes DE38 in the 0110: its last 6 characters.
  setAuthorizationResult(responseCode, authCode = null) {
    const code = String(responseCode == null ? '' : responseCode).padStart(2, '0').slice(0, 2);
    this.responseCode = code;
    this.authIdResponse = authCode ? String(authCode).slice(-6) : null;
    this.iso8583Message.setField('39', code);
    this.emvTags.addTag('8A', {
      name: 'Authorisation Response Code',
      category: 'Response',
      value: Buffer.from(code, 'ascii').toString('hex').toUpperCase()
    });
    if (!this.noICC) this.iso8583Message.setField('55', this.emvTags.getTLVHex());
  }

  // Partial approval: the issuer approved less than the 0100's DE4. Only the 0110 changes (DE4);
  // the 0100 and DE55 (9F02) keep the requested amount the card and terminal used.
  setApprovedAmount(amountMinor) {
    this.approvedAmountMinor = amountMinor;
  }

  // B2: TVR (95) and TSI (9B) as the terminal had them at 1st GENERATE AC (from the APDU trace),
  // so DE55 agrees with the trace (e.g. expired card, PIN try limit exceeded).
  setTerminalResults({ tvr, tsi } = {}) {
    if (tvr) this.emvTags.addTag('95', { name: 'Terminal Verification Results (TVR)', category: 'Security', value: tvr });
    if (tsi) this.emvTags.addTag('9B', { name: 'Transaction Status Information (TSI)', category: 'Security', value: tsi });
    this.iso8583Message.setField('55', this.emvTags.getTLVHex());
  }

  // Opt-in entry mode (only when the request supplies entry_mode): DE22 in the 0100, tag 9F39 in
  // DE55 for chip/contactless, 9F66 (TTQ) for contactless. Magnetic stripe: DE22 only, and the
  // server removes DE55 (removeField) after the decision. The default 0100 never has DE22.
  setEntryData({ posEntryMode, entryModeTag, ttq } = {}) {
    if (posEntryMode) this.iso8583Message.setField('22', posEntryMode);
    if (entryModeTag) this.emvTags.addTag('9F39', { name: 'POS Entry Mode', category: 'Terminal', value: entryModeTag });
    if (ttq) this.emvTags.addTag('9F66', { name: 'Terminal Transaction Qualifiers (TTQ)', category: 'Terminal', value: ttq });
    this.iso8583Message.setField('55', this.emvTags.getTLVHex());
  }

  removeICCData() {
    this.noICC = true;
    this.iso8583Message.removeField('55');
  }

  getEMVData() {
    return {
      scheme: this.scheme,
      tags: this.emvTags.toJSON(),
      tlv_hex: this.emvTags.getTLVHex(),
      decoded: this.emvTags.decodeTLV(),
      pretty: this.emvTags.prettyPrint()
    };
  }

  // The 0100 authorization request, as returned and stored.
  getISO8583Data() {
    return messageData(this.iso8583Message);
  }

  // The 0110 authorization response: echoes DE2/3/4/11/12/13/41/42/49, adds DE38 (approvals)
  // and DE39, and carries the issuer's tag 8A in DE55.
  getResponseISO8583Data() {
    const req = this.iso8583Message.fields;
    const msg = new ISO8583Message();
    msg.setMTI('0110');
    for (const de of ['2', '3', '4', '11', '12', '13']) msg.setField(de, req[de]);
    // Partial approval (DE39 10): the 0110's DE4 carries the approved amount, not the requested one.
    if (this.approvedAmountMinor !== undefined && this.approvedAmountMinor !== null) {
      msg.setField('4', String(this.approvedAmountMinor).padStart(12, '0'));
    }
    if (this.authIdResponse) msg.setField('38', this.authIdResponse);
    msg.setField('39', this.responseCode || req['39']);
    for (const de of ['41', '42', '49']) msg.setField(de, req[de]);
    const tag8A = this.emvTags.getTag('8A');
    if (tag8A && tag8A.value && !this.noICC) msg.setField('55', buildTLV('8A', tag8A.value));
    return messageData(msg);
  }

  getField55Pretty() {
    const tlvHex = this.iso8583Message.fields['55'] || '';
    return {
      tlv_hex: tlvHex,
      decoded: decodeTLV(tlvHex),
      pretty: prettyPrintTLV(tlvHex)
    };
  }

  setField55FromJSON(json) {
    this.emvTags.fromJSON(json);
    const tlvHex = this.emvTags.getTLVHex();
    this.iso8583Message.setField('55', tlvHex);
  }

  generateTLVHex() {
    return this.emvTags.getTLVHex();
  }
}

// Returned/stored form of a message. DEF-003: DE2 is truncated (first 6 / last 4) in the
// fields and in hex_message; the full PAN never leaves the message object.
function messageData(message) {
  const fieldDefs = message.getFields();
  const outFields = { ...message.fields };
  if (outFields['2'] && /^\d+$/.test(outFields['2'])) outFields['2'] = maskPan(outFields['2']);

  const fields = {};
  for (const fieldNum of Object.keys(outFields).sort((a, b) => a - b)) {
    const def = fieldDefs[fieldNum] || { name: 'Field ' + fieldNum, type: 'unknown' };
    fields[fieldNum] = { name: def.name, value: outFields[fieldNum] || '', type: def.type };
  }

  const out = {
    mti: message.mti,
    bitmap: message.getBitmap(),
    fields,
    hex_message: message.toHex(outFields)
  };
  // Only messages with DE65-128 (0500/0510) carry a secondary bitmap; others keep their keys.
  if (message.getSecondaryBitmap()) {
    return { mti: out.mti, bitmap: out.bitmap, secondary_bitmap: message.getSecondaryBitmap(), fields, hex_message: out.hex_message };
  }
  return out;
}

// Follow-up messages for a stored transaction: 0200 (refund, DE3 200000), 0400 (reversal,
// DE3 000000) and 0220 (pre-auth completion, DE3 000000). originalFields is the stored 0100 field
// map ({ '2': { value }, ... }); its DE2 is already truncated, so the follow-up never sees a full
// PAN. DE37 links to the original. extraFields (optional, e.g. DE38/DE39/DE54 on a 0220) adds
// fields; without it the 0200/0400 output is unchanged.
// DE90 Original Data Elements, n42: original MTI (n4) + original STAN (n6) + original transmission
// date/time (n10) + acquiring institution ID (n11) + forwarding institution ID (n11).
// Simulator convention: the 0100 carries no DE7, DE32 or DE33, so the date/time is DE13 + DE12
// (MMDDhhmmss) and both institution IDs are zeros. Built on every 0400 (buildFollowUpMessage).
function originalDataElements(originalFields, originalMti = '0100') {
  const value = (de) => (originalFields && originalFields[de] ? String(originalFields[de].value) : '');
  return String(originalMti).padStart(4, '0')
    + value('11').padStart(6, '0')
    + value('13').padStart(4, '0') + value('12').padStart(6, '0')
    + '0'.repeat(11)
    + '0'.repeat(11);
}

function buildFollowUpMessage({ mti, processingCode, amountMinor, originalTransactionId, originalFields, originalMti = '0100', extraFields = null, now = new Date() }) {
  const value = (de) => (originalFields && originalFields[de] ? originalFields[de].value : undefined);
  const stamp = localStamp(now);
  const msg = new ISO8583Message();
  msg.setMTI(mti);
  if (value('2')) msg.setField('2', value('2'));
  msg.setField('3', processingCode);
  msg.setField('4', String(amountMinor).padStart(12, '0'));
  msg.setField('11', nextStan());
  msg.setField('12', stamp.hhmmss);
  msg.setField('13', stamp.mmdd);
  msg.setField('37', retrievalRef(originalTransactionId));
  for (const de of ['41', '42', '49']) if (value(de)) msg.setField(de, value(de));
  if (mti === '0400') msg.setField('90', originalDataElements(originalFields, originalMti));
  if (extraFields) {
    for (const [de, v] of Object.entries(extraFields)) if (v !== undefined && v !== null && v !== '') msg.setField(de, v);
  }
  return messageData(msg);
}

// DE54 Additional Amounts, one amount: account type (n2) + amount type (n2) + currency (n3) +
// sign (C/D) + amount (n12). Simulator convention: amount type 44 marks the gratuity (tip).
// Networks define their own amount-type codes; check the scheme spec before treating this
// value as a network fact.
const GRATUITY_AMOUNT_TYPE = '44';
function additionalAmount({ amountMinor, currencyNumeric: cur, amountType = GRATUITY_AMOUNT_TYPE, accountType = '00', sign = 'C' }) {
  return accountType + amountType + String(cur).padStart(3, '0') + sign + String(amountMinor).padStart(12, '0');
}

// 0230: response to a 0220 completion advice. Echoes DE2 3 4 11 12 13 37 38 41 49 (as the 0110
// echoes the 0100) and carries DE39.
function buildCompletionResponse(completion, responseCode = '00') {
  const msg = new ISO8583Message();
  msg.setMTI('0230');
  for (const de of ['2', '3', '4', '11', '12', '13', '37', '38', '41', '49']) {
    const f = completion.fields[de];
    if (f && f.value) msg.setField(de, f.value);
  }
  msg.setField('39', responseCode);
  return messageData(msg);
}

// Response to a follow-up request: echoes the listed DEs that the request carries, adds DE39
// (and DE38 when given).
function echoResponse(mti, request, echo, responseCode, authId) {
  const msg = new ISO8583Message();
  msg.setMTI(mti);
  for (const de of echo) {
    const f = request.fields[de];
    if (f && f.value) msg.setField(de, f.value);
  }
  if (authId) msg.setField('38', String(authId).slice(0, 6).padEnd(6, '0'));
  msg.setField('39', responseCode);
  return messageData(msg);
}

// 0410: response to a 0400 reversal. Echoes DE2 3 4 11 12 13 37 41 49 90; DE39.
function buildReversalResponse(reversal, responseCode = '00') {
  return echoResponse('0410', reversal, ['2', '3', '4', '11', '12', '13', '37', '41', '49', '90'], responseCode, null);
}

// 0210: response to a 0200 refund. Echoes DE2 3 4 11 12 13 37 41 49; DE38 approval code; DE39.
function buildRefundResponse(refund, approvalCode, responseCode = '00') {
  return echoResponse('0210', refund, ['2', '3', '4', '11', '12', '13', '37', '41', '49'], responseCode, approvalCode);
}

// 0110: response to an incremental 0100 (raise an open tab's hold). Echoes DE2 3 4 11 12 13 37
// 41 42 49; DE38 = a new approval code (approvals only); DE39.
function buildIncrementalResponse(incremental, responseCode, approvalCode) {
  return echoResponse('0110', incremental, ['2', '3', '4', '11', '12', '13', '37', '41', '42', '49'],
    responseCode, responseCode === '00' ? approvalCode : null);
}

// 0500 reconciliation request for one batch and one currency, and its 0510 response.
// Simulator convention: sales are debits (DE76/DE88), refunds are credits (DE74/DE86).
// DE97 = debits - credits, signed: C = net amount due to the merchant, D = net owed by it.
function buildReconciliation({ terminalId, merchantId, currencyNumeric: cur, debitsCount, debitsMinor, creditsCount, creditsMinor, now = new Date() }) {
  const stamp = localStamp(now);
  const net = debitsMinor - creditsMinor;
  const msg = new ISO8583Message();
  msg.setMTI('0500');
  msg.setField('11', nextStan());
  msg.setField('12', stamp.hhmmss);
  msg.setField('13', stamp.mmdd);
  msg.setField('15', stamp.mmdd);
  msg.setField('41', String(terminalId).padEnd(8, ' ').slice(0, 8));
  msg.setField('42', String(merchantId).padEnd(15, ' ').slice(0, 15));
  msg.setField('50', String(cur).padStart(3, '0'));
  msg.setField('74', String(creditsCount).padStart(10, '0'));
  msg.setField('76', String(debitsCount).padStart(10, '0'));
  msg.setField('86', String(creditsMinor).padStart(16, '0'));
  msg.setField('88', String(debitsMinor).padStart(16, '0'));
  msg.setField('97', (net >= 0 ? 'C' : 'D') + String(Math.abs(net)).padStart(16, '0'));
  return messageData(msg);
}

// 0510: echoes the 0500's DE11-15, 41, 42, 50, 74-97 and adds DE39 (00 = in balance,
// 95 = reconcile error).
function buildReconciliationResponse(request, responseCode = '00') {
  const msg = new ISO8583Message();
  msg.setMTI('0510');
  for (const de of ['11', '12', '13', '15', '41', '42', '50', '74', '76', '86', '88', '97']) {
    const f = request.fields[de];
    if (f && f.value) msg.setField(de, f.value);
  }
  msg.setField('39', responseCode);
  return messageData(msg);
}

module.exports = {
  buildReconciliation,
  buildReconciliationResponse,
  EMVTags,
  ISO8583Message,
  EMVTransaction,
  maskPan,
  isCardExpired,
  simNow,
  currencyNumeric,
  CURRENCIES,
  nextStan,
  localStamp,
  retrievalRef,
  buildFollowUpMessage,
  additionalAmount,
  buildCompletionResponse,
  buildReversalResponse,
  buildRefundResponse,
  buildIncrementalResponse,
  originalDataElements,
  GRATUITY_AMOUNT_TYPE,
  CARD_AIP,
  atcFromStan,
  DEFAULT_TVR,
  DEFAULT_TSI,
  buildTLV,
  decodeTLV,
  prettyPrintTLV,
  jsonToTLV
};
