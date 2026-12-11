import { test, expect } from '@playwright/test';
import { TEST_EXP } from './support/cards.js';

// Partial approval (DE39 10). Prepaid test card 4000000000000606 has a fixed available balance of
// 25.00 (stateless). Over the balance it declines 51, unless the request opts in with
// partial_auth: true: then it is APPROVED for 25.00 with DE39 10. The 0100 keeps the requested
// amount; the 0110 DE4, the stored amount, refunds and reversals use the approved amount.
const API = 'http://localhost:3001/api';
const PREPAID = '4000000000000606';
const VISA = '4111111111111111';
const DEFAULT_KEYS = ['success', 'transaction_id', 'status', 'response_code', 'decline_reason', 'auth_code', 'amount',
  'currency', 'timestamp', 'card_masked', 'card_brand', 'emv', 'iso8583', 'iso8583_response'];

const pay = (request, data) =>
  request.post(`${API}/transactions/process`, { data: { card_number: PREPAID, exp_date: TEST_EXP, cvv: '123', amount: 40.0, ...data } });

async function payOk(request, data) {
  const res = await pay(request, data);
  expect(res.status()).toBe(200);
  return res.json();
}

test.describe('Partial approval (DE39 10)', () => {
  test('prepaid within its balance is a normal approval, default response keys', async ({ request }) => {
    const tx = await payOk(request, { amount: 25.0 });
    expect(tx.status).toBe('APPROVED');
    expect(tx.response_code).toBe('00');
    expect(Object.keys(tx).sort()).toEqual([...DEFAULT_KEYS].sort());
  });

  test('prepaid over its balance without partial_auth declines 51', async ({ request }) => {
    const tx = await payOk(request, {});
    expect(tx.status).toBe('DECLINED');
    expect(tx.response_code).toBe('51');
    expect(tx.decline_reason).toBe('Insufficient Funds');
    expect(tx.auth_code).toBeNull();
  });

  test('partial_auth false behaves like no flag, and adds the partial keys', async ({ request }) => {
    const tx = await payOk(request, { partial_auth: false });
    expect(tx.response_code).toBe('51');
    expect(tx.partial_auth).toBe(false);
    expect(tx.approved_amount).toBe(0);
    expect(tx.balance_remaining).toBe(40);
  });

  test('partial_auth true: APPROVED for 25.00 with DE39 10 and an auth code', async ({ request }) => {
    const tx = await payOk(request, { partial_auth: true });
    expect(tx.success).toBe(true);
    expect(tx.status).toBe('APPROVED');
    expect(tx.response_code).toBe('10');
    expect(tx.auth_code).toMatch(/^AUTH[0-9A-F]{6}$/);
    expect(tx.amount).toBe(25);
    expect(tx.requested_amount).toBe(40);
    expect(tx.approved_amount).toBe(25);
    expect(tx.balance_remaining).toBe(15);
  });

  test('0100 DE4 is the requested amount; 0110 DE4 the approved amount, DE38 and DE39 10', async ({ request }) => {
    const tx = await payOk(request, { partial_auth: true });
    expect(tx.iso8583.fields['4'].value).toBe('000000004000');
    const r = tx.iso8583_response.fields;
    expect(r['4'].value).toBe('000000002500');
    expect(r['39'].value).toBe('10');
    expect(r['38'].value).toBe(tx.auth_code.slice(-6));
    expect(tx.emv.tags['8A'].value).toBe('3130');
    expect(tx.emv.tags['9F02'].value).toBe('000000004000');
  });

  test('the card accepts the partial approval: TC at 2nd GENERATE AC', async ({ request }) => {
    const tx = await payOk(request, { partial_auth: true });
    const t = await (await request.get(`${API}/transactions/${tx.transaction_id}/apdu-trace`)).json();
    expect(t.outcome.status).toBe('APPROVED');
    expect(t.outcome.response_code).toBe('10');
    expect(t.summary.cid_final).toBe('40');
  });

  test('stored and listed at the approved amount', async ({ request }) => {
    const tx = await payOk(request, { partial_auth: true });
    const row = await (await request.get(`${API}/transactions/${tx.transaction_id}`)).json();
    expect(row.amount).toBe(25);
    const hist = await (await request.get(`${API}/transactions/history`)).json();
    const h = hist.transactions.find((x) => x.id === tx.transaction_id);
    expect(h.status).toBe('APPROVED');
    expect(h.response_code).toBe('10');
    expect(h.amount).toBe(25);
  });

  test('refund is capped at the approved amount', async ({ request }) => {
    const tx = await payOk(request, { partial_auth: true });
    const over = await request.post(`${API}/transactions/${tx.transaction_id}/refund`, { data: { amount: 25.01 } });
    expect(over.status()).toBe(409);
    expect((await over.json()).remaining_amount).toBe(25);
    const full = await request.post(`${API}/transactions/${tx.transaction_id}/refund`, { data: {} });
    expect(full.status()).toBe(200);
    const body = await full.json();
    expect(body.status).toBe('REFUNDED');
    expect(body.iso8583.fields['4'].value).toBe('000000002500');
  });

  test('reversal sends a 0400 for the approved amount', async ({ request }) => {
    const tx = await payOk(request, { partial_auth: true });
    const res = await request.post(`${API}/transactions/${tx.transaction_id}/reversal`);
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.amount).toBe(25);
    expect(body.iso8583.mti).toBe('0400');
    expect(body.iso8583.fields['4'].value).toBe('000000002500');
  });

  test('partial_auth on a full approval: approved_amount = requested, no DE39 10', async ({ request }) => {
    const tx = await payOk(request, { card_number: VISA, amount: 40.0, partial_auth: true });
    expect(tx.response_code).toBe('00');
    expect(tx.approved_amount).toBe(40);
    expect(tx.balance_remaining).toBe(0);
    expect(tx.iso8583_response.fields['4'].value).toBe('000000004000');
  });

  test('partial_auth must be a boolean', async ({ request }) => {
    for (const v of ['yes', 1, 'true']) {
      const res = await pay(request, { partial_auth: v });
      expect(res.status()).toBe(400);
      expect((await res.json()).error).toBe('partial_auth must be true or false');
    }
  });

  test('partial_auth with capture_mode preauth is refused', async ({ request }) => {
    const res = await pay(request, { partial_auth: true, capture_mode: 'preauth' });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toContain('not supported with capture_mode preauth');
  });

  test('the prepaid card is not published in /test-cards', async ({ request }) => {
    const body = await (await request.get(`${API}/test-cards`)).json();
    expect(body.cards).toHaveLength(6);
    expect(body.cards.map((c) => c.number)).not.toContain(PREPAID);
  });
});
