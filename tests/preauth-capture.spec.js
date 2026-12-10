import { test, expect } from '@playwright/test';
import { TEST_EXP } from './support/cards.js';
import { retrievalRef, additionalAmount } from '../backend/emv-iso8583.js';

// Restaurant pre-auth + tip adjust: capture_mode "preauth" on /process opens a tab (AUTHORIZED);
// POST /:id/capture completes it with a tip (0220/0230, DE4 = base + tip, DE54 = tip) -> CAPTURED.
// Refunds after capture are capped at the captured total; a reversal before capture voids the tab.
// Tip tolerance: TIP_TOLERANCE_PCT (default 20; these specs assume the default).
const API = 'http://localhost:3001/api';
const VISA = '4111111111111111';
const NSF = '4000000000000002';
const SALE_BITMAP = '7038000002C08200';

async function pay(request, overrides = {}) {
  const res = await request.post(`${API}/transactions/process`, {
    data: { card_number: VISA, exp_date: TEST_EXP, cvv: '123', amount: 50.0, ...overrides },
  });
  return res;
}

async function openTab(request, amount = 50.0, card = VISA) {
  const res = await pay(request, { amount, card_number: card, capture_mode: 'preauth' });
  expect(res.status()).toBe(200);
  return res.json();
}

const capture = (request, id, data) => request.post(`${API}/transactions/${id}/capture`, data ? { data } : {});
const refund = (request, id, amount) =>
  request.post(`${API}/transactions/${id}/refund`, amount === undefined ? {} : { data: { amount } });
const reversal = (request, id) => request.post(`${API}/transactions/${id}/reversal`);
const getTx = async (request, id) => (await request.get(`${API}/transactions/${id}`)).json();
const fields = (msg) => Object.fromEntries(Object.entries(msg.fields).map(([k, f]) => [k, f.value]));

test.describe('Pre-auth: opening a tab', () => {
  test('a default sale is unchanged: APPROVED, no capture keys', async ({ request }) => {
    const tx = await (await pay(request)).json();
    expect(tx.status).toBe('APPROVED');
    for (const k of ['capture_mode', 'tip_tolerance_percent', 'capture']) expect(tx).not.toHaveProperty(k);
  });

  test('capture_mode "sale" behaves like no capture_mode', async ({ request }) => {
    const tx = await (await pay(request, { capture_mode: 'sale' })).json();
    expect(tx.status).toBe('APPROVED');
    expect(tx).not.toHaveProperty('capture_mode');
  });

  test('preauth approval is AUTHORIZED with the same 0100/0110 as a sale', async ({ request }) => {
    const tab = await openTab(request);
    expect(tab).toMatchObject({
      success: true, status: 'AUTHORIZED', response_code: '00', capture_mode: 'preauth', tip_tolerance_percent: 20,
      capture: `/api/transactions/${tab.transaction_id}/capture`,
    });
    expect(tab.auth_code).toMatch(/^AUTH[0-9A-F]{6}$/);
    const iso = await (await request.get(`${API}/transactions/${tab.transaction_id}/iso8583`)).json();
    expect(iso.iso8583.mti).toBe('0100');
    expect(iso.iso8583.bitmap).toBe(SALE_BITMAP);
    expect(iso.iso8583.fields['3'].value).toBe('000000');
    expect(iso.response.mti).toBe('0110');
    expect(iso.response.fields['38'].value).toBe(tab.auth_code.slice(-6));
    expect((await getTx(request, tab.transaction_id)).status).toBe('AUTHORIZED');
  });

  test('preauth on a declining card is DECLINED, never AUTHORIZED, and has no capture link', async ({ request }) => {
    const tab = await openTab(request, 30, NSF);
    expect(tab).toMatchObject({ status: 'DECLINED', response_code: '51', success: false, capture_mode: 'preauth' });
    expect(tab).not.toHaveProperty('capture');
  });

  test('unknown capture_mode -> 400', async ({ request }) => {
    const res = await pay(request, { capture_mode: 'tab' });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe('Unsupported capture_mode (supported: sale, preauth)');
  });
});

test.describe('Capture with tip (0220/0230)', () => {
  test('tip capture builds a 0220: DE4 = base + tip, DE38/DE37 link to the auth, DE54 = tip', async ({ request }) => {
    const tab = await openTab(request, 50.0);
    const res = await capture(request, tab.transaction_id, { tip_amount: 8.5 });
    expect(res.status()).toBe(200);
    const c = await res.json();
    expect(c).toMatchObject({
      success: true, status: 'CAPTURED', authorized_amount: 50, base_amount: 50, tip_amount: 8.5, captured_amount: 58.5,
    });
    const f = fields(c.iso8583);
    expect(c.iso8583.mti).toBe('0220');
    expect(c.iso8583.bitmap).toBe('703800000EC08400');
    expect(f['2']).toBe('411111******1111');
    expect(f['3']).toBe('000000');
    expect(f['4']).toBe('000000005850');
    expect(f['37']).toBe(retrievalRef(tab.transaction_id));
    expect(f['38']).toBe(tab.auth_code.slice(-6));
    expect(f['39']).toBe('00');
    expect(f['54']).toBe(additionalAmount({ amountMinor: 850, currencyNumeric: '840' }));
    expect(f['54']).toMatch(/^00\d{2}840C000000000850$/);
    expect(f['11']).not.toBe(tab.iso8583.fields['11'].value);
    expect((await getTx(request, tab.transaction_id)).status).toBe('CAPTURED');
  });

  test('the 0230 echoes the 0220 and carries DE39 00', async ({ request }) => {
    const tab = await openTab(request, 20.0);
    const c = await (await capture(request, tab.transaction_id, { tip_amount: 3 })).json();
    const req = fields(c.iso8583);
    const rsp = fields(c.iso8583_response);
    expect(c.iso8583_response.mti).toBe('0230');
    expect(c.iso8583_response.bitmap).toBe('703800000E808000');
    for (const de of ['2', '3', '4', '11', '12', '13', '37', '38', '41', '49']) expect(rsp[de], `DE${de}`).toBe(req[de]);
    expect(rsp['39']).toBe('00');
    expect(rsp).not.toHaveProperty('54');
  });

  test('no tip: no DE54, DE4 = authorized amount', async ({ request }) => {
    const tab = await openTab(request, 25.0);
    const c = await (await capture(request, tab.transaction_id)).json();
    expect(c).toMatchObject({ tip_amount: 0, captured_amount: 25 });
    expect(c.iso8583.bitmap).toBe('703800000EC08000');
    expect(c.iso8583.fields).not.toHaveProperty('54');
    expect(c.iso8583.fields['4'].value).toBe('000000002500');
  });

  test('tip "0.00" is accepted as no tip', async ({ request }) => {
    const tab = await openTab(request, 25.0);
    const res = await capture(request, tab.transaction_id, { tip_amount: '0.00' });
    expect(res.status()).toBe(200);
    expect((await res.json()).iso8583.fields).not.toHaveProperty('54');
  });

  test('amount override (check changed) plus tip', async ({ request }) => {
    const tab = await openTab(request, 40.0);
    const c = await (await capture(request, tab.transaction_id, { amount: 36.0, tip_amount: 7.2 })).json();
    expect(c).toMatchObject({ authorized_amount: 40, base_amount: 36, tip_amount: 7.2, captured_amount: 43.2 });
    expect(c.iso8583.fields['4'].value).toBe('000000004320');
  });

  test('tolerance boundary: exactly +20% captures; one cent more is 422 and the tab stays open', async ({ request }) => {
    const over = await openTab(request, 50.0);
    const res = await capture(request, over.transaction_id, { tip_amount: 10.01 });
    expect(res.status()).toBe(422);
    expect(await res.json()).toMatchObject({
      error: 'Capture exceeds authorized amount plus 20% tolerance',
      authorized_amount: 50, max_capture_amount: 60, requested_amount: 60.01, status: 'AUTHORIZED',
    });
    expect((await getTx(request, over.transaction_id)).status).toBe('AUTHORIZED');

    const ok = await capture(request, over.transaction_id, { tip_amount: 10.0 });
    expect(ok.status()).toBe(200);
    expect((await ok.json()).captured_amount).toBe(60);
  });

  test('invalid amount or tip -> 400 and the tab stays open', async ({ request }) => {
    const tab = await openTab(request, 30.0);
    for (const data of [{ tip_amount: -1 }, { tip_amount: 1.234 }, { tip_amount: 'abc' }, { amount: 0 }, { amount: -5 }]) {
      expect((await capture(request, tab.transaction_id, data)).status(), JSON.stringify(data)).toBe(400);
    }
    expect((await getTx(request, tab.transaction_id)).status).toBe('AUTHORIZED');
  });

  test('capture twice -> 409', async ({ request }) => {
    const tab = await openTab(request, 30.0);
    expect((await capture(request, tab.transaction_id, { tip_amount: 2 })).status()).toBe(200);
    const again = await capture(request, tab.transaction_id, { tip_amount: 2 });
    expect(again.status()).toBe(409);
    expect((await again.json()).error).toBe('Transaction already captured');
  });

  test('only AUTHORIZED can be captured: sale, decline and voided tab -> 422; unknown id -> 404', async ({ request }) => {
    const sale = await (await pay(request)).json();
    const decline = await openTab(request, 30, NSF);
    const voided = await openTab(request, 30);
    expect((await reversal(request, voided.transaction_id)).status()).toBe(200);
    for (const id of [sale.transaction_id, decline.transaction_id, voided.transaction_id]) {
      const res = await capture(request, id, { tip_amount: 1 });
      expect(res.status()).toBe(422);
      expect((await res.json()).error).toBe('Only AUTHORIZED (pre-auth) transactions can be captured');
    }
    expect((await capture(request, '00000000-0000-0000-0000-000000000000')).status()).toBe(404);
  });

  test('concurrent captures: exactly one 200 and one 409', async ({ request }) => {
    const tab = await openTab(request, 30.0);
    const statuses = (await Promise.all([
      capture(request, tab.transaction_id, { tip_amount: 3 }),
      capture(request, tab.transaction_id, { tip_amount: 4 }),
    ])).map((r) => r.status()).sort();
    expect(statuses).toEqual([200, 409]);
  });

  test('GET capture returns the stored 0220/0230; 404 before capture', async ({ request }) => {
    const tab = await openTab(request, 30.0);
    const before = await request.get(`${API}/transactions/${tab.transaction_id}/capture`);
    expect(before.status()).toBe(404);
    expect((await before.json()).error).toBe('No capture for this transaction');
    const c = await (await capture(request, tab.transaction_id, { tip_amount: 4.5 })).json();
    const stored = await (await request.get(`${API}/transactions/${tab.transaction_id}/capture`)).json();
    expect(stored).toMatchObject({ capture_id: c.capture_id, base_amount: 30, tip_amount: 4.5, captured_amount: 34.5 });
    expect(stored.iso8583.hex_message).toBe(c.iso8583.hex_message);
    expect(stored.iso8583_response.mti).toBe('0230');
  });
});

test.describe('Refund and void around a tab', () => {
  test('refund before capture -> 422 with its own message', async ({ request }) => {
    const tab = await openTab(request, 30.0);
    const res = await refund(request, tab.transaction_id);
    expect(res.status()).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'Capture or void the authorization before refunding', status: 'AUTHORIZED' });
  });

  test('void before capture: 0400 at the authorized amount, REVERSED', async ({ request }) => {
    const tab = await openTab(request, 42.0);
    const res = await reversal(request, tab.transaction_id);
    expect(res.status()).toBe(200);
    const v = await res.json();
    expect(v.status).toBe('REVERSED');
    expect(v.iso8583.mti).toBe('0400');
    expect(v.iso8583.fields['4'].value).toBe('000000004200');
    expect(v.iso8583.fields['37'].value).toBe(retrievalRef(tab.transaction_id));
    expect((await getTx(request, tab.transaction_id)).status).toBe('REVERSED');
  });

  test('after capture: refunds are capped at the captured total (tip included)', async ({ request }) => {
    const tab = await openTab(request, 50.0);
    await capture(request, tab.transaction_id, { tip_amount: 10 });
    const part = await refund(request, tab.transaction_id, 55);
    expect(part.status()).toBe(200);
    const p = await part.json();
    expect(p).toMatchObject({ status: 'PARTIALLY_REFUNDED', remaining_amount: 5 });
    expect(p.iso8583.fields['4'].value).toBe('000000005500');
    const over = await refund(request, tab.transaction_id, 5.01);
    expect(over.status()).toBe(409);
    expect((await over.json()).remaining_amount).toBe(5);
    expect((await refund(request, tab.transaction_id)).status()).toBe(200);
    const list = await (await request.get(`${API}/transactions/${tab.transaction_id}/refunds`)).json();
    expect(list).toMatchObject({ total_refunded: 60, remaining_amount: 0 });
  });

  test('GET refunds before any refund shows the captured total as remaining', async ({ request }) => {
    const tab = await openTab(request, 20.0);
    await capture(request, tab.transaction_id, { tip_amount: 4 });
    const list = await (await request.get(`${API}/transactions/${tab.transaction_id}/refunds`)).json();
    expect(list).toMatchObject({ total_refunded: 0, remaining_amount: 24 });
  });

  test('reversal after capture -> 422 (refund instead)', async ({ request }) => {
    const tab = await openTab(request, 20.0);
    await capture(request, tab.transaction_id, { tip_amount: 2 });
    const res = await reversal(request, tab.transaction_id);
    expect(res.status()).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'Captured transactions must be refunded', status: 'CAPTURED' });
  });

  test('declined refund message is unchanged (pinned by refunds.spec and SimulatorApiTest)', async ({ request }) => {
    const tab = await openTab(request, 30, NSF);
    const res = await refund(request, tab.transaction_id);
    expect(res.status()).toBe(422);
    expect((await res.json()).error).toBe('Only APPROVED transactions can be refunded');
  });
});

test.describe('History and field dictionary', () => {
  test('history shows AUTHORIZED and CAPTURED tabs', async ({ request }) => {
    const open = await openTab(request, 11.0);
    const closed = await openTab(request, 12.0);
    await capture(request, closed.transaction_id, { tip_amount: 2 });
    const { transactions } = await (await request.get(`${API}/transactions/history`)).json();
    const byId = Object.fromEntries(transactions.map((t) => [t.id, t.status]));
    expect(byId[open.transaction_id]).toBe('AUTHORIZED');
    expect(byId[closed.transaction_id]).toBe('CAPTURED');
  });

  test('ISO 8583 field dictionary includes DE54 Additional Amounts', async ({ request }) => {
    const body = await (await request.get(`${API}/iso8583-fields`)).json();
    expect(body.fields['54'].name).toBe('Additional Amounts');
  });
});
