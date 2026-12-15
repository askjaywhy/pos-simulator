import { test, expect } from '@playwright/test';
import { TEST_EXP } from './support/cards.js';
import { retrievalRef } from '../backend/emv-iso8583.js';

// Incremental authorization on an open tab (AUTHORIZED pre-auth):
//   POST /api/transactions/:id/incremental { amount }  -> 0100 (DE4 = the increment, DE37 + DE38 of
//   the tab, no DE55 / DE22) + 0110. An approval raises the tab's authorized amount, so capture
//   tolerance and a void's 0400 use the new total. Issuer checks: card block -> 59, prepaid over
//   its 25.00 balance -> 51. A decline is recorded and changes nothing.
const API = 'http://localhost:3001/api';
const CARDS = { VISA: '4111111111111111', MC: '5555555555554444', PREPAID: '4000000000000606' };

const merchant = () => `INC-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const v = (m, de) => (m.fields[de] ? m.fields[de].value : undefined);

async function openTab(request, amount = 40, card = CARDS.VISA) {
  const res = await request.post(`${API}/transactions/process`, {
    data: { card_number: card, exp_date: TEST_EXP, cvv: '123', amount, capture_mode: 'preauth', merchant_id: merchant() },
  });
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body.status).toBe('AUTHORIZED');
  return body;
}
const increment = (request, id, amount) => request.post(`${API}/transactions/${id}/incremental`, { data: { amount } });
const ok = async (request, id, amount) => {
  const res = await increment(request, id, amount);
  expect(res.status()).toBe(200);
  return res.json();
};

test.describe('Incremental authorization: messages', () => {
  test('approval: 0100 carries the increment, the tab\'s DE37 and DE38, no DE55 or DE22', async ({ request }) => {
    const tab = await openTab(request, 40);
    const inc = await ok(request, tab.transaction_id, 8);
    expect(inc).toMatchObject({ success: true, seq: 1, increment_amount: 8, original_amount: 40, authorized_total: 48, status: 'AUTHORIZED', response_code: '00' });
    const q = inc.iso8583;
    expect(q.mti).toBe('0100');
    expect(q.bitmap).toBe('703800000CC08000');
    expect(v(q, '3')).toBe('000000');
    expect(v(q, '4')).toBe('000000000800');
    expect(v(q, '37')).toBe(retrievalRef(tab.transaction_id));
    expect(v(q, '38')).toBe(v(tab.iso8583_response, '38'));
    expect(v(q, '2')).toBe('411111******1111');
    for (const de of ['22', '39', '55']) expect(q.fields[de]).toBeUndefined();
    expect(v(q, '11')).not.toBe(v(tab.iso8583, '11'));
  });

  test('0110 echoes the request and carries a new 6-character DE38 and DE39 00', async ({ request }) => {
    const tab = await openTab(request, 40);
    const inc = await ok(request, tab.transaction_id, 5);
    const r = inc.iso8583_response;
    expect(r.mti).toBe('0110');
    expect(r.bitmap).toBe('703800000EC08000');
    for (const de of ['2', '3', '4', '11', '12', '13', '37', '41', '42', '49']) expect(v(r, de)).toBe(v(inc.iso8583, de));
    expect(v(r, '39')).toBe('00');
    expect(v(r, '38')).toMatch(/^[0-9A-Z]{6}$/);
    expect(v(r, '38')).not.toBe(v(tab.iso8583_response, '38'));
  });

  test('two increments add up; GET /incrementals lists them in order', async ({ request }) => {
    const tab = await openTab(request, 30);
    await ok(request, tab.transaction_id, 10);
    const second = await ok(request, tab.transaction_id, 2.5);
    expect(second).toMatchObject({ seq: 2, original_amount: 30, authorized_total: 42.5 });
    const list = await (await request.get(`${API}/transactions/${tab.transaction_id}/incrementals`)).json();
    expect(list).toMatchObject({ transaction_id: tab.transaction_id, original_amount: 30, authorized_total: 42.5 });
    expect(list.incrementals.map((i) => [i.seq, i.increment_amount, i.approved])).toEqual([[1, 10, true], [2, 2.5, true]]);
    const tx = await (await request.get(`${API}/transactions/${tab.transaction_id}`)).json();
    expect(Number(tx.amount)).toBe(42.5);
  });

  test('the packed view lists each incremental 0100/0110 after the 0110 and before the 0220', async ({ request }) => {
    const tab = await openTab(request, 40);
    await ok(request, tab.transaction_id, 8);
    await request.post(`${API}/transactions/${tab.transaction_id}/capture`, { data: { tip_amount: 4 } });
    const p = await (await request.get(`${API}/transactions/${tab.transaction_id}/iso8583/packed`)).json();
    expect(p.messages.map((m) => m.role)).toEqual(['authorization request', 'authorization response',
      'incremental request', 'incremental response', 'completion (capture)', 'completion response']);
    expect(p.messages.map((m) => m.mti)).toEqual(['0100', '0110', '0100', '0110', '0220', '0230']);
  });
});

test.describe('Incremental authorization: effect on the tab', () => {
  test('capture tolerance uses the new total: 57.60 refused at 40, accepted after +8', async ({ request }) => {
    const tab = await openTab(request, 40);
    const before = await request.post(`${API}/transactions/${tab.transaction_id}/capture`, { data: { amount: 48, tip_amount: 9.6 } });
    expect(before.status()).toBe(422);
    expect((await before.json()).max_capture_amount).toBe(48);
    await ok(request, tab.transaction_id, 8);
    const after = await request.post(`${API}/transactions/${tab.transaction_id}/capture`, { data: { amount: 48, tip_amount: 9.6 } });
    expect(after.status()).toBe(200);
    expect(await after.json()).toMatchObject({ status: 'CAPTURED', authorized_amount: 48, captured_amount: 57.6 });
  });

  test('voiding an incremented tab: one 0400 for the total, DE90 points at the original 0100', async ({ request }) => {
    const tab = await openTab(request, 40);
    await ok(request, tab.transaction_id, 15);
    const rev = await (await request.post(`${API}/transactions/${tab.transaction_id}/reversal`)).json();
    expect(rev).toMatchObject({ status: 'REVERSED', amount: 55 });
    expect(v(rev.iso8583, '4')).toBe('000000005500');
    expect(v(rev.iso8583, '90').slice(0, 10)).toBe('0100' + v(tab.iso8583, '11'));
    expect(rev.iso8583_response.mti).toBe('0410');
  });

  test('a tab without increments is unchanged (capture authorized_amount = the original)', async ({ request }) => {
    const tab = await openTab(request, 50);
    const c = await (await request.post(`${API}/transactions/${tab.transaction_id}/capture`, { data: { tip_amount: 8.5 } })).json();
    expect(c).toMatchObject({ authorized_amount: 50, captured_amount: 58.5 });
    const list = await (await request.get(`${API}/transactions/${tab.transaction_id}/incrementals`)).json();
    expect(list).toMatchObject({ original_amount: 50, authorized_total: 50, incrementals: [] });
  });
});

test.describe('Incremental authorization: issuer declines', () => {
  test('prepaid over its 25.00 balance declines 51; the total is unchanged and the decline is recorded', async ({ request }) => {
    const tab = await openTab(request, 20, CARDS.PREPAID);
    const inc = await ok(request, tab.transaction_id, 10);
    expect(inc).toMatchObject({ success: false, response_code: '51', authorized_total: 20, decline_reason: 'Insufficient Funds' });
    expect(inc.iso8583_response.bitmap).toBe('703800000AC08000');
    expect(inc.iso8583_response.fields['38']).toBeUndefined();
    expect(v(inc.iso8583_response, '39')).toBe('51');
    const within = await ok(request, tab.transaction_id, 5);
    expect(within).toMatchObject({ success: true, seq: 2, authorized_total: 25 });
    const list = await (await request.get(`${API}/transactions/${tab.transaction_id}/incrementals`)).json();
    expect(list.incrementals.map((i) => i.response_code)).toEqual(['51', '00']);
    expect(list).toMatchObject({ original_amount: 20, authorized_total: 25 });
  });

  test('a card blocked after the tab opened: the incremental declines 59', async ({ request }) => {
    const tab = await openTab(request, 40, CARDS.MC);
    const b = await request.post(`${API}/cards/blocks`, { data: { transaction_id: tab.transaction_id, reason: 'incremental test' } });
    expect(b.status()).toBe(201);
    const blockId = (await b.json()).block_id;
    try {
      const inc = await ok(request, tab.transaction_id, 10);
      expect(inc).toMatchObject({ success: false, response_code: '59', authorized_total: 40, decline_reason: 'Card blocked (suspected fraud)' });
    } finally {
      await request.post(`${API}/cards/blocks/${blockId}/release`, { data: { released_by: 'incremental-auth.spec' } });
    }
    const after = await ok(request, tab.transaction_id, 10);
    expect(after).toMatchObject({ success: true, authorized_total: 50 });
  });
});

test.describe('Incremental authorization: rejected requests', () => {
  test('only an AUTHORIZED tab: a sale, a captured tab and a voided tab are 422', async ({ request }) => {
    const sale = await (await request.post(`${API}/transactions/process`, {
      data: { card_number: CARDS.VISA, exp_date: TEST_EXP, cvv: '123', amount: 20 } })).json();
    const captured = await openTab(request, 20);
    await request.post(`${API}/transactions/${captured.transaction_id}/capture`, { data: {} });
    const voided = await openTab(request, 20);
    await request.post(`${API}/transactions/${voided.transaction_id}/reversal`);
    for (const [id, status] of [[sale.transaction_id, 'APPROVED'], [captured.transaction_id, 'CAPTURED'], [voided.transaction_id, 'REVERSED']]) {
      const res = await increment(request, id, 5);
      expect(res.status()).toBe(422);
      expect(await res.json()).toMatchObject({ error: 'Only an open tab (AUTHORIZED) can be incremented', status });
    }
  });

  test('invalid amounts are 400 and send nothing; unknown id is 404', async ({ request }) => {
    const tab = await openTab(request, 40);
    for (const amount of [0, -5, 1.234, 'ten', null, 10000000000]) {
      expect((await increment(request, tab.transaction_id, amount)).status()).toBe(400);
    }
    const list = await (await request.get(`${API}/transactions/${tab.transaction_id}/incrementals`)).json();
    expect(list.incrementals).toEqual([]);
    expect((await increment(request, 'does-not-exist', 5)).status()).toBe(404);
    expect((await request.get(`${API}/transactions/does-not-exist/incrementals`)).status()).toBe(404);
  });

  test('no full PAN anywhere in an incremental response', async ({ request }) => {
    const tab = await openTab(request, 40);
    const res = await increment(request, tab.transaction_id, 3);
    expect(await res.text()).not.toContain(CARDS.VISA);
    const list = await request.get(`${API}/transactions/${tab.transaction_id}/incrementals`);
    expect(await list.text()).not.toContain(CARDS.VISA);
  });
});
