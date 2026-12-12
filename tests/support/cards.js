// Shared test-card data for the Playwright suites.
// The card expiry comes from the same rule as the simulator (backend/test-expiry.js):
// TEST_EXP env if set (set it for the backend AND the tests, or for neither), otherwise
// rolling December of (current year + 2). test-expiry.spec.js checks both sides agree.
import { testCardExpiry } from '../../backend/test-expiry.js';

export const TEST_EXP = testCardExpiry();
export const TEST_EXP_YY = TEST_EXP.slice(3);
