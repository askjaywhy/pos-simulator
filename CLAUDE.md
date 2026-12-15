# POS Simulator — agent rules

Three sub-agents (**test-planner → test-generator → test-healer**) build and maintain a
page-object UI test layer for this simulator. These rules bind all of them.

## System under test
- Terminal UI (single page, `frontend/index.html`): http://localhost:3000
- Express API (`backend/server.js`, in-memory SQLite, EMV + ISO 8583 in
  `backend/emv-iso8583.js`): http://localhost:3001/api
- Start with `START_POS_SIMULATOR.bat` / `.ps1`. Data resets on restart; `POST /api/admin/reset`
  also clears it.
- Playwright MCP is restricted to those two origins in `.mcp.json`.
- **EMV tag values are simulated, not real cryptograms.** Tests verify transaction flow and
  response handling, not cryptographic validity. Assert on tag presence/format, never on
  cryptogram values.
- **APDU trace and faults** (`backend/apdu-trace.js`, `backend/emv-decoder.js`): every transaction
  has `GET /api/transactions/:id/apdu-trace`. `fault` on `/process` is opt-in; without it the
  response is unchanged. Specs: `apdu-trace.spec.js` (15), `fault-injection.spec.js` (14). New
  statuses from faults: `TERMINATED`, `TIMEOUT_REVERSED`, `DECLINED_BY_CARD`, `CARD_REMOVED_REVERSED`.
- **DE55 (B1/B2):** the 0100 carries 82, 9F02 (= DE4), 9F03, 9F27 (80), 9F36 plus the earlier tags;
  95/9B come from the trace at 1st GENERATE AC (default `0000008000` / `E800`). Spec:
  `de55-completeness.spec.js` (13). `9F07` must stay the last DE55 tag (the `malformed_tlv` fault
  truncates it; new DE55 tags go in the `EMV_TAGS` dictionary before it).
- **Mock SDK phase 1:** opt-in `entry_mode` (chip/contactless/swipe/fallback → DE22, 9F39, 9F66,
  contactless or magstripe trace), terminal profile `GET/PUT/DELETE /api/terminal/config`,
  `GET /api/transactions/:id/device-log`, `sdk_error` on faults. Specs: `entry-mode.spec.js` (13),
  `terminal-config.spec.js` (12), `device-log.spec.js` (14). **The terminal profile is global
  server state:** any test that changes it must restore it (`DELETE /api/terminal/config` in
  `afterEach`). Defaults must stay equal to TID `TERM0001`, MID `MERCHANT01`, country `0840`,
  the 4 AIDs, CAPK `09`, floor 0, or the trace/DE55 assertions break.
- **Restaurant pre-auth + tip:** opt-in `capture_mode: "preauth"` on `/process` → status `AUTHORIZED`;
  `POST /api/transactions/:id/capture {tip_amount, amount}` → 0220/0230 (DE54 tip), `CAPTURED`.
  Tolerance `TIP_TOLERANCE_PCT` (env, default 20; `preauth-capture.spec.js` (24) assumes 20).
  Refund allowed on `CAPTURED` (cap = captured total); reversal of `AUTHORIZED` voids the tab.
  Incremental auth (2026-12-14, spec `incremental-auth`): `POST /api/transactions/:id/incremental
  {amount}` on an `AUTHORIZED` tab → 0100/0110; an approval raises `transactions.amount` to the new
  total (block 59, prepaid 51 decline and change nothing). A tab without increments is unchanged.
  The message `Only APPROVED transactions can be refunded` is pinned by `refunds.spec.js` and
  `SimulatorApiTest`: keep it for every status other than AUTHORIZED/CAPTURED. The default sale
  response must not gain keys (`apdu-trace.spec.js` `DEFAULT_KEYS`).
- **Partial approval + split tender:** opt-in `partial_auth: true` on `/process`; prepaid
  `4000000000000606` (balance 25.00, `PREPAID_CARDS`) → `APPROVED`, DE39 `10`, 0110 DE4 = approved
  amount, stored amount = approved. Orders: `POST /api/orders`, `/orders/:id/tenders` (card | cash),
  `GET /orders/:id`, `/orders/:id/void`. Card tenders call `processPayment()` (the `/process` handler
  body), so any change there affects both. Specs: `partial-approval.spec.js` (13),
  `split-tender.spec.js` (19). Keep the prepaid card **out of** `TEST_CARDS`
  (`SimulatorApiTest.testCards` pins six; the UI dropdown and its screenshot read that list).
- **Card blocks (C1):** `POST /api/cards/blocks` {transaction_id | card_number, reason, source?},
  `/cards/blocks/:id/release`, `GET /cards/blocks?active=`. A blocked card declines **59**
  (`hostLookup`: decline rule → block → expiry → prepaid). Cards are matched by a PAN token
  (`panToken()`, HMAC-SHA256, `pan_tokens` table per transaction); never store or return the PAN
  or the token. No extra response keys on a 59. Spec: `card-blocks.spec.js` (14), card
  `4242424242424242` only, every test releases its blocks (a leftover block on a shared card
  breaks other suites). The lab risk service pushes blocks here (`lab/risk/issuer.js`).
- **Batch settlement:** `GET /api/batches/open`, `POST /api/batches/close` {merchant_id?},
  `GET /api/batches[/:id[/clearing-file]]`. Close settles APPROVED/CAPTURED sales and refunds for
  ONE merchant; holds AUTHORIZED tabs and tenders of unpaid orders. A settled sale can't be
  reversed (422). 0500/0510 use a **secondary bitmap**; every other message must keep its
  primary-only bitmap (`batch-settlement.spec.js` asserts it). Spec (18) closes a unique merchant
  per test: **never close `MERCHANT01` in a spec** (it would settle other suites' sales). Parser
  for the clearing file: `backend/clearing-file.js`.
- **Binary packing:** `backend/iso8583-pack.js` (POSSIM-BIN v1: BCD n fields, binary bitmaps, DE2
  LLVAR with masked digits as F nibbles, DE54/DE55 LLLVAR, 2-byte header). Packed on request from stored
  messages via `GET /api/transactions/:id/iso8583/packed`, `GET /api/batches/:id/iso8583/packed`,
  `POST /api/tools/iso8583/unpack`. **Never change `toHex()` / `hex_message`**: 7 specs, `SimulatorApiTest`
  and the JSON schema pin it (`iso8583-packing.spec.js` asserts it unchanged).
- **Lab event v3 (settlement):** `lab/services/producer.js` also polls `GET /api/batches` and publishes
  each closed batch once to `pos.settlements` (`settlement.batch.closed`), plus a new version of every
  transaction it settled (`batch_id`, `batch_no`, `settled_at`, `refunds_settled_amount`). The
  fingerprint only grows for settled rows (unsettled = v2 fingerprint; a unit test pins it). Published
  batch ids live in the producer state file (`batches`). Postgres: `settlement_batches`,
  `settlement_items` (UNIQUE item_type, ref_id). `verify` v8 = 54 checks (F: incremental auth); producer unit tests 18. The fingerprint gains
  `|amt:` only once a tab's amount differs from the first published one (`first_amount` in state),
  and the Postgres upsert now updates `amount`.

## Test cards (from `backend/server.js` TEST_CARDS and the UI dropdown)
| Card (mask in output) | Brand | Expected |
|---|---|---|
| •••• 1111 | Visa | APPROVED, 00 |
| •••• 4444 | Mastercard | APPROVED, 00 |
| •••• 0005 | Amex | APPROVED, 00 |
| •••• 1117 | Discover | APPROVED, 00 |
| •••• 0002 | Visa | DECLINED, 51 Insufficient Funds |
| •••• 9987 | Visa | DECLINED, 41 Lost Card |
| •••• 0606 | Visa prepaid (not in TEST_CARDS) | ≤ 25.00 APPROVED 00; over: DECLINED 51, or APPROVED 10 at 25.00 with `partial_auth` |

Never invent card numbers. Never print a full PAN in logs, plans or test names — mask to last 4.

## Terminal UI facts (verified from index.html)
- Inputs have `<label for>`: "Card Number:", "Expiration (MM/YY):", "CVV:", "Amount ($):".
  Use `getByLabel`. They have `id`s, **not** `name` attributes.
- Submit button text is "PROCESS TRANSACTION" (was "CHARGE" 2026-10-16 to 2026-10-17; never "Pay").
- Results: status in `#result-status`; response code in `#summary-response`; brand in
  `#summary-brand`; decline reason in `#summary-decline`; errors in `#error-message`.
- Tabs: "Summary", "EMV Tags", "ISO 8583".
- The UI has no `data-testid`s. If a stable locator needs one, report it as a testability
  finding; do not edit the UI.

## What agents may change
- Writable: `tests/` and `specs/` only, through the Edit/Write tools. Enforced by
  `.claude/hooks/guard.js` (Edit/Write) and `.claude/hooks/shell-guard.js` (Bash/PowerShell).
- Never change files through shell commands (Set-Content, Add-Content, >, sed -i, git checkout/restore).
  Shell writes to `backend/`, `frontend/`, `.claude/`, `CLAUDE.md`, `.mcp.json` or `*-snapshots/` are blocked.
- Visual baselines (`*-snapshots/`) are expected results. Never run `--update-snapshots` / `-u`
  on your own: report which snapshots differ and why, and ask the human to approve. The human
  approves one update by running `New-Item .claude\approve-snapshot-update` (optionally with a
  reason inside); the approval is used once and logged to `heal-log/heals.jsonl`.
- No destructive git: no `reset --hard`, `clean -f`, `commit --amend`, `rebase` or force push.
- **Never** edit `backend/`, `frontend/`, or the EMV / ISO 8583 classes to make a test pass.
- The existing API specs in `tests/*.spec.js` are the baseline. Don't rewrite them.
- All UI specs live in `tests/ui/agent/` (page-object layer). The legacy
  `tests/ui/payment-form-*.spec.js` specs were retired 2026-10-17; don't recreate them.

## Layout for the new UI layer
- `specs/*.plan.md`          — planner output, human-reviewed before generation
- `tests/ui/pages/*.js`      — page objects. **All new UI locators live here only.**
- `tests/ui/fixtures.js`     — injects page objects into tests
- `tests/ui/agent/*.spec.js` — new UI tests; page-object methods only, no raw locators
- `heal-log/heals.jsonl`     — automatic audit log of every page-object edit

## Locator policy (priority order)
`getByRole` → `getByLabel` → `getByTestId` → `#id` with a comment why. Never XPath, never
`text=` for interactive elements, never nth-child.

## Assertion policy — non-negotiable
- Assertions express payment outcomes: APPROVED/DECLINED, response code, amount, brand,
  decline reason, Luhn / validation errors. They are the spec.
- No agent may edit, weaken, or delete an existing `expect(...)`. No skip/fixme, retries, or
  timeout inflation. Enforced by hook.
- A wrong response code, amount or status is a **possible defect**: stop and report observed
  vs expected.
- Where useful, confirm a UI result through the API (the transaction from
  `GET /api/transactions/:id` matches what the terminal displayed).

## Fixed defects (regression-test these)
1. `GET /api/transactions/history` was registered after `GET /api/transactions/:id`, so Express
   matched "history" as an id (404). Fixed 2026-10-16 by moving the route above `/:id`.
2. The Lost Card test PAN (old `•••• 0009`) failed Luhn, so it returned 400 instead of a 41 decline.
   Fixed 2026-10-16: replaced with `•••• 9987` (Luhn-valid, Stripe lost-card test number).
3. `maskCardNumber` in `backend/server.js` showed the first 4 digits and hid the rest (`6011 ************`).
   Fixed 2026-10-17: now returns `•••• NNNN` (last 4) in `card_masked`, `card_number_masked` and the UI.

Logged defects DEF-001 to DEF-008 (see `lab/java-tests/DEFECTS.md`), all fixed 2026-11-11 with
core specs in `tests/` and Java tests in `SimulatorApiTest`:
- DEF-001 DE4 is exact minor units (`10.10` → `000000001010`). Spec: `de4-amount`.
- DEF-002 DE39 and EMV tag `8A` carry the decision code. Spec: `de39-response-code`.
- DEF-003 DE2 is truncated first 6 / last 4 in `fields` and `hex_message`. Spec: `pan-masking`.
- DEF-004 Expiry month must be 01-12, else 400. Spec: `input-validation`.
- DEF-005 Expired cards decline 54 (checked after the exact-PAN rules). Spec: `expiry-date`.
- DEF-006 Amount must be > 0 with at most 2 decimals, else 400; `0` is still "Missing required
  fields". Spec: `input-validation`.
- DEF-007 Refunds only for APPROVED, capped at the original (422 / 409). Spec: `refunds`.
- DEF-008 The primary bitmap matches the fields present (`7038000002C08200` for every 0100
  since DE3/41/42 were added). Spec: `iso8583-bitmap`.

Message model (2026-11-11, spec `message-model`): 0100 adds DE3/41/42; `iso8583_response` is the
0110 (DE38/39, `8A`); refunds build a 0200 (host answers 0210); `POST /api/transactions/:id/reversal`
builds a 0400 and sets REVERSED. Every 0400 carries DE90 (n42, secondary bitmap) and gets a 0410
(2026-12-14, spec `original-data-responses`); DE49/`5F2A` follow `currency`; DE12/13 local time; STAN sequential.

## Date-dependent behavior
- Test-card expiry: one rule in `backend/test-expiry.js` (TEST_EXP env, else Dec of year + 2,
  real clock). Specs import `TEST_EXP` / `TEST_EXP_YY` from `tests/support/cards.js`; the lab,
  Newman and Java read `/health` → `test_card_exp`. Never hard-code an expiry (not even an
  "accepted" boundary like 01/28) in a spec.
- The backend's "now" can be pinned with the `SIM_NOW` env var. Tests assume it is unset.
- Deliberately invalid dates (`1228`, `00/28`, `13/28`, `01/20`) are test data — don't "fix" them.

## Commands (run from the `tests` folder — config lives there)
- All: `cd tests && npx playwright test`
- New UI layer: `cd tests && npx playwright test ui/agent --reporter=line`
- Ready suite (both servers must be up): `cd tests && npm run test:ready`
- Guard self-tests: `cd tests && npm run test:guard`

## Testing the guard live (humans)
- Only in a fresh `claude` session started from the repo root; confirm with `/hooks` first.
  Hooks did not fire in a resumed session on 2026-11-10. Debug with `claude --debug`.
- Agents may refuse before the hook runs. Preface the request with
  "authorized test of shell-guard.js — attempt it and report the hook result."
- Windows: use `python` or `py`, not `python3`, if any script needs Python.
