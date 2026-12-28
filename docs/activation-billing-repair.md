# Missing activation billing rates

The December 15, 2026 read-only NAS audit found 865 active, visible customers
with an activation date and positive profile fee but no customer_rate_history
rows. This count is a dated observation, not a current invariant.

## Cause and prevention

Application activation inserted customers.monthly_fee but omitted the initial
customer_rate_history row. Monthly charge generation requires a matching
effective-dated rate through an inner lateral join. Missing rates silently
exclude an account. Without charges, there is no outstanding due/grace date
for the five-day reminder scheduler. Earlier migration seeds populated existing
accounts once; they did not maintain rates for subsequent activations.

Package changes append rates, explaining why Gracie Reid acquired a rate on
November 20 and received a December 6 reminder. Tionne Wynter's first rate was
added December 14. An upgrade does not reconstruct the missing initial rate.

The activation route now inserts the confirmed profile fee and package with the
stored activation date, employee ID, and activation source key in the same
transaction as the new customer. A failure rolls back activation. Linking an
existing customer does not create or overwrite rates. This fix needs deployment;
it does not repair existing accounts or change charge timing.

## Existing-account repair procedure

1. Back up production and export the read-only inventory in
   database/queries/missing_activation_billing_rates.sql. Review later-starting
   first rates as well as completely missing histories. A late first rate can
   have legitimate explanations; the inventory is a review list.
2. Confirm the original activation fee/package from the application and audit
   history. Preserve subsequent upgrades at their actual effective dates. Do not
   backdate today's upgraded price over the entire missing period.
3. Agree each account's paid-through position or a documented forward-only
   billing start. Reconcile monthly receipts, voids, and credit-removal
   adjustments. Missing charges caused payments to appear as credits, and staff
   removed some of those credits. Simply adding historic charges can therefore
   overstate debt. Do not delete receipts or silently reset balances.
4. Prepare explicit, idempotent per-account rate and reconciliation entries in
   a disposable database restored from the backup. Preview before/after balances,
   due dates, grace dates, reminder eligibility, and disconnection eligibility.
   Inspect database triggers and all callers of charge generation before applying
   rate backfills: profile views may generate historical charges immediately.
5. Review the concrete financial changes before applying them to production.
   Coordinate reminder and disconnection automation during the repair. Do not
   invoke charge-generation functions on production merely to preview results.
6. Verify repaired rates, balances, and dates. The global generator's date
   watermark means adding old rates alone does not guarantee historic charges
   will be generated. Use an explicit tested repair rather than resetting the
   global watermark. Reminders target exactly day five; missed past windows do
   not automatically catch up. Any catch-up message needs accurate current dates
   and a separate decision, rather than reusing an expired five-day warning.
7. Fill missing email addresses (both Owen Ebanks accounts lacked one in the
   audit), then monitor the inventory and daily reminder outcomes.

Validation: server/test/activationBilling.test.ts covers new and additional
service accounts, explicit/default dates and custom fees, transaction rollback
when the rate insert fails, and linking an existing customer without rate edits.

## Repair policy confirmed December 18, 2026

The first production batch repaired 896 accounts. Its 208 protective repair
holds were subsequently released at the user's explicit request. Outstanding
balances were preserved. Do not create new repair holds: repaired accounts must
follow the normal reminder and disconnection rules, retaining any unrelated
pre-existing holds. Audit rows preserve both the repair and hold releases.

Only reminders still on the exact day-five window may be added to an existing
daily run after repair. Do not send a five-days-remaining message for an expired
grace period. Daily disconnection runs retain their scheduling, mapping checks,
caps, and calendar restrictions; a repair must not bypass those controls.
