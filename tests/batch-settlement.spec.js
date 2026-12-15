import { test, expect } from '@playwright/test';
import { TEST_EXP } from './support/cards.js';
import { parseClearingFile, RECORD_LENGTH } from '../backend/clearing-file.js';

// Batch close + settlement. A close freezes what settles for ONE merchant: APPROVED sales (DE39 00
// or 10, at the approved amount), CAPTURED tabs (base + tip) and refunds (credits). Open tabs and
// tenders of unpaid orders are held back; declines, reversals and terminal-ended transactions never
// settle. Each test uses its own merchant id, so it never settles another suite's transactions
// (never close MERCHANT01 during a run: later reversals of those sales would get 422).
const API = 'http://localhost:3001/api';
const ORIGIN = 'http://localhost:3001'; // clearing_file.url is a path like the other links (/api/...)
const CARDS = {
  VISA: '4111111111111111', MC: '5555555555554444', AMEX: '378282246310005', DISC: '6011111111111117',
  NSF: '4000000000000002', PREPAID: '4000000000000606'
};
const FULL_PANS = Object.values(CARDS);

const merchant = () => `BATCH-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

async function pay(request, m, card, amount, extra = {}) {
  const res = await request.post(`${API}/transactions/process`, {
    data: { card_number: card, exp_date: TEST_EXP, cvv: '123', amount, merchant_id: m, ...extra }
  });
  expect(res.status()).toBe(200);
  return res.json();
}
const post = (request, path, data = {}) => request.post(`${API}${path}`, { data });
const close = (request, m) => post(request, '/batches/close', { merchant_id: m });
async function closeOk(request, m) {
  const res = await close(request, m);
  expect(res.status()).toBe(201);
  return res.json();
}
const preview = async (request, m) => (await request.get(`${API}/batches/open?merchant_id=${m}`)).json();
const usd = (b) => b.currency_totals.find((t) => t.currency === 'USD');

// A day's mix for merchant m: Visa 50 (refund 5), prepaid partial 25 of 40, tab 40 + tip 6,
// open tab (Amex 30), EUR MC 20, plus a decline, a reversal, a swipe (TERMINATED), a host timeout.
async function mixedDay(request, m) {
  const visa = await pay(request, m, CARDS.VISA, 50);
  await post(request, `/transactions/${visa.transaction_id}/refund`, { amount: 5 });
  const partial = await pay(request, m, CARDS.PREPAID, 40, { partial_auth: true });
  const tab = await pay(request, m, CARDS.VISA, 40, { capture_mode: 'preauth' });
  expect((await post(request, `/transactions/${tab.transaction_id}/capture`, { tip_amount: 6 })).status()).toBe(200);
  const openTab = await pay(request, m, CARDS.AMEX, 30, { capture_mode: 'preauth' });
  const eur = await pay(request, m, CARDS.MC, 20, { currency: 'EUR' });
  await pay(request, m, CARDS.NSF, 10);
  const rev = await pay(request, m, CARDS.DISC, 9);
  expect((await post(request, `/transactions/${rev.transaction_id}/reversal`)).status()).toBe(200);
  const swiped = await pay(request, m, CARDS.VISA, 11, { entry_mode: 'swipe' });
  expect(swiped.status).toBe('TERMINATED');
  const timedOut = await pay(request, m, CARDS.VISA, 12, { fault: 'host_timeout' });
  expect(timedOut.status).toBe('TIMEOUT_REVERSED');
  return { visa, partial, tab, openTab, eur, rev };
}

test.describe('Batch settlement', () => {
  test('a merchant with nothing to settle: empty preview, close 422', async ({ request }) => {
    const m = merchant();
    const p = await preview(request, m);
    expect(p).toMatchObject({ merchant_id: m, status: 'OPEN', item_count: 0, held: { open_tabs: 0, unpaid_order_tenders: 0 } });
    const res = await close(request, m);
    expect(res.status()).toBe(422);
    expect((await res.json()).error).toBe('Nothing to settle');
  });

  test('what settles: sales at approved / captured amounts and refunds; declines, reversals, TERMINATED, timeouts and open tabs do not', async ({ request }) => {
    const m = merchant();
    const day = await mixedDay(request, m);
    const p = await preview(request, m);
    expect(usd(p)).toEqual({ currency: 'USD', sale_count: 3, sale_amount: 121, refund_count: 1, refund_amount: 5, net_amount: 116 });
    expect(p.held).toEqual({ open_tabs: 1, unpaid_order_tenders: 0 });
    const ids = p.items.map((i) => i.transaction_id);
    expect(ids).not.toContain(day.rev.transaction_id);
    expect(ids).not.toContain(day.openTab.transaction_id);
    expect(p.items.find((i) => i.transaction_id === day.partial.transaction_id).amount).toBe(25);
    expect(p.items.find((i) => i.transaction_id === day.tab.transaction_id && i.item_type === 'sale').amount).toBe(46);
  });

  test('close: 201 CLOSED with batch 1, totals equal the preview, per currency and per brand', async ({ request }) => {
    const m = merchant();
    await mixedDay(request, m);
    const p = await preview(request, m);
    const b = await closeOk(request, m);
    expect(b).toMatchObject({ merchant_id: m, terminal_id: 'TERM0001', status: 'CLOSED', batch_no: 1, item_count: p.item_count });
    expect(b.currency_totals).toEqual(p.currency_totals);
    expect(b.totals).toEqual(p.totals);
    expect(b.currency_totals.find((t) => t.currency === 'EUR')).toMatchObject({ sale_count: 1, sale_amount: 20, net_amount: 20 });
    expect(b.totals.find((t) => t.currency === 'USD' && t.brand === 'VISA')).toMatchObject({ sale_count: 3, sale_amount: 121, refund_amount: 5 });
    expect((await preview(request, m)).item_count).toBe(0);
  });

  test('nothing settles twice: a second close is 422; new activity goes to batch 2', async ({ request }) => {
    const m = merchant();
    await pay(request, m, CARDS.VISA, 10);
    expect((await closeOk(request, m)).batch_no).toBe(1);
    expect((await close(request, m)).status()).toBe(422);
    await pay(request, m, CARDS.VISA, 7);
    const b2 = await closeOk(request, m);
    expect(b2.batch_no).toBe(2);
    expect(usd(b2)).toMatchObject({ sale_count: 1, sale_amount: 7 });
  });

  test('concurrent closes of one merchant: one 201, one 422', async ({ request }) => {
    const m = merchant();
    await pay(request, m, CARDS.VISA, 10);
    await pay(request, m, CARDS.MC, 20);
    const codes = (await Promise.all([close(request, m), close(request, m)])).map((r) => r.status()).sort();
    expect(codes).toEqual([201, 422]);
    const list = (await (await request.get(`${API}/batches?merchant_id=${m}`)).json()).batches;
    expect(list).toHaveLength(1);
    expect(list[0].item_count).toBe(2);
  });

  test('an open tab is held, then settles in the next batch at the captured total', async ({ request }) => {
    const m = merchant();
    const tab = await pay(request, m, CARDS.VISA, 40, { capture_mode: 'preauth' });
    await pay(request, m, CARDS.MC, 15);
    const b1 = await closeOk(request, m);
    expect(b1.held.open_tabs).toBe(1);
    expect(usd(b1).sale_amount).toBe(15);
    await post(request, `/transactions/${tab.transaction_id}/capture`, { tip_amount: 8 });
    const b2 = await closeOk(request, m);
    expect(b2.held.open_tabs).toBe(0);
    expect(usd(b2)).toMatchObject({ sale_count: 1, sale_amount: 48 });
  });

  test('card tenders of an unpaid order are held until the order is PAID; cash never settles', async ({ request }) => {
    const m = merchant();
    const o = await (await post(request, '/orders', { total_amount: 50, merchant_id: m })).json();
    const tender = (data) => post(request, `/orders/${o.order_id}/tenders`, data);
    await tender({ tender_type: 'card', card_number: CARDS.VISA, exp_date: TEST_EXP, cvv: '123', amount: 30 });
    let p = await preview(request, m);
    expect(p.item_count).toBe(0);
    expect(p.held.unpaid_order_tenders).toBe(1);
    expect((await close(request, m)).status()).toBe(422);
    await tender({ tender_type: 'cash', amount: 20 });
    p = await preview(request, m);
    expect(p.held.unpaid_order_tenders).toBe(0);
    expect(usd(p)).toMatchObject({ sale_count: 1, sale_amount: 30 });
  });

  test('a settled sale cannot be reversed (422, refund instead); an unsettled one still can', async ({ request }) => {
    const m = merchant();
    const settled = await pay(request, m, CARDS.VISA, 25);
    const b = await closeOk(request, m);
    const res = await post(request, `/transactions/${settled.transaction_id}/reversal`);
    expect(res.status()).toBe(422);
    expect(await res.json()).toMatchObject({ error: `Transaction is settled (batch ${b.batch_no}); refund it instead`, batch_id: b.batch_id });
    const fresh = await pay(request, m, CARDS.VISA, 25);
    expect((await post(request, `/transactions/${fresh.transaction_id}/reversal`)).status()).toBe(200);
  });

  test('a refund of a settled sale works and settles in the next batch as a credit (DE97 D)', async ({ request }) => {
    const m = merchant();
    const sale = await pay(request, m, CARDS.VISA, 30);
    await closeOk(request, m);
    expect((await post(request, `/transactions/${sale.transaction_id}/refund`, { amount: 12.5 })).status()).toBe(200);
    const b2 = await closeOk(request, m);
    expect(usd(b2)).toEqual({ currency: 'USD', sale_count: 0, sale_amount: 0, refund_count: 1, refund_amount: 12.5, net_amount: -12.5 });
    expect(b2.reconciliation[0].request.fields['97'].value).toBe('D0000000000001250');
  });

  test("closing one merchant leaves another merchant's transactions open", async ({ request }) => {
    const m1 = merchant();
    const m2 = merchant();
    await pay(request, m1, CARDS.VISA, 10);
    await pay(request, m2, CARDS.VISA, 20);
    await closeOk(request, m1);
    expect(usd(await preview(request, m2))).toMatchObject({ sale_count: 1, sale_amount: 20 });
  });

  test('0500 per currency: secondary bitmap, DE74/76/86/88/97; 0510 echoes it with DE39 00', async ({ request }) => {
    const m = merchant();
    await mixedDay(request, m);
    const b = await closeOk(request, m);
    expect(b.reconciliation.map((r) => r.currency)).toEqual(['EUR', 'USD']);
    const { request: req, response: resp } = b.reconciliation.find((r) => r.currency === 'USD');
    expect(req.mti).toBe('0500');
    expect(req.bitmap).toBe('803A000000C04000'); // bit 1 (secondary), 11 12 13 15 41 42 50
    expect(req.secondary_bitmap).toBe('0050050080000000'); // 74 76 86 88 97
    expect(req.fields['15'].value).toMatch(/^\d{4}$/);
    expect(req.fields['42'].value.trim()).toBe(m.slice(0, 15));
    expect(req.fields['50'].value).toBe('840');
    expect(req.fields['76'].value).toBe('0000000003');
    expect(req.fields['88'].value).toBe('0000000000012100');
    expect(req.fields['74'].value).toBe('0000000001');
    expect(req.fields['86'].value).toBe('0000000000000500');
    expect(req.fields['97'].value).toBe('C0000000000011600');
    expect(req.hex_message.startsWith('0500803A000000C040000050050080000000')).toBe(true);
    expect(resp.mti).toBe('0510');
    expect(resp.bitmap).toBe('803A000002C04000'); // adds DE39
    expect(resp.fields['39'].value).toBe('00');
    expect(resp.fields['97'].value).toBe(req.fields['97'].value);
  });

  test('clearing file: fixed width, header, one detail per item, trailers equal the totals, hash total', async ({ request }) => {
    const m = merchant();
    await mixedDay(request, m);
    const b = await closeOk(request, m);
    const res = await request.get(`${ORIGIN}${b.clearing_file.url}`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('text/plain');
    expect(res.headers()['content-disposition']).toContain(`${b.clearing_file.file_id}.txt`);
    const f = parseClearingFile(await res.text());
    expect(f.bad_lengths).toEqual([]);
    expect(RECORD_LENGTH).toBe(120);
    expect(f.header).toMatchObject({ format: 'POSSIM-CLR', version: '01', file_id: b.clearing_file.file_id, merchant_id: m.slice(0, 15), terminal_id: 'TERM0001', batch_no: 1 });
    expect(f.details).toHaveLength(b.item_count);
    expect(f.details.filter((d) => d.item_type === 'REFUND').every((d) => d.sign === 'C')).toBe(true);
    expect(f.details.filter((d) => d.item_type === 'SALE').every((d) => d.sign === 'D')).toBe(true);
    for (const t of b.currency_totals) {
      expect(f.trailers.find((x) => x.currency === t.currency)).toEqual({
        currency: t.currency, sale_count: t.sale_count, sale_minor: Math.round(t.sale_amount * 100),
        refund_count: t.refund_count, refund_minor: Math.round(t.refund_amount * 100), net_minor: Math.round(t.net_amount * 100)
      });
    }
    expect(f.file_trailer).toEqual({ record_count: f.record_count, detail_count: b.item_count, hash_total_minor: Math.round(b.clearing_file.hash_total * 100) });
    expect(f.details.reduce((s, d) => s + d.amount_minor, 0)).toBe(f.file_trailer.hash_total_minor);
  });

  test('clearing file and batch carry truncated PANs only (6/4), never a full PAN', async ({ request }) => {
    const m = merchant();
    await mixedDay(request, m);
    const b = await closeOk(request, m);
    const text = await (await request.get(`${ORIGIN}${b.clearing_file.url}`)).text();
    const detail = await (await request.get(`${API}/batches/${b.batch_id}`)).text();
    for (const pan of FULL_PANS) {
      expect(text).not.toContain(pan);
      expect(detail).not.toContain(pan);
    }
    for (const d of parseClearingFile(text).details) expect(d.pan).toMatch(/^\d{6}\*+\d{4}$/);
  });

  test('a detail record links to the sale: DE37 retrieval ref and the auth code', async ({ request }) => {
    const m = merchant();
    const sale = await pay(request, m, CARDS.MC, 33.33);
    const b = await closeOk(request, m);
    const d = parseClearingFile(await (await request.get(`${ORIGIN}${b.clearing_file.url}`)).text()).details[0];
    expect(d).toMatchObject({ item_type: 'SALE', transaction_id: sale.transaction_id, card_brand: 'MASTERCARD', currency: 'USD', amount_minor: 3333 });
    expect(d.rrn).toBe(sale.transaction_id.replace(/-/g, '').slice(0, 12).toUpperCase());
    expect(d.auth_code).toBe(sale.auth_code.slice(-6));
    expect(d.time).toMatch(/^\d{14}$/);
  });

  test('GET /batches/:id lists the items; list by merchant; unknown id 404', async ({ request }) => {
    const m = merchant();
    const sale = await pay(request, m, CARDS.VISA, 10);
    await post(request, `/transactions/${sale.transaction_id}/refund`, { amount: 4 });
    const b = await closeOk(request, m);
    const got = await (await request.get(`${API}/batches/${b.batch_id}`)).json();
    expect(got.items.map((i) => [i.item_type, i.transaction_id, i.amount]).sort()).toEqual([
      ['refund', sale.transaction_id, 4], ['sale', sale.transaction_id, 10]
    ]);
    const list = (await (await request.get(`${API}/batches?merchant_id=${m}`)).json()).batches;
    expect(list.map((x) => x.batch_id)).toEqual([b.batch_id]);
    expect((await request.get(`${API}/batches/no-such-batch`)).status()).toBe(404);
    expect((await request.get(`${API}/batches/no-such-batch/clearing-file`)).status()).toBe(404);
  });

  test('merchant_id validation: non-string or too long is 400', async ({ request }) => {
    expect((await post(request, '/batches/close', { merchant_id: 123 })).status()).toBe(400);
    expect((await post(request, '/batches/close', { merchant_id: 'X'.repeat(41) })).status()).toBe(400);
  });

  test('0100/0110/0200 bitmaps are unchanged with no secondary bitmap; the 0400 carries DE90', async ({ request }) => {
    const m = merchant();
    const sale = await pay(request, m, CARDS.VISA, 20);
    const iso = await (await request.get(`${API}/transactions/${sale.transaction_id}/iso8583`)).json();
    expect(iso.iso8583.bitmap).toBe('7038000002C08200');
    expect(iso.response.bitmap).toBe('7038000006C08200');
    expect(iso.iso8583).not.toHaveProperty('secondary_bitmap');
    expect(sale.iso8583.hex_message.startsWith('01007038000002C08200')).toBe(true);
    const refund = await (await post(request, `/transactions/${sale.transaction_id}/refund`, { amount: 1 })).json();
    expect(refund.iso8583.bitmap).toBe('7038000008C08000');
    expect(refund.iso8583).not.toHaveProperty('secondary_bitmap');
    const other = await pay(request, m, CARDS.VISA, 20);
    const rev = await (await post(request, `/transactions/${other.transaction_id}/reversal`)).json();
    // DE90 (original data elements) sets bit 1 and the secondary bitmap on every 0400
    expect(rev.iso8583.bitmap).toBe('F038000008C08000');
    expect(rev.iso8583.secondary_bitmap).toBe('0000004000000000');
  });

  test('the ISO 8583 dictionary includes the settlement fields', async ({ request }) => {
    const { fields } = await (await request.get(`${API}/iso8583-fields`)).json();
    for (const de of ['15', '50', '74', '76', '86', '88', '97']) expect(fields).toHaveProperty(de);
    expect(fields['97'].name).toBe('Amount, Net Settlement');
  });
});
