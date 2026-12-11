import { test, expect } from '@playwright/test';
import { TEST_EXP } from './support/cards.js';
import { retrievalRef } from '../backend/emv-iso8583.js';

// Split tender: one order (check) paid by several tenders, cards and/or cash.
// POST /orders -> OPEN; POST /orders/:id/tenders (card | cash) -> PARTIALLY_PAID -> PAID;
// POST /orders/:id/void reverses every approved card tender (0400) and returns cash -> VOIDED.
// Card tenders are ordinary transactions (same 0100/0110); a partial approval (prepaid, DE39 10)
// pays only the approved amount; a decline pays nothing.
const API = 'http://localhost:3001/api';
const CARDS = {
  VISA: '4111111111111111',
  MC: '5555555555554444',
  AMEX: '378282246310005',
  NSF: '4000000000000002',
  PREPAID: '4000000000000606'
};

async function openOrder(request, total = 100.0, extra = {}) {
  const res = await request.post(`${API}/orders`, { data: { total_amount: total, ...extra } });
  expect(res.status()).toBe(201);
  return res.json();
}

const tender = (request, orderId, data) => request.post(`${API}/orders/${orderId}/tenders`, { data });
const card = (number, amount, extra = {}) =>
  ({ tender_type: 'card', card_number: number, exp_date: TEST_EXP, cvv: '123', amount, ...extra });
const cash = (amount) => ({ tender_type: 'cash', amount });

async function tenderOk(request, orderId, data) {
  const res = await tender(request, orderId, data);
  expect(res.status()).toBe(201);
  return res.json();
}

const getOrder = async (request, id) => (await request.get(`${API}/orders/${id}`)).json();

test.describe('Split tender: orders', () => {
  test('a new order is OPEN with the full balance due', async ({ request }) => {
    const o = await openOrder(request, 100.0);
    expect(o.status).toBe('OPEN');
    expect(o.total_amount).toBe(100);
    expect(o.paid_amount).toBe(0);
    expect(o.balance_due).toBe(100);
    expect(o.currency).toBe('USD');
    expect(o.merchant_id).toBe('MERCHANT01');
    expect(o.tenders).toEqual([]);
  });

  test('order validation: total_amount and currency', async ({ request }) => {
    for (const total of [0, -5, 0.001, 'abc', undefined]) {
      const res = await request.post(`${API}/orders`, { data: { total_amount: total } });
      expect(res.status()).toBe(400);
      expect((await res.json()).error).toContain('Invalid total_amount');
    }
    const res = await request.post(`${API}/orders`, { data: { total_amount: 10, currency: 'XYZ' } });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toContain('Unsupported currency');
  });

  test('unknown order: GET, tender and void are 404', async ({ request }) => {
    const id = '00000000-0000-0000-0000-000000000000';
    expect((await request.get(`${API}/orders/${id}`)).status()).toBe(404);
    expect((await tender(request, id, cash(5))).status()).toBe(404);
    expect((await request.post(`${API}/orders/${id}/void`)).status()).toBe(404);
  });
});

test.describe('Split tender: paying', () => {
  test('two cards pay the order in full', async ({ request }) => {
    const o = await openOrder(request, 100.0);
    const t1 = await tenderOk(request, o.order_id, card(CARDS.VISA, 60.0));
    expect(t1.tender.status).toBe('APPROVED');
    expect(t1.tender.approved_amount).toBe(60);
    expect(t1.order.status).toBe('PARTIALLY_PAID');
    expect(t1.order.balance_due).toBe(40);
    expect(t1.transaction.status).toBe('APPROVED');
    expect(t1.transaction.iso8583.mti).toBe('0100');
    expect(t1.transaction.iso8583.fields['4'].value).toBe('000000006000');

    const t2 = await tenderOk(request, o.order_id, card(CARDS.MC, 40.0));
    expect(t2.order.status).toBe('PAID');
    expect(t2.order.paid_amount).toBe(100);
    expect(t2.order.balance_due).toBe(0);
    expect(t2.order.tenders.map((t) => t.seq)).toEqual([1, 2]);
    expect(t2.order.tenders[1].transaction_id).toBe(t2.transaction.transaction_id);
  });

  test('card + cash with change due', async ({ request }) => {
    const o = await openOrder(request, 50.0);
    await tenderOk(request, o.order_id, card(CARDS.AMEX, 35.0));
    const t = await tenderOk(request, o.order_id, cash(20.0));
    expect(t.tender.tender_type).toBe('cash');
    expect(t.tender.status).toBe('PAID');
    expect(t.tender.requested_amount).toBe(20);
    expect(t.tender.approved_amount).toBe(15);
    expect(t.tender.change_due).toBe(5);
    expect(t.tender.transaction_id).toBeUndefined();
    expect(t.transaction).toBeUndefined();
    expect(t.order.status).toBe('PAID');
    expect(t.order.change_due).toBe(5);
  });

  test('prepaid partial approval pays 25.00, a second card pays the rest', async ({ request }) => {
    const o = await openOrder(request, 100.0);
    const t1 = await tenderOk(request, o.order_id, card(CARDS.PREPAID, 100.0, { partial_auth: true }));
    expect(t1.tender.status).toBe('APPROVED');
    expect(t1.tender.response_code).toBe('10');
    expect(t1.tender.requested_amount).toBe(100);
    expect(t1.tender.approved_amount).toBe(25);
    expect(t1.transaction.iso8583_response.fields['4'].value).toBe('000000002500');
    expect(t1.order.balance_due).toBe(75);

    const t2 = await tenderOk(request, o.order_id, card(CARDS.VISA, 75.0));
    expect(t2.order.status).toBe('PAID');
  });

  test('a declined tender is recorded and pays nothing', async ({ request }) => {
    const o = await openOrder(request, 30.0);
    const t = await tenderOk(request, o.order_id, card(CARDS.NSF, 30.0));
    expect(t.tender.status).toBe('DECLINED');
    expect(t.tender.response_code).toBe('51');
    expect(t.tender.approved_amount).toBe(0);
    expect(t.order.status).toBe('OPEN');
    expect(t.order.balance_due).toBe(30);
  });

  test('a host timeout tender (reversed by the terminal) pays nothing', async ({ request }) => {
    const o = await openOrder(request, 30.0);
    const t = await tenderOk(request, o.order_id, card(CARDS.VISA, 30.0, { fault: 'host_timeout' }));
    expect(t.tender.status).toBe('TIMEOUT_REVERSED');
    expect(t.tender.approved_amount).toBe(0);
    expect(t.transaction.reversal.iso8583.mti).toBe('0400');
    expect(t.order.balance_due).toBe(30);
  });

  test('a card tender over the balance due is refused and nothing is sent', async ({ request }) => {
    const o = await openOrder(request, 50.0);
    await tenderOk(request, o.order_id, card(CARDS.VISA, 30.0));
    const before = (await (await request.get(`${API}/transactions/history`)).json()).transactions.length;
    const res = await tender(request, o.order_id, card(CARDS.MC, 20.01));
    expect(res.status()).toBe(422);
    const body = await res.json();
    expect(body.error).toBe('Tender exceeds balance due');
    expect(body.balance_due).toBe(20);
    const after = (await (await request.get(`${API}/transactions/history`)).json()).transactions.length;
    expect(after).toBe(before);
  });

  test('tender validation: type, amount, currency, capture_mode, card errors', async ({ request }) => {
    const o = await openOrder(request, 50.0);
    const cases = [
      [{ tender_type: 'check', amount: 5 }, 'Unsupported tender_type'],
      [{ amount: 5 }, 'Unsupported tender_type'],
      [cash(0), 'Invalid amount'],
      [cash(-1), 'Invalid amount'],
      [card(CARDS.VISA, 5, { currency: 'EUR' }), 'Tender currency must match the order (USD)'],
      [card(CARDS.VISA, 5, { capture_mode: 'preauth' }), 'capture_mode preauth is not supported'],
      [card('4111111111111112', 5), 'Luhn'],
      [card(CARDS.VISA, 5, { partial_auth: 'yes' }), 'partial_auth must be true or false']
    ];
    for (const [data, msg] of cases) {
      const res = await tender(request, o.order_id, data);
      expect(res.status(), JSON.stringify(data)).toBe(400);
      expect((await res.json()).error).toContain(msg);
    }
    expect((await getOrder(request, o.order_id)).tenders).toEqual([]);
  });

  test('tendering a PAID order is 409', async ({ request }) => {
    const o = await openOrder(request, 10.0);
    await tenderOk(request, o.order_id, cash(10.0));
    const res = await tender(request, o.order_id, cash(1.0));
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toBe('Order already paid');
  });

  test('concurrent card tenders never overpay the order', async ({ request }) => {
    const o = await openOrder(request, 50.0);
    const results = await Promise.all([1, 2, 3].map(() => tender(request, o.order_id, card(CARDS.VISA, 30.0))));
    const codes = results.map((r) => r.status()).sort();
    expect(codes).toEqual([201, 422, 422]);
    const order = await getOrder(request, o.order_id);
    expect(order.paid_amount).toBe(30);
    expect(order.balance_due).toBe(20);
  });

  test('card tenders appear in /history; cash does not', async ({ request }) => {
    const o = await openOrder(request, 40.0);
    const c = await tenderOk(request, o.order_id, card(CARDS.VISA, 25.0));
    await tenderOk(request, o.order_id, cash(15.0));
    const hist = (await (await request.get(`${API}/transactions/history`)).json()).transactions;
    const row = hist.find((t) => t.id === c.transaction.transaction_id);
    expect(row.status).toBe('APPROVED');
    expect(row.amount).toBe(25);
    expect(row.description).toBe(`Order ${o.order_id} tender 1`);
    expect(hist.some((t) => Number(t.amount) === 15 && t.description.startsWith(`Order ${o.order_id}`))).toBe(false);
  });
});

test.describe('Split tender: void and refunds', () => {
  test('void a partly paid order: one 0400 per approved card tender, cash returned', async ({ request }) => {
    const o = await openOrder(request, 120.0);
    const a = await tenderOk(request, o.order_id, card(CARDS.VISA, 40.0));
    await tenderOk(request, o.order_id, card(CARDS.NSF, 30.0));
    const b = await tenderOk(request, o.order_id, card(CARDS.PREPAID, 50.0, { partial_auth: true }));
    await tenderOk(request, o.order_id, cash(10.0));

    const res = await request.post(`${API}/orders/${o.order_id}/void`);
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.order.status).toBe('VOIDED');
    expect(body.order.paid_amount).toBe(0);
    expect(body.reversals).toHaveLength(2);
    const [r1, r2] = body.reversals;
    expect(r1.transaction_id).toBe(a.transaction.transaction_id);
    expect(r1.iso8583.mti).toBe('0400');
    expect(r1.iso8583.fields['4'].value).toBe('000000004000');
    expect(r1.iso8583.fields['37'].value).toBe(retrievalRef(a.transaction.transaction_id));
    expect(r2.transaction_id).toBe(b.transaction.transaction_id);
    expect(r2.iso8583.fields['4'].value).toBe('000000002500');
    expect(body.order.tenders.map((t) => t.status)).toEqual(['REVERSED', 'DECLINED', 'REVERSED', 'RETURNED']);

    const tx = await (await request.get(`${API}/transactions/${a.transaction.transaction_id}`)).json();
    expect(tx.status).toBe('REVERSED');
  });

  test('void twice is 409; tender on a voided order is 422', async ({ request }) => {
    const o = await openOrder(request, 20.0);
    await tenderOk(request, o.order_id, card(CARDS.VISA, 10.0));
    expect((await request.post(`${API}/orders/${o.order_id}/void`)).status()).toBe(200);
    const again = await request.post(`${API}/orders/${o.order_id}/void`);
    expect(again.status()).toBe(409);
    const t = await tender(request, o.order_id, cash(5.0));
    expect(t.status()).toBe(422);
    expect((await t.json()).error).toBe('Order is voided');
  });

  test('a PAID order cannot be voided: refund the tenders', async ({ request }) => {
    const o = await openOrder(request, 20.0);
    await tenderOk(request, o.order_id, card(CARDS.VISA, 20.0));
    const res = await request.post(`${API}/orders/${o.order_id}/void`);
    expect(res.status()).toBe(422);
    expect((await res.json()).error).toBe('Order is paid; refund the tenders instead');
  });

  test('a tender of an unpaid order cannot be reversed or refunded directly', async ({ request }) => {
    const o = await openOrder(request, 50.0);
    const t = await tenderOk(request, o.order_id, card(CARDS.VISA, 20.0));
    const id = t.transaction.transaction_id;
    const rev = await request.post(`${API}/transactions/${id}/reversal`);
    expect(rev.status()).toBe(422);
    expect((await rev.json()).error).toBe(`Tender belongs to order ${o.order_id}; void the order`);
    const ref = await request.post(`${API}/transactions/${id}/refund`, { data: {} });
    expect(ref.status()).toBe(422);
    expect((await ref.json()).error).toBe(`Tender belongs to order ${o.order_id}; void the order`);
    expect((await getOrder(request, o.order_id)).balance_due).toBe(30);
  });

  test('a tender of a PAID order is refunded per card, and the order shows it', async ({ request }) => {
    const o = await openOrder(request, 70.0);
    const a = await tenderOk(request, o.order_id, card(CARDS.VISA, 50.0));
    await tenderOk(request, o.order_id, card(CARDS.MC, 20.0));
    const id = a.transaction.transaction_id;

    const rev = await request.post(`${API}/transactions/${id}/reversal`);
    expect(rev.status()).toBe(422);
    expect((await rev.json()).error).toBe(`Tender belongs to paid order ${o.order_id}; refund it instead`);

    const over = await request.post(`${API}/transactions/${id}/refund`, { data: { amount: 50.01 } });
    expect(over.status()).toBe(409);
    const ref = await request.post(`${API}/transactions/${id}/refund`, { data: { amount: 12.5 } });
    expect(ref.status()).toBe(200);
    expect((await ref.json()).iso8583.mti).toBe('0200');

    const order = await getOrder(request, o.order_id);
    expect(order.status).toBe('PAID');
    expect(order.refunded_amount).toBe(12.5);
    expect(order.tenders[0].refunded_amount).toBe(12.5);
    expect(order.tenders[1].refunded_amount).toBe(0);
  });

  test('/admin/reset clears orders', async ({ request }) => {
    const o = await openOrder(request, 10.0);
    expect((await request.post(`${API}/admin/reset`)).status()).toBe(200);
    expect((await request.get(`${API}/orders/${o.order_id}`)).status()).toBe(404);
  });
});
