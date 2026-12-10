# Selling plan Saturday anchor — PROD sync procedure (Phase 18)

Code local adds `anchors: [{ type: WEEKDAY, day: 6 }]` to V1/V2 plan inputs.
Automatic contract A3 runs on first-order / resume billing alignment.

## Important — do not execute without authorization

- **Existing Shopify selling plans are not updated by V2** — V2 only
  `sellingPlansToCreate` when no group exists. Updating PROD plans requires
  V1 `sellingPlansToUpdate` path or a one-off Admin mutation, under explicit
  authorization.
- **Existing contracts keep their own `billingPolicy` snapshot** — plan edits
  do not backfill anchors; contract-level A3
  (`ensureSaturdayBillingAnchorOnContract`) remains required for legacy
  contracts without anchor.
- New checkouts after a plan update inherit the anchor; first-order A3 stays
  idempotent (`already_aligned`).

## Separate PROD sync checklist (authorization required)

1. Snapshot current selling plan groups (v1 + v2) — billingPolicy.anchors.
2. Dry-run V1 update payload with `anchors: [{ type: WEEKDAY, day: 6 }]`,
   WEEK × 1, no price/discount changes.
3. Apply on a single test plan first if available; else staging mirror.
4. Verify: new checkout creates contract with Saturday anchor.
5. Verify: first box paid at checkout; first delivery weeks later; first
   renewal only after first delivery (P0-1 / métier NBD).
6. Verify: existing ACTIVE contracts unchanged by plan edit.
7. Only then roll remaining plans.

## Holds (Phase 17 cleared)

`SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS` must remain `[]`.
Rania (`27190526280`) and Abdou (`27247182152`) must **not** be reintroduced.
Automatic A3 still skips any future held id (`skipped_incident_hold`).
