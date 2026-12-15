// Binary ISO 8583 packing, profile "POSSIM-BIN v1" (modelled on a typical ISO 8583:1987 binary
// host spec; a simulator profile, not a network specification).
//
//   length header  2 bytes binary, big-endian: message length without the header
//   MTI            n4 -> 2 bytes BCD
//   bitmaps        8 bytes binary each (secondary only when primary bit 1 is set)
//   n fixed        BCD, odd lengths left-padded with a 0 nibble (DE22 "051" -> 00 51)
//   DE2 n..19      LLVAR: 1 byte BCD digit count + BCD digits, odd counts right-padded F
//   an / ans fixed ASCII (DE39 is an2: the ARC "Z3" is not numeric)
//   DE54 ans..120  LLLVAR: 2 bytes BCD length + ASCII
//   DE55 b..255    LLLVAR: 2 bytes BCD byte count + raw bytes
//   DE97 x+n16     "C"/"D" ASCII + n16 BCD
//
// PCI: stored messages carry DE2 truncated (411111******1111). A masked digit packs as an F nibble
// (the APDU trace uses the same convention) and unpacks as "*", so a packed message never holds a
// full PAN. hex_message (ISO8583Message.toHex) is a different, simpler view and is not changed.

const PROFILE = 'POSSIM-BIN v1';

// format: n (BCD), an / ans (ASCII), b (raw bytes from hex), xn (C/D + BCD)
// len: fixed length (digits / chars / bytes); prefix: 0 fixed, 2 = LLVAR (1 byte BCD), 3 = LLLVAR (2 bytes BCD)
const SPEC = {
  2:  { format: 'n',   len: 19,  prefix: 2 },
  3:  { format: 'n',   len: 6,   prefix: 0 },
  4:  { format: 'n',   len: 12,  prefix: 0 },
  11: { format: 'n',   len: 6,   prefix: 0 },
  12: { format: 'n',   len: 6,   prefix: 0 },
  13: { format: 'n',   len: 4,   prefix: 0 },
  15: { format: 'n',   len: 4,   prefix: 0 },
  22: { format: 'n',   len: 3,   prefix: 0 },
  37: { format: 'an',  len: 12,  prefix: 0 },
  38: { format: 'an',  len: 6,   prefix: 0 },
  39: { format: 'an',  len: 2,   prefix: 0 },
  41: { format: 'ans', len: 8,   prefix: 0 },
  42: { format: 'ans', len: 15,  prefix: 0 },
  49: { format: 'n',   len: 3,   prefix: 0 },
  50: { format: 'n',   len: 3,   prefix: 0 },
  54: { format: 'ans', len: 120, prefix: 3 },
  55: { format: 'b',   len: 255, prefix: 3 },
  74: { format: 'n',   len: 10,  prefix: 0 },
  76: { format: 'n',   len: 10,  prefix: 0 },
  86: { format: 'n',   len: 16,  prefix: 0 },
  88: { format: 'n',   len: 16,  prefix: 0 },
  90: { format: 'n',   len: 42,  prefix: 0 },
  97: { format: 'xn',  len: 16,  prefix: 0 },
};

class PackError extends Error {
  constructor(message, de = null, offset = null) {
    super(message);
    this.de = de;
    this.offset = offset;
  }
}

const describe = (s) => `${s.format}${s.prefix ? '..' : ''}${s.len}${s.prefix === 2 ? ' LLVAR' : s.prefix === 3 ? ' LLLVAR' : ''}`;

// BCD of a digit string; masked digits ("*") become F nibbles. padLeft: odd length gets a leading 0
// nibble (fixed n); otherwise a trailing F (LLVAR n, e.g. a 15-digit Amex PAN).
function bcd(digits, de, padLeft) {
  if (!/^[0-9*]*$/.test(digits)) throw new PackError(`DE${de}: non-digit in an n field`, de);
  let nib = digits.replace(/\*/g, 'F');
  if (nib.length % 2) nib = padLeft ? `0${nib}` : `${nib}F`;
  return Buffer.from(nib, 'hex');
}

function bcdLen(n, bytes) {
  return Buffer.from(String(n).padStart(bytes * 2, '0'), 'hex');
}

function bitmapFor(numbers) {
  const primary = Buffer.alloc(8);
  const secondary = Buffer.alloc(8);
  const hasSecondary = numbers.some((n) => n > 64);
  if (hasSecondary) primary[0] |= 0x80;
  for (const n of numbers) {
    const map = n > 64 ? secondary : primary;
    const bit = (n > 64 ? n - 64 : n) - 1;
    map[Math.floor(bit / 8)] |= 0x80 >> (bit % 8);
  }
  return hasSecondary ? Buffer.concat([primary, secondary]) : primary;
}

// msg: { mti, fields: { "2": "4111..." | { value }, ... } } (the stored shape works as is).
// Returns { profile, mti, length, header_hex, packed_hex, hex (header + packed), layout }.
function pack(msg) {
  const mti = String(msg.mti || '');
  if (!/^\d{4}$/.test(mti)) throw new PackError('MTI must be 4 digits');
  const values = {};
  for (const [k, v] of Object.entries(msg.fields || {})) values[Number(k)] = v && typeof v === 'object' ? v.value : v;
  const numbers = Object.keys(values).map(Number).sort((a, b) => a - b);
  for (const n of numbers) if (!SPEC[n]) throw new PackError(`DE${n} is not in the ${PROFILE} profile`, n);

  const parts = [];
  const layout = [];
  let offset = 0;
  const push = (entry, prefix, value) => {
    layout.push({ ...entry, offset, prefix_hex: prefix.toString('hex').toUpperCase(), value_hex: value.toString('hex').toUpperCase(),
      bytes: prefix.length + value.length });
    parts.push(prefix, value);
    offset += prefix.length + value.length;
  };

  push({ de: 'MTI', format: 'n4 BCD', value: mti }, Buffer.alloc(0), bcd(mti, 'MTI', true));
  const bitmap = bitmapFor(numbers);
  push({ de: 'bitmap', format: bitmap.length === 16 ? 'b8 primary + b8 secondary' : 'b8 primary', value: bitmap.toString('hex').toUpperCase() },
    Buffer.alloc(0), bitmap);

  for (const n of numbers) {
    const s = SPEC[n];
    const raw = String(values[n] ?? '');
    let value;
    let count;
    if (s.format === 'n') {
      if (s.prefix === 0 && raw.length !== s.len) throw new PackError(`DE${n}: expected ${s.len} digits, got ${raw.length}`, n);
      value = bcd(raw, n, s.prefix === 0);
      count = raw.length;
    } else if (s.format === 'an' || s.format === 'ans') {
      if (s.prefix === 0 && raw.length !== s.len) throw new PackError(`DE${n}: expected ${s.len} characters, got ${raw.length}`, n);
      if (!/^[\x20-\x7E]*$/.test(raw)) throw new PackError(`DE${n}: non-printable character`, n);
      value = Buffer.from(raw, 'ascii');
      count = raw.length;
    } else if (s.format === 'b') {
      if (!/^([0-9A-Fa-f]{2})*$/.test(raw)) throw new PackError(`DE${n}: binary field must be even-length hex`, n);
      value = Buffer.from(raw, 'hex');
      count = value.length;
    } else { // xn: C/D + BCD
      if (!/^[CD]\d+$/.test(raw) || raw.length !== s.len + 1) throw new PackError(`DE${n}: expected C or D + ${s.len} digits`, n);
      value = Buffer.concat([Buffer.from(raw[0], 'ascii'), bcd(raw.slice(1), n, true)]);
      count = s.len;
    }
    if (count > s.len) throw new PackError(`DE${n}: length ${count} over the maximum ${s.len}`, n);
    const prefix = s.prefix ? bcdLen(count, s.prefix - 1) : Buffer.alloc(0);
    push({ de: n, format: describe(s), value: raw, length: count }, prefix, value);
  }

  const body = Buffer.concat(parts);
  if (body.length > 0xffff) throw new PackError('message longer than the 2-byte length header allows');
  const header = Buffer.from([body.length >> 8, body.length & 0xff]);
  return {
    profile: PROFILE,
    mti,
    length: body.length,
    header_hex: header.toString('hex').toUpperCase(),
    packed_hex: body.toString('hex').toUpperCase(),
    hex: Buffer.concat([header, body]).toString('hex').toUpperCase(),
    layout,
  };
}

// hex: packed message, with the 2-byte length header when header is true (default: detect it).
// Returns { profile, mti, bitmap, secondary_bitmap, fields: { "2": "411111******1111", ... }, length, layout }.
function unpack(hex, { header } = {}) {
  const clean = String(hex || '').replace(/\s+/g, '');
  if (!clean || !/^([0-9A-Fa-f]{2})+$/.test(clean)) throw new PackError('hex must be non-empty, even-length hex', null, 0);
  let buf = Buffer.from(clean, 'hex');
  let base = 0;
  const declared = buf.length >= 2 ? buf.readUInt16BE(0) : -1;
  const useHeader = header === undefined ? declared === buf.length - 2 : Boolean(header);
  if (useHeader) {
    if (declared !== buf.length - 2) throw new PackError(`length header says ${declared} bytes, message has ${buf.length - 2}`, 'header', 0);
    buf = buf.subarray(2);
    base = 2;
  }
  let pos = 0;
  const need = (n, de) => {
    if (pos + n > buf.length) throw new PackError(`truncated: ${typeof de === 'number' ? `DE${de}` : de} needs ${n} byte(s) at offset ${base + pos}`, de, base + pos);
    const out = buf.subarray(pos, pos + n);
    pos += n;
    return out;
  };
  const layout = [];
  const unbcd = (b, digits, padLeft) => {
    let s = b.toString('hex').toUpperCase();
    if (s.length > digits) s = padLeft ? s.slice(s.length - digits) : s.slice(0, digits);
    return s.replace(/F/g, '*');
  };

  const mti = unbcd(need(2, 'MTI'), 4, true);
  if (!/^\d{4}$/.test(mti)) throw new PackError(`MTI is not BCD (${mti})`, 'MTI', base);
  layout.push({ de: 'MTI', offset: base, value: mti });
  const primary = need(8, 'bitmap');
  const secondary = primary[0] & 0x80 ? need(8, 'bitmap') : null;
  layout.push({ de: 'bitmap', offset: base + 2, value: Buffer.concat([primary, secondary || Buffer.alloc(0)]).toString('hex').toUpperCase() });

  const numbers = [];
  for (let i = 1; i < 64; i++) if (primary[Math.floor(i / 8)] & (0x80 >> (i % 8))) numbers.push(i + 1);
  if (secondary) for (let i = 0; i < 64; i++) if (secondary[Math.floor(i / 8)] & (0x80 >> (i % 8))) numbers.push(i + 65);

  const fields = {};
  for (const n of numbers) {
    const s = SPEC[n];
    const at = base + pos;
    if (!s) throw new PackError(`DE${n} is set in the bitmap but not in the ${PROFILE} profile`, n, at);
    let count = s.len;
    if (s.prefix) {
      const lb = need(s.prefix - 1, n).toString('hex');
      if (!/^\d+$/.test(lb)) throw new PackError(`DE${n}: length prefix is not BCD`, n, at);
      count = Number(lb);
      if (count > s.len) throw new PackError(`DE${n}: length ${count} over the maximum ${s.len}`, n, at);
    }
    let value;
    if (s.format === 'n') value = unbcd(need(Math.ceil(count / 2), n), count, s.prefix === 0);
    else if (s.format === 'an' || s.format === 'ans') value = need(count, n).toString('ascii');
    else if (s.format === 'b') value = need(count, n).toString('hex').toUpperCase();
    else {
      const sign = need(1, n).toString('ascii');
      if (sign !== 'C' && sign !== 'D') throw new PackError(`DE${n}: sign must be C or D`, n, at);
      value = sign + unbcd(need(Math.ceil(s.len / 2), n), s.len, true);
    }
    fields[String(n)] = value;
    layout.push({ de: n, offset: at, format: describe(s), length: count, value });
  }
  if (pos !== buf.length) throw new PackError(`${buf.length - pos} trailing byte(s) after the last field`, null, base + pos);
  return {
    profile: PROFILE,
    mti,
    bitmap: primary.toString('hex').toUpperCase(),
    secondary_bitmap: secondary ? secondary.toString('hex').toUpperCase() : null,
    fields,
    length: buf.length,
    layout,
  };
}

module.exports = { PROFILE, SPEC, PackError, pack, unpack };
