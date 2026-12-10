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
| 3 Negatives | first iteration only | missing fields, amount 0 / -5 / 0.001, Luhn, expiry month and format, JPY, unknown fault, unknown entry_mode, invalid terminal-config PUT (all-or-nothing), unknown id |
| 9 Teardown | every iteration | `DELETE /terminal/config` |

Every request also checks: response under 2 s, and no full test PAN anywhere in the body (DEF-003).

## Run

```powershell
cd tests
npm run test:newman        # 8 iterations, 93 requests, 495 assertions, exit 0 (card matrix skipped)
```

In the Postman app: Import the collection and environment, select **POS local**, then **Run** with **Iteration data = None** and **Iterations = 1**. The card matrix folder covers all 8 cards (60 requests, 357 assertions in all). Datasets / Iteration data need a paid Postman plan; Newman with `cards.csv` is free and is what CI and Jenkins run.

## Rules

- Never leaves the terminal profile changed (Setup and Teardown both restore it), so `test:ready` and `SimulatorApiTest` are unaffected.
- No faults and no `entry_mode` fallback/swipe: their statuses would reach the lab producer.
- `SIM_NOW` must be unset. Pinning it past 12/28 makes every approval fail with DE39 54 (that's the deliberate red build in the Jenkinsfile).
