import { test, expect } from '@playwright/test';
import { TEST_EXP } from './support/cards.js';
import { pack, unpack, PROFILE } from '../backend/iso8583-pack.js';

// Binary ISO 8583 packing, profile POSSIM-BIN v1 (backend/iso8583-pack.js): 2-byte binary length
// header, MTI and fixed n fields as BCD (odd lengths left-padded 0), binary bitmaps, DE2 LLVAR with
// masked digits as F nibbles, an/ans as ASCII, DE54/DE55 LLLVAR, DE97 C/D + BCD. Computed on request
// from the stored messages; hex_message (the ASCII-hex view) is a different view and stays unchanged.
const API = 'http://localhost:3001/api';
const CARDS = { VISA: '4111111111111111', AMEX: '378282246310005', MC: '5555555555554444', NSF: '4000000000000002' };
const FULL_PANS = Object.values(CARDS);

const merchant = () => `PACK-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

async function pay(request, extra = {}) {
  const res = await request.post(`${API}/transactions/process`, {
    data: { card_number: CARDS.VISA, exp_date: TEST_EXP, cvv: '123', amount: 19.99, ...extra },
  });
  expect(res.status()).toBe(200);
  return res.json();
}
const packed = async (request, id) => {
  const res = await request.get(`${API}/transactions/${id}/iso8583/packed`);
  expect(res.status()).toBe(200);
  return res.json();
};
const unpackApi = async (request, data) => request.post(`${API}/tools/iso8583/unpack`, { data });
const storedValues = (m) => Object.fromEntries(Object.entries(m.fields).map(([k, v]) => [k, v.value]));
const layoutOf = (m, de) => m.layout.find((l) => l.de === de);

test.describe('POSSIM-BIN v1 packer (unit, hand-computed vectors)', () => {
  const base = { mti: '0100', fields: { 2: '411111******1111', 3: '000000', 4: '000000001999', 11: '000123', 22: '051',
    41: 'TERM0001', 42: 'MERCHANT01     ', 49: '840', 55: '9F02060000000019998A023030' } };

  test('MTI is 2 bytes BCD, the bitmap 8 raw bytes, and the header the body length', () => {
    const p = pack(base);
    expect(p.profile).toBe(PROFILE);
    expect(p.packed_hex.slice(0, 4)).toBe('0100');
    expect(p.packed_hex.slice(4, 20)).toBe('7020040000C08200'); // 70: DE2 3 4 | 20: DE11 | 04: DE22 | C0: DE41 42 | 82: DE49 55
    expect(p.length).toBe(p.packed_hex.length / 2);
    expect(p.header_hex).toBe(p.length.toString(16).toUpperCase().padStart(4, '0'));
    expect(p.hex).toBe(p.header_hex + p.packed_hex);
  });

  test('DE2: 1-byte BCD digit count, masked digits as F nibbles; a 15-digit PAN is right-padded F', () => {
    expect(layoutOf(pack(base), 2)).toMatchObject({ prefix_hex: '16', value_hex: '411111FFFFFF1111', bytes: 9 });
    const amex = pack({ mti: '0100', fields: { 2: '378282*****0005' } });
    expect(layoutOf(amex, 2)).toMatchObject({ prefix_hex: '15', value_hex: '378282FFFFF0005F', bytes: 9 });
  });

  test('fixed n fields are BCD; odd lengths get a leading 0 nibble (DE22 051 -> 0051, DE49 840 -> 0840)', () => {
    const p = pack(base);
    expect(layoutOf(p, 4).value_hex).toBe('000000001999');
    expect(layoutOf(p, 22).value_hex).toBe('0051');
    expect(layoutOf(p, 49).value_hex).toBe('0840');
    expect(layoutOf(p, 11).value_hex).toBe('000123');
  });

  test('an/ans fields are ASCII; DE55 is LLLVAR: 2-byte BCD byte count + raw TLV bytes', () => {
    const p = pack(base);
    expect(layoutOf(p, 41).value_hex).toBe(Buffer.from('TERM0001').toString('hex').toUpperCase());
    expect(layoutOf(p, 42).value_hex).toBe(Buffer.from('MERCHANT01     ').toString('hex').toUpperCase());
    expect(layoutOf(p, 55)).toMatchObject({ prefix_hex: '0013', value_hex: '9F02060000000019998A023030', bytes: 15 });
  });

  test('DE97 is C/D in ASCII + n16 BCD; DE54 is LLLVAR ASCII', () => {
    const p = pack({ mti: '0500', fields: { 97: 'D0000000000000100', 54: '0044840C000000000850' } });
    expect(layoutOf(p, 97).value_hex).toBe('44' + '0000000000000100');
    expect(layoutOf(p, 54)).toMatchObject({ prefix_hex: '0020', bytes: 22 });
    expect(p.packed_hex.slice(4, 36)).toBe('8000000000000400' + '0000000080000000'); // bit 1 + DE54 | DE97
  });

  test('unpack(pack(m)) gives the fields back; errors name the data element and offset', () => {
    const p = pack(base);
    const u = unpack(p.hex);
    expect(u.fields).toEqual(Object.fromEntries(Object.entries(base.fields).map(([k, v]) => [String(k), v])));
    expect(() => unpack(p.packed_hex.slice(0, 40), { header: false })).toThrow(/truncated: DE3 needs 3 byte\(s\) at offset 19/);
    expect(() => unpack(p.packed_hex + '00', { header: false })).toThrow(/trailing byte/);
    expect(() => pack({ mti: '0100', fields: { 4: '1999' } })).toThrow(/DE4: expected 12 digits/);
    expect(() => pack({ mti: '0100', fields: { 2: '4111111111111111111111' } })).toThrow(/over the maximum 19/);
    expect(() => pack({ mti: '0100', fields: { 63: 'X' } })).toThrow(/DE63 is not in the/);
  });
});

test.describe('Packed messages from the simulator (API)', () => {
  test('chip sale: 0100 and 0110 round-trip to the stored fields and bitmaps', async ({ request }) => {
    const t = await pay(request, { entry_mode: 'chip' });
    const stored = await (await request.get(`${API}/transactions/${t.transaction_id}/iso8583`)).json();
    const p = await packed(request, t.transaction_id);
    expect(p.profile).toBe('POSSIM-BIN v1');
    expect(p.messages.map((m) => [m.role, m.mti])).toEqual([['authorization request', '0100'], ['authorization response', '0110']]);
    for (const [m, s] of [[p.messages[0], stored.iso8583], [p.messages[1], stored.response]]) {
      const res = await unpackApi(request, { hex: m.header_hex + m.packed_hex });
      expect(res.status()).toBe(200);
      const u = await res.json();
      expect(u.fields).toEqual(storedValues(s));
      expect(u.bitmap).toBe(s.bitmap);
      expect(u.length).toBe(m.length);
    }
    expect(layoutOf(p.messages[0], 22).value_hex).toBe('0051');
  });

  test('contactless Amex and fallback: 15-digit PAN padded F; fallback has no DE55 and still round-trips', async ({ request }) => {
    const ctls = await pay(request, { card_number: CARDS.AMEX, entry_mode: 'contactless' });
    const a = (await packed(request, ctls.transaction_id)).messages[0];
    expect(layoutOf(a, 2)).toMatchObject({ prefix_hex: '15', value_hex: '378282FFFFF0005F' });
    expect(layoutOf(a, 22).value_hex).toBe('0071');
    const fb = await pay(request, { entry_mode: 'fallback' });
    const f = (await packed(request, fb.transaction_id)).messages[0];
    expect(layoutOf(f, 55)).toBeUndefined();
    expect(layoutOf(f, 22).value_hex).toBe('0801');
    const u = await (await unpackApi(request, { hex: f.packed_hex, header: false })).json();
    expect(u.fields['55']).toBeUndefined();
  });

  test('tab captured with a tip, refunded twice: 0100, 0110, 0220 (DE54), 0230, 0200, 0210, 0200, 0210 in order', async ({ request }) => {
    const t = await pay(request, { amount: 50, capture_mode: 'preauth' });
    expect((await request.post(`${API}/transactions/${t.transaction_id}/capture`, { data: { tip_amount: 8.5 } })).status()).toBe(200);
    expect((await request.post(`${API}/transactions/${t.transaction_id}/refund`, { data: { amount: 10 } })).status()).toBe(200);
    expect((await request.post(`${API}/transactions/${t.transaction_id}/refund`, { data: { amount: 5 } })).status()).toBe(200);
    const p = await packed(request, t.transaction_id);
    expect(p.messages.map((m) => m.mti)).toEqual(['0100', '0110', '0220', '0230', '0200', '0210', '0200', '0210']);
    const c = p.messages[2];
    expect(layoutOf(c, 4).value_hex).toBe('000000005850');
    expect(layoutOf(c, 54).prefix_hex).toBe('0020');
    for (const m of p.messages) {
      const u = await (await unpackApi(request, { hex: m.header_hex + m.packed_hex, header: true })).json();
      expect(u.mti).toBe(m.mti);
    }
  });

  test('reversal and a host timeout: the 0400 and its 0410 are packed; a timeout has no 0110', async ({ request }) => {
    const t = await pay(request, {});
    expect((await request.post(`${API}/transactions/${t.transaction_id}/reversal`)).status()).toBe(200);
    expect((await packed(request, t.transaction_id)).messages.map((m) => m.mti)).toEqual(['0100', '0110', '0400', '0410']);
    const to = await pay(request, { fault: 'host_timeout' });
    expect((await packed(request, to.transaction_id)).messages.map((m) => m.mti)).toEqual(['0100', '0400', '0410']);
    const term = await pay(request, { fault: 'app_not_found' });
    expect((await packed(request, term.transaction_id)).messages).toEqual([]);
  });

  test('batch 0500/0510: secondary bitmap, DE97 C/D, round trip', async ({ request }) => {
    const m = merchant();
    await pay(request, { merchant_id: m, amount: 30 });
    const close = await request.post(`${API}/batches/close`, { data: { merchant_id: m } });
    expect(close.status()).toBe(201);
    const batch = await close.json();
    const res = await request.get(`${API}/batches/${batch.batch_id}/iso8583/packed`);
    expect(res.status()).toBe(200);
    const p = await res.json();
    expect(p.messages.map((x) => [x.mti, x.currency])).toEqual([['0500', 'USD'], ['0510', 'USD']]);
    const req0500 = p.messages[0];
    expect(req0500.packed_hex.slice(4, 36)).toBe(batch.reconciliation[0].request.bitmap + batch.reconciliation[0].request.secondary_bitmap);
    expect(layoutOf(req0500, 97).value_hex).toBe('43' + '0000000000003000'); // "C" + 30.00
    const u = await (await unpackApi(request, { hex: req0500.packed_hex, header: false })).json();
    expect(u.secondary_bitmap).toBe('0050050080000000');
    expect(u.fields).toEqual(storedValues(batch.reconciliation[0].request));
  });

  test('no full PAN in any packed message, for any card', async ({ request }) => {
    for (const card of FULL_PANS) {
      const t = await pay(request, { card_number: card, entry_mode: 'chip' });
      const body = JSON.stringify(await packed(request, t.transaction_id));
      for (const pan of FULL_PANS) expect(body).not.toContain(pan);
    }
  });

  test('hex_message is unchanged by packing (still the ASCII-hex view)', async ({ request }) => {
    const t = await pay(request, {});
    const before = (await (await request.get(`${API}/transactions/${t.transaction_id}/iso8583`)).json()).iso8583.hex_message;
    await packed(request, t.transaction_id);
    const after = (await (await request.get(`${API}/transactions/${t.transaction_id}/iso8583`)).json()).iso8583.hex_message;
    expect(after).toBe(before);
    expect(before.startsWith('0100' + '7038000002C08200')).toBe(true);
    expect(before).toContain(Buffer.from('411111******1111').toString('hex').toUpperCase());
  });

  test('unpack tool: 400 with the offset for bad input; 404 for unknown transaction or batch', async ({ request }) => {
    const t = await pay(request, {});
    const m = (await packed(request, t.transaction_id)).messages[0];
    let res = await unpackApi(request, { hex: m.header_hex + m.packed_hex.slice(0, 40), header: true });
    expect(res.status()).toBe(400);
    expect(await res.json()).toMatchObject({ de: 'header', offset: 0 });
    res = await unpackApi(request, { hex: m.packed_hex.slice(0, 40), header: false });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toMatch(/truncated/);
    expect((await unpackApi(request, { hex: 'XYZ' })).status()).toBe(400);
    expect((await unpackApi(request, {})).status()).toBe(400);
    expect((await unpackApi(request, { hex: m.packed_hex, header: 'yes' })).status()).toBe(400);
    expect((await request.get(`${API}/transactions/no-such-id/iso8583/packed`)).status()).toBe(404);
    expect((await request.get(`${API}/batches/no-such-id/iso8583/packed`)).status()).toBe(404);
  });
});
