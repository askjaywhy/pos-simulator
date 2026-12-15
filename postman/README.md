# Postman / Newman API suite

Black-box API tests for the simulator backend (`:3001`). Same endpoints as the Playwright API specs, written the way a Postman user would: chained requests, collection variables, data-driven runs, headless Newman.

| File | What it is |
|---|---|
| `POS-Simulator.postman_collection.json` | The collection (Postman v2.1) |
| `POS-local.postman_environment.json` | `baseUrl` = `http://localhost:3001/api`, test expiry/CVV, single-run defaults |
| `cards.csv` | 8 test cards with amount and expected DE39 |
| `results/` | Newman JUnit output (git-ignored) |

## Folders

| Folder | Runs | Covers |
|---|---|---|
| 0 Setup | every iteration | health; `DELETE /terminal/config` (start from the default profile) |
| 1 Sale flow (data-driven) | once per CSV row | 0100/0110: DE39, status, auth code, DE4 n12, DE2 6/4, DE38 approvals only, 0110 echo, DE55 `8A`, DE41; stored bitmaps; full refund (0200, DE3, DE4, DE37) or 422 on a decline; refund totals |
| 1b Card matrix (no data file) | only when there's no data file | the same 8 cards as `cards.csv`, each as its own authorize + refund (or 422) pair, so the Postman app's free Runner covers every card without Iteration data / datasets. Skipped under Newman with `-d cards.csv`; keep it in step with the CSV |
| 2 Lifecycle | first iteration only | partial refund, refund cap 409, reversal blocked after refund 409, full refund, 0400 reversal (DE3, DE4, DE37), refund/reverse after reversal 422, unknown id 404 |
| 4 Restaurant tab (pre-auth + tip) | first iteration only | open a $50 tab (`capture_mode` preauth → AUTHORIZED), refund before capture 422, tip over 20% 422, capture with $8.50 tip (0220 bitmap/DE4/DE37/DE38/DE54, 0230), capture twice 409, reversal after capture 422, refund the captured total; void a second tab (0400), capture a voided tab 422, unknown `capture_mode` 400. Assumes `TIP_TOLERANCE_PCT` 20 |
| 4b Incremental auth (open tab) | first iteration only | open a $40 tab; increment $15 → 0100 (DE4 `000000001500`, DE38 = the tab's auth code, bitmap `703800000CC08000`, no DE55 / DE22) and 0110 DE39 `00` with a new DE38, total 55; capture $50 + $10 tip accepted on the new total (over the original $48 limit); list incrementals; increment the captured tab → 422 |
| 5 Split tender + partial approval | first iteration only | prepaid `4000000000000606` (balance 25.00): $40 without `partial_auth` → 51, with it → APPROVED DE39 `10` (0100 DE4 requested, 0110 DE4 approved); a $100 order: prepaid partial 25.00, NSF decline (balance unchanged), card over balance 422, Visa $60, direct reversal of a tender 422, cash $20 with $5 change → PAID, void a PAID order 422; a second order partly paid then voided (one 0400) |
| 6 Card blocks (C1) | first iteration only | Visa `4242424242424242`: sale 00; block it by `transaction_id` → 201 (masked card, no token, no PAN); sale → DECLINED 59 (DE39 `59`, no DE38, `8A` `3539`); block again 409; release 200; sale 00; release again 409 |
| 7 Batch close + settlement | first iteration only | its own merchant (`NEWMAN-<time>`): Visa 50 (refund 5), MC 20, Discover 9 reversed; preview (3 items, net 65.00); close → batch 1, 0500 bitmap `803A000000C04000` + secondary `0050050080000000`, DE97 `C…6500`, 0510 DE39 00; clearing file (120-char records, `HDDDTF`, hash total 7500); reversal of the settled sale 422; refund 1.00 → batch 2, DE97 `D…100`; close again 422 |
| 8 Binary packing (POSSIM-BIN v1) | first iteration only | chip sale; `GET /transactions/:id/iso8583/packed` → 0100/0110, length header = byte count, `0100` + bitmap `7038040002C08200` as raw bytes, DE2 `16` + `411111FFFFFF1111` (masked digits as F nibbles), DE4 BCD, DE22 `0051`, DE55 LLLVAR prefix = byte count; unpack the 0100 → DE2 truncated, DE4, DE22 back; truncated message → 400 naming DE2 at offset 11 |
| 8b Original data + host responses (DE90, 0410, 0210) | first iteration only | sale reversed: 0400 DE90 = `0100` + the sale's DE11 + DE13 DE12 + 22 zeros, bitmap `F038000008C08000` + secondary `0000004000000000`, 0410 echoes DE11 and DE90 with DE39 `00`; second sale refunded 4.25: 0200 without DE90 (bitmap `7038000008C08000`), 0210 echoes DE4 and DE37 with a 6-char DE38 and DE39 `00` |
| 3 Negatives | first iteration only | missing fields, amount 0 / -5 / 0.001, Luhn, expiry month and format, JPY, unknown fault, unknown entry_mode, invalid terminal-config PUT (all-or-nothing), unknown id |
| 9 Teardown | every iteration | `DELETE /terminal/config` |

Every request also checks: response under 2 s, and no full test PAN anywhere in the body (DEF-003).

## Run

```powershell
cd tests
npm run test:newman        # 8 iterations, 138 requests, 682 assertions, exit 0 (card matrix skipped)
```

In the Postman app: Import the collection and environment, select **POS local**, then **Run** with **Iteration data = None** and **Iterations = 1**. The card matrix folder covers all 8 cards (105 requests, 530 assertions in all). Datasets / Iteration data need a paid Postman plan; Newman with `cards.csv` is free and is what CI and Jenkins run.

## Rules

- Never leaves the terminal profile changed (Setup and Teardown both restore it), so `test:ready` and `SimulatorApiTest` are unaffected.
- No faults and no `entry_mode` fallback/swipe: their statuses would reach the lab producer.
- `SIM_NOW` must be unset. Pinning it to 2099 makes every approval fail with DE39 54 (that's the deliberate red build in the Jenkinsfile).
- `{{exp_date}}` is set by `0 Setup → Health` from the simulator's `test_card_exp` (TEST_EXP rule); the `12/28` in `POS-local.postman_environment.json` is only a fallback.
