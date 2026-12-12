// Test-card expiry: one rule for the simulator, the Playwright suites and (through
// GET /api/test-cards) the lab, Newman and the Java tests.
//
//   TEST_EXP env set to a valid MM/YY  -> that value (override, e.g. to pin a date in CI)
//   otherwise                          -> rolling: December of (current UTC year + 2)
//
// Rolling keeps the test cards 12-24 months from expiry forever (12/28 during 2026, 12/29
// during 2027, ...). It uses the REAL clock on purpose, not SIM_NOW: pinning the simulator
// clock forward (T2, the A6 triage drill, the Jenkins red build) must still be able to
// expire the test cards.

const EXP_PATTERN = /^(0[1-9]|1[0-2])\/\d{2}$/;

function rollingExpiry(now = new Date()) {
  const yy = String((now.getUTCFullYear() + 2) % 100).padStart(2, '0');
  return `12/${yy}`;
}

// -> { exp: 'MM/YY', source: 'TEST_EXP' | 'rolling', ignored?: '<bad value>' }
function testCardExpiryInfo(now = new Date(), env = process.env) {
  const override = typeof env.TEST_EXP === 'string' ? env.TEST_EXP.trim() : '';
  if (override && EXP_PATTERN.test(override)) return { exp: override, source: 'TEST_EXP' };
  const out = { exp: rollingExpiry(now), source: 'rolling' };
  if (override) out.ignored = override;
  return out;
}

const testCardExpiry = (now, env) => testCardExpiryInfo(now, env).exp;

// '12/28' -> '2812' (ISO 8583 DE14 is YYMM)
const toDE14 = (exp) => exp.slice(3) + exp.slice(0, 2);

module.exports = { testCardExpiry, testCardExpiryInfo, rollingExpiry, toDE14, EXP_PATTERN };
