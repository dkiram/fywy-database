-- SCRATCH DATABASE ONLY. Never run against production.
-- Requires repair.candidates from the read-only audit of a restored backup.
-- Produces a hypothetical reconstruction, not an approved debt assessment.
\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database() NOT LIKE 'spcl_rate_repair_%' THEN
    RAISE EXCEPTION 'Run only in the isolated spcl_rate_repair_* database';
  END IF;
END $$;

CREATE TABLE repair.plan AS
SELECT c.customer_id, c.name, c.activation_date, c.package_id AS current_package,
       c.monthly_fee AS current_fee, a.application_id, a.monthly_fee AS initial_fee,
       a.package_id AS initial_package, DATE '2026-12-18' AS as_of_date,
       ARRAY_REMOVE(ARRAY[
         CASE WHEN c.status <> 'active' THEN 'Not currently active' END,
         CASE WHEN a.application_id IS NULL THEN 'No serviced application' END,
         CASE WHEN (SELECT count(*) FROM applications x WHERE x.customer_id=c.customer_id AND x.status='serviced')<>1 THEN 'Ambiguous application match' END,
         CASE WHEN a.monthly_fee IS NULL OR a.monthly_fee<=0 THEN 'Original rate missing or zero' END,
         CASE WHEN a.legacy_source IS NOT NULL THEN 'Imported application needs review' END,
         CASE WHEN a.activation_date IS DISTINCT FROM c.activation_date THEN 'Activation dates differ' END,
         CASE WHEN c.reactivation_date IS NOT NULL OR c.deactivation_date IS NOT NULL
           OR EXISTS(SELECT 1 FROM account_status_history h WHERE h.customer_id=c.customer_id AND h.to_status<>'active') THEN 'Service interruption needs review' END,
         CASE WHEN EXISTS(SELECT 1 FROM customer_billing_start b WHERE b.customer_id=c.customer_id) THEN 'Existing billing cutover' END,
         CASE WHEN EXISTS(SELECT 1 FROM account_ledger_entries l WHERE l.customer_id=c.customer_id AND l.entry_type='adjustment' AND (l.description<>'Account credit removal' OR l.amount<=0)) THEN 'Other adjustment needs review' END,
         CASE WHEN c.monthly_fee IS DISTINCT FROM COALESCE(
           (SELECT r.monthly_fee FROM customer_rate_history r WHERE r.customer_id=c.customer_id ORDER BY r.effective_date DESC,r.customer_rate_history_id DESC LIMIT 1),a.monthly_fee)
           THEN 'Profile rate differs from evidenced rate' END
       ],NULL)::text[] AS review_reasons,
       (SELECT count(*) FROM account_ledger_entries l WHERE l.customer_id=c.customer_id AND l.description='Account credit removal' AND l.entry_type='adjustment') AS credit_removal_count
FROM repair.candidates target
JOIN customers c USING(customer_id)
LEFT JOIN LATERAL (SELECT * FROM applications x WHERE x.customer_id=c.customer_id AND x.status='serviced' ORDER BY x.application_id LIMIT 1) a ON TRUE;

CREATE TABLE repair.before_billing AS
SELECT b.* FROM customer_billing_status b JOIN repair.candidates USING(customer_id);
CREATE TABLE repair.before_ledger AS
SELECT l.* FROM account_ledger_entries l JOIN repair.candidates USING(customer_id);
CREATE TABLE repair.before_rates AS
SELECT r.* FROM customer_rate_history r JOIN repair.candidates USING(customer_id);
CREATE TABLE repair.before_payments AS
SELECT p.* FROM payments p JOIN repair.candidates USING(customer_id);
CREATE TABLE repair.before_watermark AS SELECT * FROM billing_generation_state;

INSERT INTO customer_rate_history (
 customer_id,package_id,monthly_fee,effective_date,reason,is_legacy_estimate,source_key
)
SELECT customer_id,initial_package,initial_fee,activation_date,
 'SCRATCH PREVIEW: initial rate from serviced application #'||application_id,FALSE,
 'activation-rate-repair:'||customer_id
FROM repair.plan WHERE cardinality(review_reasons)=0
ON CONFLICT(source_key) DO NOTHING;

-- Explicit per-account backfill: never reset the shared generation watermark.
INSERT INTO account_ledger_entries (
 customer_id,entry_type,amount,effective_date,due_date,grace_end_date,
 description,customer_rate_history_id,is_verified,source_key
)
SELECT p.customer_id,'monthly_charge',r.monthly_fee,d.due_date,d.due_date,d.due_date+10,
 'SCRATCH PREVIEW: missing monthly service charge',r.customer_rate_history_id,TRUE,
 'monthly-charge:'||p.customer_id||':'||d.due_date
FROM repair.plan p
CROSS JOIN LATERAL generate_series(date_trunc('month',p.activation_date),date_trunc('month',p.as_of_date),INTERVAL '1 month') m
CROSS JOIN LATERAL (SELECT spcl_anniversary_date(p.activation_date,m::date) AS due_date) d
JOIN LATERAL (SELECT * FROM customer_rate_history r WHERE r.customer_id=p.customer_id AND r.effective_date<=d.due_date ORDER BY r.effective_date DESC,r.customer_rate_history_id DESC LIMIT 1) r ON TRUE
WHERE cardinality(p.review_reasons)=0 AND d.due_date>p.activation_date AND d.due_date<=p.as_of_date
AND r.monthly_fee>0 AND spcl_customer_service_active_on(p.customer_id,d.due_date)
ON CONFLICT(source_key) DO NOTHING;

CREATE TABLE repair.charges_only_billing AS
SELECT b.* FROM customer_billing_status b JOIN repair.candidates USING(customer_id);

-- Scenario only: offset each explicit credit removal rather than deleting it.
-- Financial approval must confirm these removals really arose from the defect.
INSERT INTO account_ledger_entries (
 customer_id,entry_type,amount,effective_date,description,reason,is_verified,source_key
)
SELECT l.customer_id,'adjustment',-l.amount,p.as_of_date,
 'SCRATCH PREVIEW: offset credit removal #'||l.account_ledger_entry_id,
 'Hypothesis: credit was removed because monthly charges were absent',TRUE,
 'activation-rate-repair-offset:'||l.account_ledger_entry_id
FROM repair.before_ledger l JOIN repair.plan p USING(customer_id)
WHERE cardinality(p.review_reasons)=0 AND l.entry_type='adjustment'
AND l.description='Account credit removal' AND l.amount>0
ON CONFLICT(source_key) DO NOTHING;

CREATE TABLE repair.after_billing AS
SELECT b.* FROM customer_billing_status b JOIN repair.candidates USING(customer_id);

CREATE VIEW repair.preview AS
SELECT p.*, b.balance AS before_balance, q.balance AS charges_only_balance,
 a.balance AS proposed_balance, b.oldest_unpaid_due_date AS before_due_date,
 a.oldest_unpaid_due_date AS proposed_due_date,a.grace_end_date AS proposed_grace_end,
 b.eligible_for_disconnection AS previously_disconnect_eligible,
 a.eligible_for_disconnection AS proposed_disconnect_eligible,
 COALESCE((SELECT sum(l.amount) FROM account_ledger_entries l
   WHERE l.customer_id=p.customer_id AND l.entry_type='monthly_charge'
   AND NOT EXISTS(SELECT 1 FROM repair.before_ledger old WHERE old.account_ledger_entry_id=l.account_ledger_entry_id)),0) AS added_charges,
 COALESCE((SELECT -sum(l.amount) FROM account_ledger_entries l
   WHERE l.customer_id=p.customer_id AND l.source_key LIKE 'activation-rate-repair-offset:%'),0) AS proposed_credit_restored
FROM repair.plan p JOIN repair.before_billing b USING(customer_id)
JOIN repair.charges_only_billing q USING(customer_id) JOIN repair.after_billing a USING(customer_id);

DO $$ BEGIN
 IF EXISTS((SELECT * FROM repair.before_watermark EXCEPT SELECT * FROM billing_generation_state)
 UNION ALL (SELECT * FROM billing_generation_state EXCEPT SELECT * FROM repair.before_watermark)) THEN
 RAISE EXCEPTION 'Global billing watermark changed'; END IF;
 IF EXISTS(SELECT 1 FROM repair.preview WHERE proposed_balance<>before_balance+added_charges-proposed_credit_restored) THEN
 RAISE EXCEPTION 'Balance reconciliation failed'; END IF;
 IF EXISTS(SELECT 1 FROM repair.preview WHERE cardinality(review_reasons)>0 AND proposed_balance<>before_balance) THEN
 RAISE EXCEPTION 'Review-only account changed'; END IF;
 IF EXISTS(SELECT 1 FROM repair.before_ledger old LEFT JOIN account_ledger_entries live USING(account_ledger_entry_id) WHERE to_jsonb(old) IS DISTINCT FROM to_jsonb(live)) THEN
 RAISE EXCEPTION 'Existing ledger entry changed'; END IF;
 IF EXISTS(SELECT 1 FROM repair.before_payments old LEFT JOIN payments live USING(payment_id) WHERE to_jsonb(old) IS DISTINCT FROM to_jsonb(live)) THEN
 RAISE EXCEPTION 'Existing payment changed'; END IF;
 IF EXISTS(SELECT 1 FROM repair.before_rates old LEFT JOIN customer_rate_history live USING(customer_rate_history_id) WHERE to_jsonb(old) IS DISTINCT FROM to_jsonb(live)) THEN
 RAISE EXCEPTION 'Existing rate changed'; END IF;
END $$;
COMMIT;

SELECT cardinality(review_reasons)=0 AS modelled,count(*),sum(added_charges) AS added_charges,
sum(proposed_credit_restored) AS credit_restored,sum(proposed_balance-before_balance) AS net_change,
count(*) FILTER(WHERE proposed_disconnect_eligible AND NOT previously_disconnect_eligible) AS newly_disconnect_eligible
FROM repair.preview GROUP BY 1;
