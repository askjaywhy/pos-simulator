import { test, expect } from '@playwright/test';
import { testCardExpiry, testCardExpiryInfo, rollingExpiry, toDE14 } from '../backend/test-expiry.js';
import { TEST_EXP } from './support/cards.js';

// TEST_EXP: one rule for the test-card expiry (backend/test-expiry.js). TEST_EXP env (valid MM/YY)
// overrides; otherwise December of (current UTC year + 2). Real clock, not SIM_NOW, so a pinned
// clock can still expire the cards (T2, A6, the Jenkins red build).
const API = 'http://localhost:3001/api';
const at = (iso) => new Date(iso);

test.describe('Test-card expiry rule (unit)', () => {
  test('rolling: December of year + 2, in UTC', () => {
    expect(rollingExpiry(at('2026-12-11T12:00:00Z'))).toBe('12/28');
    expect(rollingExpiry(at('2026-12-31T23:59:59Z'))).toBe('12/28');
    expect(rollingExpiry(at('2027-01-01T00:00:00Z'))).toBe('12/29');
    expect(rollingExpiry(at('2098-06-01T00:00:00Z'))).toBe('12/00');
  });

  test('TEST_EXP override wins when it is a valid MM/YY', () => {
    expect(testCardExpiryInfo(at('2026-12-11T00:00:00Z'), { TEST_EXP: '06/30' })).toEqual({ exp: '06/30', source: 'TEST_EXP' });
    expect(testCardExpiry(at('2026-12-11T00:00:00Z'), { TEST_EXP: ' 01/27 ' })).toBe('01/27');
  });

  test('an invalid TEST_EXP is ignored (and reported), the rolling value is used', () => {
    for (const bad of ['13/30', '1230', '12/2030', 'soon']) {
      expect(testCardExpiryInfo(at('2026-12-11T00:00:00Z'), { TEST_EXP: bad })).toEqual({ exp: '12/28', source: 'rolling', ignored: bad });
    }
    expect(testCardExpiryInfo(at('2026-12-11T00:00:00Z'), {})).toEqual({ exp: '12/28', source: 'rolling' });
  });

  test('DE14 form is YYMM', () => {
    expect(toDE14('12/28')).toBe('2812');
    expect(toDE14('06/30')).toBe('3006');
  });
});

test.describe('Test-card expiry in use', () => {
  test('the simulator and this test run agree (set TEST_EXP for both, or for neither)', async ({ request }) => {
    const { cards } = await (await request.get(`${API}/test-cards`)).json();
    expect(cards).toHaveLength(6);
    for (const c of cards) expect(c.exp, `backend /test-cards exp vs tests TEST_EXP`).toBe(TEST_EXP);
  });

  test('the rolling expiry is at least 12 months ahead of today', () => {
    test.skip(Boolean(process.env.TEST_EXP), 'TEST_EXP override set: the date is pinned on purpose');
    const now = new Date();
    const [mm, yy] = TEST_EXP.split('/').map(Number);
    const monthsAhead = (2000 + yy - now.getUTCFullYear()) * 12 + (mm - (now.getUTCMonth() + 1));
    expect(monthsAhead).toBeGreaterThanOrEqual(12);
  });
});
