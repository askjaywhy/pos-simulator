import { test, expect } from '@playwright/test';
import { TEST_EXP } from './support/cards.js';

// C1: the authorization host honors card blocks (issuer-side card status).
// POST /cards/blocks {transaction_id | card_number, reason} -> the next 0100 on that card is
// DECLINED 59 "Card blocked (suspected fraud)". The simulator recognises the card by a PAN token
// (HMAC of the PAN); responses carry the masked card only. An exact-PAN decline rule still wins.
// Uses card 4242424242424242, which no other spec uses, and releases every active block after
// each test, so a failure here can't leave a block that breaks other suites.
const API = 'http://localhost:3001/api';
const CARD = '4242424242424242';
const OTHER = '4111111111111111';
const DEFAULT_KEYS = ['success', 'transaction_id', 'status', 'response_code', 'decline_reason', 'auth_code', 'amount',
  'currency', 'timestamp', 'card_masked', 'card_brand', 'emv', 'iso8583', 'iso8583_response'];

async function pay(request, number = CARD, extra = {}) {
  const res = await request.post(`${API}/transactions/process`, {
    data: { card_number: number, exp_date: TEST_EXP, cvv: '123', amount: 18.25, ...extra }
  });
  expect(res.status()).toBe(200);
  return res.json();
}

const block = (request, data) => request.post(`${API}/cards/blocks`, { data: { reason: 'Playwright C1', ...data } });

async function blockOk(request, data) {
  const res = await block(request, data);
  expect(res.status()).toBe(201);
  return res.json();
}

const release = (request, id, data = {}) => request.post(`${API}/cards/blocks/${id}/release`, { data });

test.afterEach(async ({ request }) => {
  const { blocks } = await (await request.get(`${API}/cards/blocks?active=true`)).json();
  for (const b of blocks) await release(request, b.block_id, { released_by: 'playwright-cleanup' });
});

test.describe('C1: card blocks at the authorization host', () => {
  test('block by card_number: 201 with the masked card only', async ({ request }) => {
    const b = await blockOk(request, { card_number: CARD, source: 'playwright' });
    expect(b).toMatchObject({ card_masked: '•••• 4242', card_brand: 'VISA', reason: 'Playwright C1', source: 'playwright', active: true });
    expect(b.block_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(b)).not.toContain(CARD);
    expect(b).not.toHaveProperty('token');
  });

  test('a blocked card declines 59 with no auth code, default response keys', async ({ request }) => {
    expect((await pay(request)).response_code).toBe('00');
    await blockOk(request, { card_number: CARD });
    const tx = await pay(request);
    expect(tx).toMatchObject({ success: false, status: 'DECLINED', response_code: '59', decline_reason: 'Card blocked (suspected fraud)', auth_code: null });
    expect(Object.keys(tx).sort()).toEqual([...DEFAULT_KEYS].sort());
  });

  test('0110 carries DE39 59 and no DE38; tag 8A is "59"', async ({ request }) => {
    await blockOk(request, { card_number: CARD });
    const tx = await pay(request);
    expect(tx.iso8583_response.fields['39'].value).toBe('59');
    expect(tx.iso8583_response.fields['38']).toBeUndefined();
    expect(tx.emv.tags['8A'].value).toBe('3539');
  });

  test('the card answers the decline with an AAC at 2nd GENERATE AC', async ({ request }) => {
    await blockOk(request, { card_number: CARD });
    const tx = await pay(request);
    const t = await (await request.get(`${API}/transactions/${tx.transaction_id}/apdu-trace`)).json();
    expect(t.outcome).toMatchObject({ status: 'DECLINED', response_code: '59' });
    const genAc2 = t.steps.find((s) => s.name === '2nd Generate AC');
    expect(genAc2.c_apdu.slice(0, 14)).toBe('80AE00001F3539'); // AAC requested, 8A = "59"
    expect(t.summary.cid_final).toBe('00');
  });

  test('block by transaction_id (how the risk service blocks a masked card)', async ({ request }) => {
    const first = await pay(request);
    const b = await blockOk(request, { transaction_id: first.transaction_id, source: 'risk:analyst' });
    expect(b.card_masked).toBe(first.card_masked);
    expect((await pay(request)).response_code).toBe('59');
  });

  test('other cards are unaffected by a block', async ({ request }) => {
    await blockOk(request, { card_number: CARD });
    const tx = await pay(request, OTHER);
    expect(tx).toMatchObject({ status: 'APPROVED', response_code: '00' });
  });

  test('release: the card approves again; the block shows released', async ({ request }) => {
    const b = await blockOk(request, { card_number: CARD });
    const res = await release(request, b.block_id, { released_by: 'analyst-1' });
    expect(res.status()).toBe(200);
    expect(await res.json()).toMatchObject({ block_id: b.block_id, active: false, released_by: 'analyst-1' });
    expect((await pay(request)).response_code).toBe('00');
    const { blocks } = await (await request.get(`${API}/cards/blocks?active=false`)).json();
    expect(blocks.some((x) => x.block_id === b.block_id)).toBe(true);
  });

  test('a second active block on the same card is 409; releasing twice is 409', async ({ request }) => {
    const b = await blockOk(request, { card_number: CARD });
    const dup = await block(request, { card_number: CARD });
    expect(dup.status()).toBe(409);
    expect((await dup.json()).block_id).toBe(b.block_id);
    expect((await release(request, b.block_id)).status()).toBe(200);
    expect((await release(request, b.block_id)).status()).toBe(409);
  });

  test('validation: 400 for missing reason, both/neither keys, bad PAN; 404 unknown ids', async ({ request }) => {
    expect((await request.post(`${API}/cards/blocks`, { data: { card_number: CARD } })).status()).toBe(400);
    expect((await block(request, {})).status()).toBe(400);
    expect((await block(request, { card_number: CARD, transaction_id: 'x' })).status()).toBe(400);
    expect((await block(request, { card_number: '4242424242424241' })).status()).toBe(400);
    expect((await block(request, { transaction_id: '00000000-0000-0000-0000-000000000000' })).status()).toBe(404);
    expect((await release(request, 'no-such-block')).status()).toBe(404);
    expect((await request.get(`${API}/cards/blocks?active=maybe`)).status()).toBe(400);
  });

  test('GET /cards/blocks lists masked cards only, never a PAN or token', async ({ request }) => {
    await blockOk(request, { card_number: CARD });
    const res = await request.get(`${API}/cards/blocks?active=true`);
    expect(res.status()).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(CARD);
    expect(text).not.toContain('token');
    expect(JSON.parse(text).blocks.map((b) => b.card_masked)).toContain('•••• 4242');
  });

  test('an exact-PAN decline rule still wins over a block', async ({ request }) => {
    await blockOk(request, { card_number: '4000000000000002' });
    expect((await pay(request, '4000000000000002')).response_code).toBe('51');
  });

  test('a block wins over an expired card (59, not 54)', async ({ request }) => {
    await blockOk(request, { card_number: CARD });
    expect((await pay(request, CARD, { exp_date: '01/20' })).response_code).toBe('59');
  });

  test('a split-tender card tender on a blocked card declines 59 and pays nothing', async ({ request }) => {
    await blockOk(request, { card_number: CARD });
    const o = await (await request.post(`${API}/orders`, { data: { total_amount: 30.0 } })).json();
    const res = await request.post(`${API}/orders/${o.order_id}/tenders`, {
      data: { tender_type: 'card', card_number: CARD, exp_date: TEST_EXP, cvv: '123', amount: 30.0 }
    });
    expect(res.status()).toBe(201);
    const t = await res.json();
    expect(t.tender).toMatchObject({ status: 'DECLINED', response_code: '59', approved_amount: 0 });
    expect(t.order).toMatchObject({ status: 'OPEN', balance_due: 30 });
  });

  test('a refund of an approval made before the block still works (credit, not a new auth)', async ({ request }) => {
    const tx = await pay(request);
    await blockOk(request, { card_number: CARD });
    const res = await request.post(`${API}/transactions/${tx.transaction_id}/refund`, { data: {} });
    expect(res.status()).toBe(200);
  });
});
