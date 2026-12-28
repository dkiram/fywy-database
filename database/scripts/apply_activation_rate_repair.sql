-- Run only via a reviewed manifest that opens a transaction and creates the
-- temporary repair_input and repair_expected_fingerprints tables. The wrapper
-- must verify fingerprints under the locks below before invoking this file.
-- Source keys prevent duplicate financial entries. Existing entries are retained.
\set ON_ERROR_STOP on

CREATE TEMP TABLE repair_old_ledger AS
SELECT l.* FROM public.account_ledger_entries l JOIN repair_input USING(customer_id);
CREATE TEMP TABLE repair_old_payments AS
SELECT p.* FROM public.payments p JOIN repair_input USING(customer_id);
CREATE TEMP TABLE repair_old_rates AS
SELECT r.* FROM public.customer_rate_history r JOIN repair_input USING(customer_id);
CREATE TEMP TABLE repair_old_watermark AS SELECT * FROM public.billing_generation_state;
CREATE TEMP TABLE repair_old_billing AS
SELECT b.* FROM public.customer_billing_status b JOIN repair_input USING(customer_id);

DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM repair_input p JOIN repair_old_billing b USING(customer_id)
   WHERE b.balance<>p.before_balance) THEN RAISE EXCEPTION 'Before balance changed'; END IF;
 IF EXISTS(SELECT 1 FROM public.audit_logs WHERE source_key IN
   (SELECT 'activation-rate-repair-20261218:'||customer_id FROM repair_input)) THEN
   RAISE EXCEPTION 'This repair batch was already applied'; END IF;
 IF EXISTS(SELECT 1 FROM public.customer_rate_history r JOIN repair_input p USING(customer_id)
   WHERE r.effective_date<=p.activation_date) THEN RAISE EXCEPTION 'Initial rate already exists'; END IF;
END $$;

-- User policy confirmed 2026-12-18: do not add repair-related holds.
-- Preserve pre-existing holds and let corrected balances follow the normal
-- reminder and disconnection rules. Never rerun an already audited batch.

INSERT INTO public.customer_rate_history (
 customer_id,package_id,monthly_fee,effective_date,reason,is_legacy_estimate,source_key
)
SELECT customer_id,initial_package,initial_fee,activation_date,
 'Initial activation rate recovered from serviced application #'||application_id||'; user-authorized billing repair 2026-12-18',
 FALSE,'activation-rate-repair:'||customer_id
FROM repair_input ON CONFLICT(source_key) DO NOTHING;

INSERT INTO public.account_ledger_entries (
 customer_id,entry_type,amount,effective_date,due_date,grace_end_date,
 description,customer_rate_history_id,is_verified,source_key,reason
)
SELECT p.customer_id,'monthly_charge',r.monthly_fee,d.due_date,d.due_date,d.due_date+10,
 'Recovered monthly service charge after missing activation rate',r.customer_rate_history_id,TRUE,
 'monthly-charge:'||p.customer_id||':'||d.due_date,
 'User-authorized billing repair 2026-12-18; original activation rate and subsequent rate changes retained.'
FROM repair_input p
CROSS JOIN LATERAL generate_series(date_trunc('month',p.activation_date),date_trunc('month',p.as_of_date),INTERVAL '1 month') m
CROSS JOIN LATERAL (SELECT public.spcl_anniversary_date(p.activation_date,m::date) AS due_date) d
JOIN LATERAL (SELECT * FROM public.customer_rate_history r WHERE r.customer_id=p.customer_id AND r.effective_date<=d.due_date ORDER BY r.effective_date DESC,r.customer_rate_history_id DESC LIMIT 1) r ON TRUE
WHERE d.due_date>p.activation_date AND d.due_date<=p.as_of_date
AND r.monthly_fee>0 AND public.spcl_customer_service_active_on(p.customer_id,d.due_date)
ON CONFLICT(source_key) DO NOTHING;

INSERT INTO public.account_ledger_entries (
 customer_id,entry_type,amount,effective_date,description,reason,is_verified,source_key
)
SELECT l.customer_id,'adjustment',-l.amount,p.as_of_date,
 'Offset credit removal #'||l.account_ledger_entry_id||' during activation billing repair',
 'User-authorized repair 2026-12-18: restore receipt credit removed while monthly charges were missing. Original adjustment preserved.',
 TRUE,'activation-rate-repair-offset:'||l.account_ledger_entry_id
FROM repair_old_ledger l JOIN repair_input p USING(customer_id)
WHERE l.entry_type='adjustment' AND l.description='Account credit removal' AND l.amount>0
ON CONFLICT(source_key) DO NOTHING;

CREATE TEMP TABLE repair_actual AS
SELECT p.customer_id,b.balance,b.oldest_unpaid_due_date,b.grace_end_date,b.is_on_hold,b.eligible_for_disconnection,
 COALESCE((SELECT sum(l.amount) FROM public.account_ledger_entries l WHERE l.customer_id=p.customer_id AND l.entry_type='monthly_charge'
 AND NOT EXISTS(SELECT 1 FROM repair_old_ledger old WHERE old.account_ledger_entry_id=l.account_ledger_entry_id)),0) AS added_charges,
 COALESCE((SELECT -sum(l.amount) FROM public.account_ledger_entries l WHERE l.customer_id=p.customer_id AND l.source_key LIKE 'activation-rate-repair-offset:%'),0) AS credit_restored
FROM repair_input p JOIN public.customer_billing_status b USING(customer_id);

DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM repair_input p JOIN repair_actual a USING(customer_id)
 WHERE a.balance<>p.proposed_balance OR a.added_charges<>p.added_charges OR a.credit_restored<>p.proposed_credit_restored
 OR a.oldest_unpaid_due_date IS DISTINCT FROM p.proposed_due_date
 OR a.grace_end_date IS DISTINCT FROM p.proposed_grace_end) THEN
 RAISE EXCEPTION 'Actual financial results do not match approved preview'; END IF;
 IF EXISTS((SELECT * FROM repair_old_watermark EXCEPT SELECT * FROM public.billing_generation_state)
 UNION ALL (SELECT * FROM public.billing_generation_state EXCEPT SELECT * FROM repair_old_watermark)) THEN
 RAISE EXCEPTION 'Global billing watermark changed'; END IF;
 IF EXISTS(SELECT 1 FROM repair_old_ledger old LEFT JOIN public.account_ledger_entries live USING(account_ledger_entry_id) WHERE to_jsonb(old) IS DISTINCT FROM to_jsonb(live)) THEN
 RAISE EXCEPTION 'Existing ledger entry changed'; END IF;
 IF EXISTS(SELECT 1 FROM repair_old_payments old LEFT JOIN public.payments live USING(payment_id) WHERE to_jsonb(old) IS DISTINCT FROM to_jsonb(live)) THEN
 RAISE EXCEPTION 'Existing payment changed'; END IF;
 IF EXISTS(SELECT 1 FROM repair_old_rates old LEFT JOIN public.customer_rate_history live USING(customer_rate_history_id) WHERE to_jsonb(old) IS DISTINCT FROM to_jsonb(live)) THEN
 RAISE EXCEPTION 'Existing rate changed'; END IF;
END $$;

INSERT INTO public.audit_logs(actor_name,action,entity_type,entity_id,field_name,old_value,new_value,reason,source_key,occurred_at)
SELECT 'SPCL billing repair (user-authorized)', 'Repaired missing activation billing rate', 'customer', p.customer_id::text,
 'billing_repair',to_jsonb(b)::text,
 jsonb_build_object('balance',a.balance,'due_date',a.oldest_unpaid_due_date,'grace_end_date',a.grace_end_date,
 'added_charges',a.added_charges,'credit_restored',a.credit_restored,'initial_rate',p.initial_fee,
 'application_id',p.application_id,'review_hold',a.is_on_hold)::text,
 'Approved by user in repair session 2026-12-18. Preserved receipts, prior entries and upgrades; normal reminder and disconnection rules apply without new repair holds.',
 'activation-rate-repair-20261218:'||p.customer_id,CURRENT_TIMESTAMP
FROM repair_input p JOIN repair_actual a USING(customer_id) JOIN repair_old_billing b USING(customer_id);

SELECT count(*) AS repaired_accounts,sum(added_charges) AS added_charges,sum(credit_restored) AS restored_credit,
count(*) FILTER(WHERE balance>0) AS positive_balances,
count(*) FILTER(WHERE eligible_for_disconnection) AS eligible_for_disconnection
FROM repair_actual;
-- Caller commits only after the assertions above pass.
