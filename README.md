# POS Simulator with EMV Tags & ISO 8583

A comprehensive payment processing simulator with full EMV (Europay, MasterCard, Visa) tag support and ISO 8583 message format implementation for testing and development.

## 🧪 QA Lab: payments test platform built around the simulator

The [`lab/`](lab/) folder turns the simulator into an end-to-end payments QA environment. It runs in Docker, and the simulator code is unchanged.

| Area | What it does | Tests |
|---|---|---|
| **Event pipeline** | Transactions stream through **Kafka** (keyed by card) to separate **Postgres** and **Splunk** consumer groups, with at-least-once, idempotent delivery | Source-to-target reconciliation (`verify`): 54 checks across sale, refund, reversal, pre-auth capture, partial approval, incremental authorization and batch settlement (host batch ↔ Postgres ↔ clearing file; event v3 carries each closed batch and its items to Postgres and Splunk, and tags settled transactions with `batch_id`); crash-recovery test with no loss or duplicates |
| **Fraud & chargebacks** | Rules engine (velocity, high amount, lost/stolen auto-block, approvals on blocked cards), card blocks pushed to the authorization host (a blocked card declines 59), analyst review, and the full dispute lifecycle through arbitration with Visa / Mastercard / Amex / Discover reason codes | `fraud-scenarios`: 44 checks + 18 unit tests |
| **Java test suite** | **REST Assured** API and JSON Schema contract tests, **Cucumber** BDD chargeback scenarios, **Selenium** Page Object UI tests verified against the API, plus SOAP service tests | 110 tests, all passing |
| **Monitoring** | Splunk dashboards for approval rate, declines by DE39, fraud alerts, rule precision and chargeback outcomes | SQL data-quality checks |

### Defects found
API testing uncovered **8 defects in the simulator**, each with steps, expected vs. actual, root cause and fix, plus an automated test that fails until it's fixed. See [`lab/java-tests/DEFECTS.md`](lab/java-tests/DEFECTS.md).
Source-to-target reconciliation in the lab found **4 more, in the data pipeline** (all fixed in `db6e3d7`): a reversed sale stayed APPROVED downstream and could be charged back; a terminated transaction's null response code stalled the Postgres sink; settlement in Postgres couldn't reconcile with the host (refunds and captures weren't modelled); and a producer restart re-sent history to Splunk.
The fraud scenarios found **1 more, across systems** (C1, **fixed**): a card blocked in the risk service (by an analyst or the lost/stolen rule) was still approved by the simulator, because the authorization host never saw the block. The risk service now pushes each block and release to the simulator, which declines a blocked card with DE39 `59` (see [Card Blocks](#card-blocks-issuer-card-status)).

| ID | Defect | Severity |
|---|---|---|
| DEF-001 | ISO 8583 DE4 loses a cent on amounts like $19.99 (**fixed**: rounds instead of floors) | High |
| DEF-002 | DE39 is always `00`, even on declined transactions (**fixed**: DE39 and tag 8A carry the decision) | High |
| DEF-003 | Full PAN returned by the API and stored unmasked (**fixed**: DE2 truncated to first 6 / last 4) | Critical (PCI DSS) |
| DEF-004 | Invalid expiry month accepted (**fixed**: month must be 01–12) | Medium |
| DEF-005 | Expired card approved (**fixed**: declined 54; set `SIM_NOW` to pin the date) | High |
| DEF-006 | Negative amount approved (**fixed**: amount must be positive, at most 2 decimals) | High |
| DEF-007 | Declined transaction can be refunded (**fixed**: APPROVED only, recorded, capped at the original) | High |
| DEF-008 | ISO 8583 primary bitmap wrong for data elements 9 and up (**fixed**) | High |

### Run it
```powershell
cd lab
.\Start-Lab.ps1                                   # Kafka, Postgres, Splunk, risk service
docker compose run --rm java-tests                # REST Assured + Cucumber + Selenium + SOAP (110 tests)
docker compose run --rm --build fraud-scenarios   # fraud & chargeback suite (44 checks)
docker compose run --rm verify                    # pipeline source-to-target check
```
Full guide: [`lab/README.md`](lab/README.md) · Java suite: [`lab/java-tests/README.md`](lab/java-tests/README.md)

## 📋 Quick Features

- ✅ **EMV TLV** - 28-tag dictionary; 18 tags plus 8A emitted in DE55, including everything commonly required for an online auth (82, 9F02, 9F03, 9F27, 9F36); TVR/TSI match the APDU trace at 1st GENERATE AC (simulated values, no real cryptogram)
- ✅ **ISO 8583** - 0100 request and 0110 response (incl. partial approval, DE39 10), 0200 refund with its 0210, 0400 reversal carrying DE90 (original data elements) with its 0410, 0220/0230 pre-auth completion, plus a 34-field reference dictionary; every message also available binary packed (BCD, binary bitmaps, LLVAR/LLLVAR, length header) with an unpack tool
- ✅ **Test Cards** - 4 approval brands, 4 decline codes (05, 41, 51, 54) and a prepaid card for partial approvals (10)
- ✅ **Restaurant pre-auth + tip** - Opt-in `capture_mode: "preauth"` opens a tab (AUTHORIZED); `POST /:id/capture` adds the tip (0220/0230, DE54) within a 20% tolerance; void before capture, refund after
- ✅ **Split tender + partial approval** - `POST /api/orders` opens a check; pay it with several cards and/or cash (`/orders/:id/tenders`), with change due on cash; opt-in `partial_auth` approves a prepaid card for its balance (DE39 10) and the rest goes on another tender; void an unpaid order (0400 per card tender)
- ✅ **Card blocks (issuer card status)** - `POST /api/cards/blocks` by transaction id or PAN; the next authorization on that card declines DE39 `59`. The card is recognised by a PAN token (HMAC), never a stored PAN. The lab's risk service pushes its blocks here
- ✅ **Batch settlement** - End-of-day close per merchant: frozen totals by currency and brand, an 0500/0510 reconciliation with a secondary bitmap (DE74–97), and a fixed-width clearing file with trailers and a hash total; settled sales can only be refunded
- ✅ **RESTful API** - Transaction processing, history, refunds, EMV and ISO 8583 inspection
- ✅ **APDU trace + decoder** - Every transaction gets a contact EMV kernel trace (C-APDU / R-APDU, status words, TVR/TSI/CVM/CID explained, logcat-style log); `tools/emv-decode.js` decodes TVR, TSI, CVM, CID, SW, TLV, DE55 and raw APDU logs
- ✅ **Fault injection** - Opt-in `fault` on `/process`: app not found (6A82), PIN try limit (6983), malformed DE55, host timeout with timeout reversal, issuer 91/96, issuer authentication failure (6300), card removed before 2nd GENERATE AC. Each maps to an SDK-style error code (`ERR_*`)
- ✅ **Entry modes** - Opt-in `entry_mode` (chip, contactless, swipe, fallback) sets DE22 / 9F39 and picks the trace: contact, contactless (C-2/C-3 style: PPSE, TTQ, ARQC in GPO, CVM limit) or magnetic stripe
- ✅ **Terminal profile** - `GET/PUT/DELETE /api/terminal/config` (TID, MID, country, AIDs, CAPKs, floor and contactless limits) for TMS-style support scenarios
- ✅ **Device log** - Any transaction as an Android logcat (threadtime) log, ready for `tools/emv-decode.js log`
- ✅ **Interactive UI** - Terminal simulator with EMV and ISO 8583 tabs
- ✅ **Automated Tests** - Playwright API specs plus a page-object UI suite with a visual baseline
- ✅ **Agentic test kit** - Claude Code planner, generator and locator-only healer, held in check by hook guards (see below)
- ✅ **QA Lab** - Kafka/Postgres/Splunk pipeline, fraud & chargeback engine, and Java test suite (see above)

## 🚀 5-Minute Quick Start

### Prerequisites
- Node.js 18+ (`node --version`)
- Ports 3000 and 3001 available

### Option A: One-click launcher (Windows)
```powershell
.\START_POS_SIMULATOR.bat          # backend, UI and a tests window
.\START_POS_SIMULATOR.bat test     # same, then runs the ready test suite
```
The launcher checks Node and the ports, then opens three windows: backend (:3001), UI (:3000) and tests.

### Option B: Manual
```bash
cd backend && npm install && npm start     # terminal 1: API on :3001
node scripts/serve-ui.js                   # terminal 2: UI on :3000
```
The UI is served by a small Node static server. `python -m http.server` is not used, because on Windows it can send `index.html` with the wrong content type.

### Step 4: Open Browser
Navigate to: **http://localhost:3000**

### Step 5: Test a Transaction
1. Enter test card: `4111 1111 1111 1111`
2. Exp: `12/28` (the test-card expiry is December of the current year + 2; `GET /api/health` shows it as `test_card_exp`)
3. CVV: `123`
4. Amount: `99.99`
5. Click **PROCESS TRANSACTION**
6. View **EMV Tags** and **ISO 8583** tabs

## 📁 Project Structure

```
pos-simulator/
├── backend/
│   ├── package.json          # Dependencies (Express, SQLite, uuid, cors)
│   ├── server.js             # Express API server
│   ├── emv-iso8583.js        # Core EMV/ISO 8583 classes
│   └── node_modules/         # Installed packages
│
├── frontend/
│   └── index.html            # Interactive terminal UI
│
├── scripts/                  # serve-ui.js (UI on :3000) and the launcher's run-*.ps1 windows
│
├── tests/
│   ├── *.spec.js             # API specs (EMV, ISO 8583, transactions, history)
│   ├── support/cards.js      # Shared test data (card expiry)
│   ├── ui/pages/             # TerminalPage page object (all UI locators)
│   ├── ui/agent/             # Agent-built UI specs + visual baseline
│   └── playwright.config.js  # Test configuration
│
├── specs/                    # Test plans written by the planner agent
├── .claude/                  # Agents and guard hooks (see Agentic test kit)
├── CLAUDE.md                 # Rules every agent follows
│
└── lab/                      # QA lab (Docker): Kafka, Postgres, Splunk,
    ├── services/             #   pipeline producer/consumers, traffic, verify
    ├── risk/                 #   fraud engine, chargeback API, risk console
    └── java-tests/           #   REST Assured, Cucumber, Selenium, DEFECTS.md
```

## 🏗️ Architecture

### Backend (Node.js + Express)
- **server.js** - RESTful API with 35 endpoints
- **emv-iso8583.js** - Core payment processing module
  - `EMVTags` class - 28-tag dictionary with TLV encode/decode
  - `ISO8583Message` class - Builds ISO 8583 messages with hex output
  - `EMVTransaction` class - Complete transaction processing
- **SQLite** - In-memory transaction database

### Frontend (Vanilla HTML/CSS/JS)
- Single-page application (no build step required)
- Card processing form with test card selector
- Real-time EMV tag and ISO 8583 field display
- Transaction history viewer
- Copy-to-clipboard functionality

### Tests (Playwright)
- **API layer:** EMV tags, ISO 8583 fields, Field 55 inspection, approvals, declines, history, health
- **UI layer:** page object (`tests/ui/pages/TerminalPage.js`) plus specs for sales, every test card, form validation, backend-down and timeout handling, and a visual baseline
- `npm run test:ready` from `tests/` runs the ready suite

### Agentic test kit (Claude Code)
- **Agents:** a test planner (writes `specs/`), a generator (builds page objects and specs) and a healer that may fix **locators only**. It classifies each failure as LOCATOR, TIMING, ASSERTION or ENVIRONMENT, and ASSERTION failures are reported, never "fixed".
- **Guard hooks** (`.claude/hooks/`) enforce this in the harness, not in a prompt:
  - Agents can write only to `tests/`, `specs/` and `heal-log/`.
  - Existing `expect()` lines can't change.
  - No skips, retries or timeouts.
  - No shell writes to `backend/` or `frontend/`.
  - No destructive git.
  - Visual baselines update only after a one-time human approval.
- **Audit:** every healer edit is logged to `heal-log/heals.jsonl`. The guards have 25 self-tests (`npm run test:guard`) and were verified live in Claude Code.

## 🔌 API Endpoints

### EMV Reference
```bash
GET /api/emv-tags
# Response: { tags: {...}, total: 28 }
```

### ISO 8583 Reference
```bash
GET /api/iso8583-fields
# Response: { fields: {...}, total: 26 }
```

### Process Transaction
```bash
POST /api/transactions/process
# Body: { card_number, exp_date, cvv, amount, currency, merchant_id, description }
# Response: { success, transaction_id, status, emv, iso8583 (0100), iso8583_response (0110), ... }
```
- `currency`: USD (default), EUR, GBP, CAD, AUD or MXN; drives DE49 and tag `5F2A`. Anything else is 400.
- The 0100 carries DE2 (truncated), 3, 4, 11, 12, 13 (local time), 39, 41, 42 (`merchant_id`), 49, 55.
- The 0110 echoes DE2/3/4/11/12/13/41/42/49 and adds DE38 (approvals), DE39 and tag `8A` in DE55.
- DE11 (STAN) is sequential per backend process.

### Refund a Transaction
```bash
POST /api/transactions/{id}/refund
# Body (optional): { amount }   -- omit to refund whatever is still refundable
# 200: { success, original_transaction_id, refund_id, amount, remaining_amount,
#        status: REFUNDED | PARTIALLY_REFUNDED, timestamp }
# 404 unknown id | 422 original not APPROVED / CAPTURED | 400 invalid amount
# 409 over the remaining refundable amount (body includes remaining_amount)

GET /api/transactions/{id}/refunds
# Response: { transaction_id, refunds: [...], total_refunded, remaining_amount }
```
Refunds are capped at the original amount (for a captured tab: the captured total, tip
included), summed in integer minor units and serialized
in-process, so concurrent refunds can't both pass the cap. Each refund builds a 0200
(DE3 `200000`, DE37 = the original's retrieval reference), returned as `iso8583`.

### Reverse a Transaction
```bash
POST /api/transactions/{id}/reversal
# 200: { success, original_transaction_id, reversal_id, amount, status: REVERSED, timestamp,
#        iso8583 (0400 with DE90), iso8583_response (0410) }
# 404 unknown id | 422 not APPROVED / AUTHORIZED (incl. already reversed; CAPTURED: refund instead)
# 409 the transaction has refunds
```
A reversed transaction can't be refunded. Reversing an AUTHORIZED pre-auth voids the tab (0400 at the
authorized amount).

Every 0400 (reversal, tab void, order void, terminal-initiated after a fault) carries **DE90 Original
Data Elements** (n42): original MTI `0100` + the original's DE11 + its DE13 DE12 (MMDDhhmmss) + acquiring
and forwarding institution IDs as zeros. The 0100 has no DE7 / DE32 / DE33, so the local date/time and
zeros stand in (simulator convention). Bit 90 sets the secondary bitmap: `F038000008C08000` +
`0000004000000000`. The host answers with a **0410** that echoes DE2 3 4 11 12 13 37 41 49 90 + DE39 `00`.
A refund 0200 has no DE90 (it is a new transaction, linked by DE37); its **0210** echoes DE2 3 4 11 12
13 37 41 49 + DE38 (6-char approval code) + DE39 `00`, returned as `iso8583_response` and by
`GET /transactions/{id}/refunds`.

### Restaurant Pre-auth and Tip (opt-in)
```bash
POST /api/transactions/process  { ..., "amount": 50.00, "capture_mode": "preauth" }   # sale (default) | preauth
# Same 0100/0110 as a sale. Approval -> status AUTHORIZED, success true, plus
# capture_mode, tip_tolerance_percent, capture (link), apdu_trace, device_log.

POST /api/transactions/{id}/capture   { "tip_amount": 8.50, "amount": 50.00 }   # both optional
# 200: { success, original_transaction_id, capture_id, authorized_amount, base_amount, tip_amount,
#        captured_amount, status: CAPTURED, timestamp, iso8583 (0220), iso8583_response (0230) }
# 404 unknown id | 409 already captured | 422 not AUTHORIZED | 400 invalid amount / tip_amount
# 422 over tolerance: { error, authorized_amount, max_capture_amount, requested_amount, status: AUTHORIZED }

GET /api/transactions/{id}/capture    # stored 0220/0230; 404 before capture
```
| Message | Fields |
|---|---|
| 0220 completion | DE2 (truncated), DE3 `000000`, DE4 = base + tip, new DE11, DE12/13, DE37 = original retrieval ref, DE38 = original auth code, DE39 `00`, DE41/42/49, DE54 = tip (only when tip > 0). Bitmap `703800000EC08400` with tip, `703800000EC08000` without |
| 0230 response | echoes DE2 3 4 11 12 13 37 38 41 49, DE39 `00`. Bitmap `703800000E808000` |

- `amount` = the final check before tip (default: the authorized amount). Tip 0 is allowed.
- **Tolerance:** base + tip may exceed the authorized amount by `TIP_TOLERANCE_PCT` percent (env var,
  default **20**). Over it: 422 and the tab stays open.
- **DE54** = account type `00` + amount type `44` + currency (DE49) + `C` + tip n12. Amount type `44`
  is a simulator convention for the gratuity; real networks define their own codes.
- Not modelled: scheme-specific pre-auth / estimated-amount indicators, tip re-adjust after capture,
  void after capture. Incremental authorizations: see below.
- Status flow: `AUTHORIZED` → `CAPTURED` (capture) or `REVERSED` (void). Refund: `CAPTURED` only (not
  `AUTHORIZED`). The stored status stays `CAPTURED` after refunds, as `APPROVED` does for sales.

### Incremental Authorization (open tabs)
```bash
POST /api/transactions/{id}/incremental   { "amount": 15.00 }      # the increment, not the new total
# 200: { success, original_transaction_id, incremental_id, seq, increment_amount, original_amount,
#        authorized_total, status: AUTHORIZED, response_code, [decline_reason], timestamp,
#        iso8583 (0100), iso8583_response (0110) }
# 422 not an open tab (sale, CAPTURED, REVERSED...) | 400 invalid amount / total over DE4 | 404 unknown id
GET  /api/transactions/{id}/incrementals  # { transaction_id, original_amount, authorized_total, incrementals: [...] }
```
| Message | Fields |
|---|---|
| Incremental 0100 | DE2 (truncated), DE3 `000000`, **DE4 = the increment**, new DE11, DE12/13, **DE37 = the tab's retrieval ref, DE38 = the tab's auth code**, DE41/42/49. No DE55 / DE22 (card not present). Bitmap `703800000CC08000` |
| 0110 | echoes DE2 3 4 11 12 13 37 41 42 49; DE38 = new approval code (approvals only); DE39. Bitmap `703800000EC08000`, decline `703800000AC08000` |

- **Simulator convention:** an 0100 carrying an open tab's DE37 + DE38 is incremental. Networks flag
  incrementals with their own indicators, which aren't modelled.
- **Issuer:** an active card block declines **59**; the prepaid card over its 25.00 balance declines **51**
  (no partial approval on an increment). A decline is recorded and changes nothing.
- **An approval raises the tab's stored amount to the new authorized total**, so the capture tolerance, a
  void's single 0400 (DE4 = total, DE90 = the original 0100) and the lab's events use it. Tabs without
  increments behave exactly as before. Increments share the refund / capture lock.
- Not modelled: a separate reversal per increment, estimated-amount indicators.

### Partial Approval (opt-in)
```bash
POST /api/transactions/process  { "card_number": "4000000000000606", ..., "amount": 40.00, "partial_auth": true }
# 200: status APPROVED, response_code "10", amount 25.00 (approved), plus
#      partial_auth, requested_amount, approved_amount, balance_remaining
# Without partial_auth (or false): DECLINED 51 Insufficient Funds. partial_auth must be a boolean (400);
# not supported with capture_mode preauth (400).
```

- Prepaid test card `4000 0000 0000 0606` has a fixed available balance of **25.00** (stateless: every
  transaction sees 25.00). It isn't in `GET /api/test-cards` (that list is pinned at six cards).
- 0100 DE4 = requested amount (DE55 `9F02` too). 0110 DE4 = **approved amount**, DE38, DE39 `10`,
  tag `8A` `3130`. The card accepts it (TC at 2nd GENERATE AC).
- Stored and listed at the approved amount, so refunds are capped at it and a reversal's 0400 carries it.
- Not modelled: the scheme field that flags terminal partial-approval support, and an original-amount
  DE54 in the 0110.

### Split Tender (orders)
```bash
POST /api/orders                 { "total_amount": 100.00, "currency": "USD" }       # 201 OPEN
POST /api/orders/{id}/tenders    { "tender_type": "card", "card_number": ..., "exp_date": ..., "cvv": ...,
                                   "amount": 60.00, "partial_auth": true, "entry_mode": ..., "fault": ... }
POST /api/orders/{id}/tenders    { "tender_type": "cash", "amount": 20.00 }
# 201: { tender, order, transaction (card: the full /process response) }
GET  /api/orders/{id}            # order, tenders, paid_amount, balance_due, change_due, refunded_amount
POST /api/orders/{id}/void       # 200: { order (VOIDED), reversals: [{ tender_id, transaction_id, iso8583 (0400) }] }
```

| Rule | Result |
|---|---|
| Card tender over the balance due | 422 `Tender exceeds balance due` (nothing sent to the host) |
| Declined / TERMINATED / reversed-by-fault card tender | recorded, pays nothing |
| Partial approval | pays the approved amount; the rest stays due |
| Cash over the balance | `change_due`; the order is PAID |
| Tender on a PAID order | 409; on a VOIDED order 422 |
| `capture_mode` other than sale, other currency | 400 |
| Void OPEN / PARTIALLY_PAID | 0400 for each approved card tender (its approved amount), cash `RETURNED`, order `VOIDED` |
| Void PAID | 422 `Order is paid; refund the tenders instead`; void twice 409 |
| Reverse / refund a tender of an unpaid order directly | 422 `Tender belongs to order …; void the order` |
| Tender of a PAID order | refund per card (existing refund endpoint); reversal 422 |

- Status flow: `OPEN` → `PARTIALLY_PAID` → `PAID`, or `VOIDED` before PAID.
- Card tenders are ordinary transactions (`description` `Order <id> tender <n>`), so they appear in
  `/history`, the APDU trace and the device log. Cash never creates a transaction or ISO message.
- Tenders, voids, refunds, reversals and captures share one lock, so concurrent tenders can't overpay.
- Not modelled: splitting pre-auth tabs (tip per card), splitting by seat or item, gift-card balance
  inquiry.

### Card Blocks (issuer card status)
```bash
POST /api/cards/blocks               { "transaction_id": "<a transaction the card made>", "reason": "...", "source": "..." }
POST /api/cards/blocks               { "card_number": "4242424242424242", "reason": "..." }     # either one, not both
# 201: { block_id, card_masked, card_brand, reason, source, active: true, created_at, ... }
POST /api/cards/blocks/{id}/release  { "released_by": "analyst-1" }    # 200; already released 409; unknown 404
GET  /api/cards/blocks?active=true   # masked cards only
```

- The next authorization on a blocked card is `DECLINED` **59** `Card blocked (suspected fraud)`: no DE38,
  DE39 `59`, tag `8A` `3539`, AAC at 2nd GENERATE AC. The response has the default keys (no extras).
- Decision order: exact-PAN decline rule → **block (59)** → expiry (54) → prepaid → approve.
- The simulator recognises a card by a **PAN token** (HMAC-SHA256 of the PAN, key `PAN_TOKEN_KEY`, a lab
  default otherwise), stored per transaction. The full PAN is still never stored or returned.
- Blocks live in memory like everything else: `POST /api/admin/reset` or a restart clears them.
- Refunds, reversals and captures of earlier approvals still work (they aren't new authorizations).
- In the lab, the risk service pushes every block (analyst, SOAP `BlockCard`, lost/stolen auto-block) and
  release here and records `issuer_sync` / `issuer_release` on its own block. BLOCKED_CARD_ACTIVITY stays
  as the detective control for a sync that failed.

### Batch Settlement (end-of-day close)
```bash
GET  /api/batches/open?merchant_id=M     # what would settle now: totals, items, held tabs / tenders
POST /api/batches/close  { "merchant_id": "M" }   # merchant_id optional (default: terminal profile's)
# 201: { batch_id, batch_no, status CLOSED, item_count, currency_totals, totals (per brand), held,
#        reconciliation: [{ currency, request (0500), response (0510) }], clearing_file: { file_id, record_count, hash_total, url } }
# 422 Nothing to settle
GET  /api/batches[?merchant_id=M]        # closed batches
GET  /api/batches/{id}                   # batch with its items
GET  /api/batches/{id}/clearing-file     # text/plain, POSSIM-CLR v1
```

| Settles (debit) | Settles (credit) | Held back | Never settles |
|---|---|---|---|
| `APPROVED` sales (DE39 00 or 10, at the approved amount); `CAPTURED` tabs (base + tip) | Every refund, in the batch open when it was made | `AUTHORIZED` tabs (until captured); card tenders of unpaid orders (until PAID) | Declines, `REVERSED`, `TERMINATED`, fault statuses, cash |

- **One batch per merchant**, numbered 1, 2, 3…; items are assigned only at close, so authorization
  never changes. `batch_items` has a unique key per item: nothing settles twice. Closes take the same
  lock as refunds, reversals, captures and tenders.
- **After a close:** reversing a settled sale → 422 `Transaction is settled (batch N); refund it instead`.
  A refund of it works and settles in the next batch as a credit.
- **Downstream (lab, event v3):** the producer publishes each closed batch to Kafka `pos.settlements`; Postgres
  keeps `settlement_batches` / `settlement_items`, and each settled transaction gets `batch_id`, `batch_no`,
  `settled_at` and `refunds_settled_amount`. `verify` scenario E reconciles the batch end to end.
- **0500 / 0510 per currency** (first messages with a **secondary bitmap**): DE11, 12, 13, 15 (settlement
  date), 41, 42, 50 (settlement currency), 74 / 86 credits (refunds) count / amount, 76 / 88 debits (sales)
  count / amount, 97 net (`C` = due to the merchant, `D` = owed by it). USD example: bitmap
  `803A000000C04000`, secondary `0050050080000000`. The 0510 echoes it with DE39 `00`. Every older message
  keeps its primary-only bitmap.
- **Clearing file** `POSSIM-CLR v1`, 120-character records: `H` header, `D` detail per item (DE2 truncated
  6/4, brand, currency, amount, D/C, auth code, DE37 retrieval ref, UTC time), `T` trailer per currency,
  `F` file trailer (record count, hash total). Real clearing records carry the full PAN; the simulator
  never stores it. Parser: `backend/clearing-file.js`.
- **Don't close `MERCHANT01` during a test run**: it settles every suite's sales, and their reversals then
  get 422. The specs, Newman and `verify` each close a merchant id of their own. `POST /api/admin/reset`
  clears batches.
- Not modelled: host-initiated cutover, batch upload (0320), out-of-balance handling (DE39 95), interchange
  and fees, funding.

### APDU Trace
```bash
GET /api/transactions/{id}/apdu-trace
# Response: { transaction_id, interface, scheme, aid, fault, outcome, summary { tvr, tsi, cvm_results,
#             cid_first, cid_final, explained }, steps [...], log [...], de55_check }
```
The trace simulates the card/terminal dialogue around the simulator's host decision: PSE and AID
selection, GPO, READ RECORD, DDA, CVM (No CVM under 50.00, else offline PIN), terminal risk
management (floor limit 0), 1st GENERATE AC (ARQC), the 0100/0110, EXTERNAL AUTHENTICATE and
2nd GENERATE AC (TC or AAC). Without a fault it never changes the result. The PAN is masked with
F nibbles and PIN blocks are never logged in clear. Cryptograms, ARPCs and SDAD are placeholders.
`de55_check` checks the 0100's DE55 against the tags commonly required for an online auth (all present
since B1). DE55 `95`/`9B` are the TVR/TSI at 1st GENERATE AC, so they match the trace; the trace's
final TSI adds issuer authentication (`F800`), and post-online TVR bits (e.g. issuer auth failed) appear only in the trace.

### Fault Injection (opt-in)
```bash
GET  /api/faults                                    # catalogue: name, stage, description, expected
POST /api/transactions/process  { ..., "fault": "host_timeout" }
# Extra keys on fault requests only: fault { name, applied, description, note }, apdu_trace,
# and reversal { reversal_id, reason, iso8583 (0400, DE90), iso8583_response (0410) } when the terminal must reverse.
```
| Fault | Result |
|---|---|
| `app_not_found` | SELECT 6A82, `TERMINATED`, no host messages (`iso8583` null) |
| `pin_try_limit` | VERIFY 6983, TVR byte 3, DE39 75 (only above the 50.00 No-CVM limit) |
| `malformed_tlv` | DE55 truncated by 2 bytes, DE39 30; `emv.tlv_hex` stays intact |
| `host_timeout` | no 0110, ARC Z3, AAC, `TIMEOUT_REVERSED` + 0400 |
| `issuer_91` / `issuer_96` | DE39 91 / 96, AAC |
| `issuer_auth_failed` | DE39 00, EXTERNAL AUTHENTICATE 6300, AAC, `DECLINED_BY_CARD` + 0400 |
| `card_removed` | DE39 00, no response to 2nd GENERATE AC, `CARD_REMOVED_REVERSED` + 0400 |

A fault that can't apply (PIN fault under 50.00, post-approval fault on a declined card) returns
`applied: false` with a note. Requests without `fault` return exactly the same response as before.

### EMV Decoder
```bash
POST /api/tools/emv-decode   { tvr, tsi, cvm_results, cid, sw, cvm_list, tlv_hex, de55, log }   # any subset

node tools/emv-decode.js tvr 0000208040
node tools/emv-decode.js tlv 770F9F2701409F360200019F3403410302
node tools/emv-decode.js de55 <hex>
node tools/emv-decode.js log customer-logcat.txt        # finds non-9000 SWs, missing responses, TVR bits
node tools/emv-decode.js trace <transaction_id> --save trace.log
node tools/emv-decode.js iso <hex>                       # unpack a binary ISO 8583 message (POSSIM-BIN v1)
```

### Binary ISO 8583 Packing (POSSIM-BIN v1)
```bash
GET  /api/transactions/{id}/iso8583/packed   # every stored message: 0100, 0110, 0220/0230, 0200/0210s, 0400/0410
GET  /api/batches/{id}/iso8583/packed        # 0500/0510 per currency (secondary bitmap)
# each: { role, mti, length, header_hex, packed_hex, layout: [{ de, format, offset, prefix_hex, value_hex, bytes }] }
POST /api/tools/iso8583/unpack  { "hex": "00BD0100...", "header": true }   # header optional: detected
# 200: { mti, bitmap, secondary_bitmap, fields, length, layout } | 400: { error, de, offset }
```
| Element | Packing |
|---|---|
| Length header | 2 bytes binary, big-endian (message length without the header) |
| MTI, fixed n (DE3 4 11 12 13 15 22 49 50 74 76 86 88 90) | BCD; odd lengths left-padded `0` (DE22 `051` → `00 51`) |
| Bitmaps | 8 bytes binary each; secondary only when bit 1 is set (0400/0410 for DE90, 0500/0510) |
| DE2 n..19 LLVAR | 1-byte BCD digit count + BCD; masked digits → `F` nibbles; odd counts right-padded `F` |
| DE37 38 39 41 42 | ASCII (DE39 is an2: the ARC `Z3` isn't numeric) |
| DE54 ans..120 / DE55 b..255 | LLLVAR: 2-byte BCD length + ASCII / raw TLV bytes |
| DE97 x+n16 | `C`/`D` in ASCII + n16 BCD |

- Computed on request from the stored messages. Nothing new is stored, and `hex_message` (ASCII hex,
  no length prefixes) is unchanged.
- PCI: DE2 is stored truncated, so the packed DE2 is `16 411111FFFFFF1111`. A full PAN never appears.
- A simulator profile modelled on the ISO 8583:1987 binary layout, not a network specification.

### Entry Modes (opt-in)
```bash
POST /api/transactions/process  { ..., "entry_mode": "contactless" }   # chip | contactless | swipe | fallback
```
| `entry_mode` | DE22 | DE55 | Trace |
|---|---|---|---|
| (none) | not sent | as before | contact |
| `chip` | `051` | + `9F39` `05` | contact |
| `contactless` | `071` | + `9F39` `07`, `9F66` TTQ `36004000`; TSI `0000` | contactless: PPSE, GPO (ARQC in the response), READ RECORD, fDDA, CVM limit, online; no 2nd GENERATE AC |
| `fallback` | `801` | none (`emv` null, DE55 removed from 0100/0110) | 3 failed ICC power-ons, then swipe |
| `swipe` | — | — | chip card swiped → `TERMINATED`, `ERR_CHIP_CARD_SWIPED` |

Responses to requests with `entry_mode` echo it, and add `apdu_trace` / `device_log` links.
Contactless kernel by scheme: Visa C-3, Mastercard C-2, Amex C-4, Discover C-6. Above the
contactless CVM limit (default 100.00) the trace records online PIN (TVR byte 3 bit 3, CVMR `420300`).

### Terminal Profile
```bash
GET    /api/terminal/config        # { config, defaults, terminal_errors }
PUT    /api/terminal/config        # partial update, validated all-or-nothing (400 + details)
DELETE /api/terminal/config        # restore defaults (POST /api/admin/reset does too)
```
Defaults equal the old constants (`TERM0001`, `MERCHANT01`, `0840`, the 4 AIDs, CAPK `09`, floor 0).
Support scenarios: remove an AID → `TERMINATED` `ERR_AID_NOT_SUPPORTED`; remove CAPK `09` → DDA/fDDA
failed in TVR (still approved); `contactless_transaction_limit_minor` → `ERR_CTLS_LIMIT_EXCEEDED`;
`contactless_cvm_limit_minor` → online PIN; `floor_limit_minor` above the amount → TVR byte 4 clear.
The profile is global server state: tests that change it restore it in `afterEach`.

### Device Log
```bash
GET /api/transactions/{id}/device-log              # text/plain, logcat threadtime
GET /api/transactions/{id}/device-log?format=json  # { transaction_id, lines }
```
Tags: `SystemInfo`, `TermConfig`, `CardReader`, `EmvKernel`, `PinPad`, `Comm`; applied faults end
with `E EmvKernel: SDK error ERR_*`. APDU lines keep `C-APDU` / `R-APDU`, so
`node tools/emv-decode.js log device.log` decodes it.

### Pinning the Clock (`SIM_NOW`)
Expiry checks (DE14 / `exp_date`) use the current UTC month. Set `SIM_NOW` before starting the
backend to pin "now" to any Date-parsable value; invalid values are ignored.
```powershell
$env:SIM_NOW = '2028-12-31T23:59:59Z'; node server.js   # logs "SIM_NOW set: ..."
Remove-Item Env:SIM_NOW                                  # back to the real clock
```
The test suites assume `SIM_NOW` is unset.

### Test-Card Expiry (`TEST_EXP`)
The test cards' expiry is one rule (`backend/test-expiry.js`): **December of the current UTC year + 2**
(`12/28` during 2026, `12/29` during 2027, …), so they never expire under the suites. Set
`TEST_EXP=MM/YY` to pin it instead (set it for the backend **and** the test run, or for neither;
`test-expiry.spec.js` checks they agree). The backend banner logs the value and its source;
`GET /api/health` returns it as `test_card_exp` and `GET /api/test-cards` uses it.
- Playwright reads it from `tests/support/cards.js` (`TEST_EXP`, same module).
- Newman's `0 Setup → Health` copies `test_card_exp` into `{{exp_date}}`.
- The lab (`traffic`, `verify`, `fraud-scenarios`) and the Java tests (`Api.testExp()`) read it from
  `/health` at start; there is no fallback, so an old simulator fails loudly.
- The rule uses the real clock, not `SIM_NOW`: `SIM_NOW=2099-01-01T00:00:00Z` still expires every
  test card (the Jenkins red build and the A6 triage drill).

### Get Transaction EMV Data
```bash
GET /api/transactions/{id}/emv
# Response: { transaction_id, emv: { tags, tlv_hex } }
```

### Get Transaction ISO 8583 Data
```bash
GET /api/transactions/{id}/iso8583
# Response: { transaction_id, iso8583: { mti, fields, hex_message } }
```

### Full Endpoint List
```bash
# Reference Data
GET  /api/emv-tags                          # 28 EMV tags
GET  /api/iso8583-fields                    # 26 ISO 8583 fields
GET  /api/test-cards                        # Test card definitions

# Transaction Processing
POST /api/transactions/process               # Process payment
GET  /api/transactions/history               # Transaction list
GET  /api/transactions/:id                   # Transaction details
GET  /api/transactions/:id/emv                # EMV tag data
GET  /api/transactions/:id/iso8583           # ISO 8583 data
GET  /api/transactions/:id/iso8583/packed    # Every message of it, binary packed (POSSIM-BIN v1)
POST /api/transactions/:id/refund            # Refund (full or partial)
GET  /api/transactions/:id/refunds           # Refunds recorded + remaining amount
POST /api/transactions/:id/reversal          # Reverse an APPROVED auth with no refunds, or void an AUTHORIZED tab (0400)
POST /api/transactions/:id/capture           # Capture a pre-auth with optional tip (0220/0230)
GET  /api/transactions/:id/capture           # Stored capture
POST /api/transactions/:id/incremental       # Raise an open tab's hold (incremental 0100/0110)
GET  /api/transactions/:id/incrementals      # Incremental authorizations of a tab
GET  /api/transactions/:id/apdu-trace        # Card/terminal APDU trace, TVR/TSI/CVM/CID explained
GET  /api/transactions/:id/device-log        # Trace as a logcat (threadtime) device log
GET  /api/field55/inspect?scheme=visa        # Sample DE55 / ISO message, no transaction

# Card blocks (issuer card status)
POST /api/cards/blocks                       # Block a card {transaction_id | card_number, reason}: next auth declines 59
POST /api/cards/blocks/:id/release           # Release a block
GET  /api/cards/blocks                       # Blocks (masked cards; ?active=true|false)

# Batch settlement
GET  /api/batches/open?merchant_id=          # What would settle now
POST /api/batches/close                      # Close the batch {merchant_id?}: totals, 0500/0510, clearing file
GET  /api/batches                            # Closed batches (?merchant_id=)
GET  /api/batches/:id                        # Batch with items
GET  /api/batches/:id/clearing-file          # Clearing file (POSSIM-CLR v1)
GET  /api/batches/:id/iso8583/packed         # 0500/0510, binary packed

# Support tools
GET  /api/faults                             # Fault catalogue (opt-in "fault" on /process)
POST /api/tools/emv-decode                   # Decode TVR/TSI/CVM/CID/SW/TLV/DE55/APDU log
POST /api/tools/iso8583/unpack               # Unpack a binary ISO 8583 message (POSSIM-BIN v1)
GET  /api/terminal/config                    # Terminal profile; PUT updates, DELETE restores defaults

# Utilities
GET  /api/health                             # Health check
POST /api/admin/reset                        # Reset database
```

## 💳 Test Cards

| Card | Status | Use Case |
|------|--------|----------|
| 4111 1111 1111 1111 | ✓ Approved | Standard VISA |
| 5555 5555 5555 4444 | ✓ Approved | MasterCard |
| 3782 822463 10005 | ✓ Approved | American Express |
| 6011 1111 1111 1117 | ✓ Approved | Discover |
| 4000 0000 0000 0002 | ✗ Declined | Insufficient Funds |
| 4000 0000 0000 9987 | ✗ Declined | Lost Card |
| 4000 0000 0000 0010 | ✗ Declined | Expired Card |
| 5105 1051 0510 5100 | ✗ Declined | Generic Decline |
| 4000 0000 0000 0606 | ◐ Partial | Prepaid, balance 25.00: over it, 51, or DE39 10 with `partial_auth` (not in `/test-cards`) |

## 🧪 Running Tests

### Install Test Dependencies
```bash
cd tests
npm install
```

### Run All Tests
```bash
npm test
```

### Run Tests with Browser Visible
```bash
npm run test:headed
```

### Run Specific Test
```bash
npm test -- --grep "EMV Tags"
```

### Debug Tests
```bash
npm run test:debug
```

### View Test Report
```bash
npx playwright show-report
```

## 🔍 EMV Tags Reference

| Tag | Name | Category | Length |
|-----|------|----------|--------|
| 9F06 | Application Dedicated File (AID) | Application | Variable |
| 9F26 | Cryptogram | Cryptography | 8 bytes |
| 95 | Terminal Verification Results (TVR) | Security | 5 bytes |
| 9B | Transaction Status Information (TSI) | Security | 2 bytes |
| 9F27 | Cryptogram Information Data | Cryptography | 1 byte |
| ... | ... | ... | ... |

**28 tags in the dictionary; 18 are emitted in DE55 (plus 9F39 / 9F66 with `entry_mode`), plus 8A once the decision is set. Values are simulated: the cryptogram and unpredictable number are fixed samples.**

## 📊 ISO 8583 Fields Reference

| Field | Name | Type | Length | Category |
|-------|------|------|--------|----------|
| 0 | Message Type Indicator (MTI) | numeric | 4 | Control |
| 2 | Primary Account Number (PAN) | numeric | 19 | Card |
| 4 | Amount, Transaction | numeric | 12 | Transaction |
| 11 | System Trace Audit Number (STAN) | numeric | 6 | Transaction |
| 39 | Response Code | numeric | 2 | Response |
| ... | ... | ... | ... | ... |

**26 fields in the reference dictionary. The 0100 message sets DE2 (truncated), 3, 4, 11, 12, 13, 39, 41, 42, 49 and 55 (bitmap `7038000002C08200`). Defects are tracked in the [defect log](lab/java-tests/DEFECTS.md).**

## 🔐 Compliance & Security

- ✅ **Luhn Algorithm** - Card number validation
- ✅ **TLV Format** - Tag-Length-Value encoding and decoding for DE55
- ✅ **Hex Output** - EMV TLV and ISO 8583 message shown in hex
- ℹ️ **Simulator only** - Not EMV- or network-certified; cryptograms are not real. STAN is sequential per backend process and wraps after 999999
- ✅ **PCI** - Test cards only; the PAN is truncated to first 6 / last 4 in DE2, `hex_message` and storage ([DEF-003](lab/java-tests/DEFECTS.md), fixed)

## 🛠️ Troubleshooting

### Backend Won't Start
```bash
# Check if port 3001 is in use
netstat -ano | findstr :3001

# If port is blocked, change PORT:
PORT=3002 npm start
```

### Frontend Can't Connect to Backend
```bash
# Verify backend is running
curl http://localhost:3001/api/health

# Check CORS is enabled (it is by default)
```

### Tests Won't Run
```bash
# Install Playwright browsers
cd tests
npx playwright install

# Try running tests again
npm test
```

### Database Locked Error
- The in-memory database is single-process
- Close other instances and restart backend

## 📚 Documentation

| Document | Purpose | Time |
|----------|---------|------|
| [README.md](README.md) | Overview & quick start | 5 min |
| [INSTALL.md](INSTALL.md) | Installation | 5 min |
| [SETUP_GUIDE.md](SETUP_GUIDE.md) | Detailed setup guide | 10 min |
| [ARCHITECTURE.txt](ARCHITECTURE.txt) | Architecture notes | 10 min |
| [lab/README.md](lab/README.md) | QA lab: pipeline, fraud module, exercises | 15 min |
| [lab/java-tests/DEFECTS.md](lab/java-tests/DEFECTS.md) | Defect log | 10 min |

## 🚀 Next Steps

### For QA/Testing
1. Review test cases in `tests/emv-iso8583.spec.js`
2. Run full test suite: `npm test`
3. Add custom decline rules to `backend/server.js`
4. Create test scenarios for edge cases

### For Development
1. Modify EMV tags in `backend/emv-iso8583.js`
2. Add new ISO 8583 fields
3. Extend API endpoints in `backend/server.js`
4. Enhance frontend UI in `frontend/index.html`

### For Integration
1. Export database transactions via API
2. Integrate with your payment gateway
3. Customize decline rules based on business logic
4. Add additional security validations

## 📞 Support

- Check the documentation listed above
- Review test cases for usage examples
- Verify backend is running on port 3001
- Check browser console for errors

## 📝 License

Test/Development Use Only - Do not use with real card data

---

**Version:** 1.0.0  
**Last Updated:** 2026-12-12  
**Status:** Test/development tool. See the [defect log](lab/java-tests/DEFECTS.md)
