-- Active, visible customers missing from the app's Delinquent Customers report.
WITH last_payments AS (
    SELECT customer_id, MAX(payment_date) AS last_payment_date
    FROM public.payments
    WHERE voided_at IS NULL
    GROUP BY customer_id
    HAVING MAX(payment_date) <
        (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::date - INTERVAL '3 months'
)
SELECT c.customer_id,
       c.name AS customer_name,
       c.telephone,
       p.last_payment_date,
       b.outstanding_balance,
       b.oldest_unpaid_due_date,
       b.grace_end_date
FROM public.customers c
JOIN last_payments p USING (customer_id)
JOIN public.customer_billing_status b USING (customer_id)
WHERE c.status = 'active'
  AND c.hidden_from_app = FALSE
  AND b.outstanding_balance > 0
  AND b.grace_end_date < (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::date
  -- Exclude customers shown on the report, which applies a legacy cutoff.
  AND (b.is_delinquent AND (
      c.source_staging_id IS NULL OR b.grace_end_date >= DATE '2025-01-01'
  )) IS NOT TRUE
ORDER BY p.last_payment_date, c.customer_id;
