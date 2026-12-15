import { test, expect } from '@playwright/test';
import { TEST_EXP } from './support/cards.js';
import { pack, unpack } from '../backend/iso8583-pack.js';

// DE90 Original Data Elements (n42) on every 0400, and the host responses 0410 (to a 0400) and
// 0210 (to a 0200 refund). DE90 = original MTI n4 + original STAN n6 + original date/time n10
// + acquiring institution n11 + forwarding institution n11. Simulator convention: the 0100 has no
// DE7 / DE32 / DE33, so the date/time is DE13 + DE12 (MMDDhhmmss) and both institution IDs are zeros.
const API = 'http://localhost:3001/api';
const CARDS = { VISA: '4111111111111111', MC: '5555555555554444' };
const ZEROS11 = '0'.repeat(11);

const merchant = () => `DE90-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

async function pay(request, extra = {}) {
  const res = await request.post(`${API}/transactions/process`, {
    data: { card_number: CARDS.VISA, exp_date: TEST_EXP, cvv: '123', amount: 22.0, merchant_id: merchant(), ...extra },
  });
  expect(res.status()).toBe(200);
  return res.json();
}
const v = (m, de) => (m.fields[de] ? m.fields[de].value : undefined);
const expectedDe90 = (orig) => '0100' + v(orig, '11') + v(orig, '13') + v(orig, '12') + ZEROS11 + ZEROS11;
const original0100 = async (request, id) => (await (await request.get(`${API}/transactions/${id}/iso8583`)).json()).iso8583;

test.describe('DE90 on the 0400', () => {
  test('a reversal carries DE90 built from the original 0100, field by field', async ({ request }) => {
    const sale = await pay(request);
    const orig = await original0100(request, sale.transaction_id);
    const rev = await (await request.post(`${API}/transactions/${sale.transaction_id}/reversal`)).json();
    const de90 = v(rev.iso8583, '90');
    expect(de90).toHaveLength(42);
    expect(de90.slice(0, 4)).toBe('0100');
    expect(de90.slice(4, 10)).toBe(v(orig, '11'));
    expect(de90.slice(10, 14)).toBe(v(orig, '13'));
    expect(de90.slice(14, 20)).toBe(v(orig, '12'));
    expect(de90.slice(20)).toBe(ZEROS11 + ZEROS11);
    // the reversal's own STAN is new; DE90 points back at the original's
    expect(v(rev.iso8583, '11')).not.toBe(v(orig, '11'));
  });

  test('bit 90 sets bit 1 and the secondary bitmap', async ({ request }) => {
    const sale = await pay(request);
    const rev = await (await request.post(`${API}/transactions/${sale.transaction_id}/reversal`)).json();
    expect(rev.iso8583.bitmap).toBe('F038000008C08000');
    expect(rev.iso8583.secondary_bitmap).toBe('0000004000000000');
  });

  test('voiding an open tab (AUTHORIZED) sends a 0400 with DE90', async ({ request }) => {
    const tab = await pay(request, { capture_mode: 'preauth', amount: 40 });
    const orig = await original0100(request, tab.transaction_id);
    const rev = await (await request.post(`${API}/transactions/${tab.transaction_id}/reversal`)).json();
    expect(v(rev.iso8583, '90')).toBe(expectedDe90(orig));
    expect(rev.iso8583_response.mti).toBe('0410');
  });

  test('a host timeout: the terminal-initiated 0400 carries DE90 and gets a 0410', async ({ request }) => {
    const t = await pay(request, { fault: 'host_timeout' });
    expect(t.reversal).toBeDefined();
    expect(v(t.reversal.iso8583, '90')).toBe(expectedDe90(t.iso8583));
    expect(t.reversal.iso8583_response.mti).toBe('0410');
    expect(v(t.reversal.iso8583_response, '90')).toBe(v(t.reversal.iso8583, '90'));
  });

  test('an order void: each card tender\'s 0400 carries its own original\'s DE90, with a 0410', async ({ request }) => {
    const o = await (await request.post(`${API}/orders`, { data: { total_amount: 60 } })).json();
    const tender = async (number, amount) => (await (await request.post(`${API}/orders/${o.order_id}/tenders`, {
      data: { tender_type: 'card', card_number: number, exp_date: TEST_EXP, cvv: '123', amount },
    })).json()).transaction.transaction_id;
    const a = await tender(CARDS.VISA, 20);
    const b = await tender(CARDS.MC, 15);
    const body = await (await request.post(`${API}/orders/${o.order_id}/void`)).json();
    expect(body.reversals).toHaveLength(2);
    for (const [r, id] of [[body.reversals[0], a], [body.reversals[1], b]]) {
      expect(v(r.iso8583, '90')).toBe(expectedDe90(await original0100(request, id)));
      expect(r.iso8583_response.mti).toBe('0410');
    }
    expect(v(body.reversals[0].iso8583, '90')).not.toBe(v(body.reversals[1].iso8583, '90'));
  });

  test('the 0200 refund carries no DE90 and no secondary bitmap', async ({ request }) => {
    const sale = await pay(request);
    const refund = await (await request.post(`${API}/transactions/${sale.transaction_id}/refund`, { data: { amount: 2 } })).json();
    expect(refund.iso8583.fields['90']).toBeUndefined();
    expect(refund.iso8583.bitmap).toBe('7038000008C08000');
    expect(refund.iso8583).not.toHaveProperty('secondary_bitmap');
  });
});

test.describe('0410 and 0210 host responses', () => {
  test('0410 echoes DE2 3 4 11 12 13 37 41 49 90 from the 0400 and carries DE39 00', async ({ request }) => {
    const sale = await pay(request);
    const rev = await (await request.post(`${API}/transactions/${sale.transaction_id}/reversal`)).json();
    const req = rev.iso8583;
    const rsp = rev.iso8583_response;
    expect(rsp.mti).toBe('0410');
    for (const de of ['2', '3', '4', '11', '12', '13', '37', '41', '49', '90']) expect(v(rsp, de)).toBe(v(req, de));
    expect(v(rsp, '39')).toBe('00');
    expect(v(rsp, '2')).toBe('411111******1111');
    expect(rsp.fields['42']).toBeUndefined();
  });

  test('0210 echoes DE2 3 4 11 12 13 37 41 49 from the 0200, with a 6-char DE38 and DE39 00', async ({ request }) => {
    const sale = await pay(request);
    const refund = await (await request.post(`${API}/transactions/${sale.transaction_id}/refund`, { data: { amount: 5.5 } })).json();
    const req = refund.iso8583;
    const rsp = refund.iso8583_response;
    expect(rsp.mti).toBe('0210');
    for (const de of ['2', '3', '4', '11', '12', '13', '37', '41', '49']) expect(v(rsp, de)).toBe(v(req, de));
    expect(v(rsp, '4')).toBe('000000000550');
    expect(v(rsp, '38')).toMatch(/^[0-9A-Z]{6}$/);
    expect(v(rsp, '39')).toBe('00');
    expect(rsp.fields['90']).toBeUndefined();
  });

  test('each refund gets its own 0210, and GET /refunds returns them', async ({ request }) => {
    const sale = await pay(request);
    const r1 = await (await request.post(`${API}/transactions/${sale.transaction_id}/refund`, { data: { amount: 1 } })).json();
    const r2 = await (await request.post(`${API}/transactions/${sale.transaction_id}/refund`, { data: { amount: 2 } })).json();
    expect(v(r1.iso8583_response, '38')).not.toBe(v(r2.iso8583_response, '38'));
    const list = await (await request.get(`${API}/transactions/${sale.transaction_id}/refunds`)).json();
    expect(list.refunds.map((r) => r.iso8583_response.mti)).toEqual(['0210', '0210']);
    expect(list.refunds.map((r) => v(r.iso8583_response, '4'))).toEqual(['000000000100', '000000000200']);
  });

  test('the packed view lists each response straight after its request', async ({ request }) => {
    const sale = await pay(request);
    await request.post(`${API}/transactions/${sale.transaction_id}/refund`, { data: { amount: 3 } });
    const p = await (await request.get(`${API}/transactions/${sale.transaction_id}/iso8583/packed`)).json();
    expect(p.messages.map((m) => m.role)).toEqual(['authorization request', 'authorization response', 'refund', 'refund response']);
    const other = await pay(request);
    await request.post(`${API}/transactions/${other.transaction_id}/reversal`);
    const q = await (await request.get(`${API}/transactions/${other.transaction_id}/iso8583/packed`)).json();
    expect(q.messages.map((m) => m.role)).toEqual(['authorization request', 'authorization response', 'reversal', 'reversal response']);
  });
});

test.describe('DE90 in the dictionary and the packer', () => {
  test('DE90 packs as 21 BCD bytes after the secondary bitmap and round-trips', () => {
    const de90 = '0100' + '000123' + '1214142233' + ZEROS11 + ZEROS11;
    const p = pack({ mti: '0400', fields: { 3: '000000', 4: '000000002200', 11: '000124', 90: de90 } });
    expect(p.packed_hex.slice(4, 20)).toBe('B020000000000000'); // 80 bit 1 | 20 DE3 | 10 DE4 ; 20 DE11
    expect(p.packed_hex.slice(20, 36)).toBe('0000004000000000');
    const l = p.layout.find((x) => x.de === 90);
    expect(l.bytes).toBe(21);
    expect(l.value_hex).toBe(de90);
    expect(unpack(p.hex, { header: true }).fields['90']).toBe(de90);
  });

  test('the ISO 8583 dictionary lists DE90 Original Data Elements, n42', async ({ request }) => {
    const { fields } = await (await request.get(`${API}/iso8583-fields`)).json();
    expect(fields['90']).toMatchObject({ name: 'Original Data Elements', type: 'numeric', length: 42 });
  });
});
