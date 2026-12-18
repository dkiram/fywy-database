-- Read-only repair inventory. Includes accounts whose first rate was added
-- later by a package change, not just accounts still missing every rate.
-- Run on the NAS with psql. Does not generate charges or send reminders.
BEGIN READ ONLY;
WITH rate_summary AS (
  SELECT customer_id, COUNT(*) AS rate_count, MIN(effective_date) AS first_rate_date
  FROM public.customer_rate_history GROUP BY customer_id
), ledger_summary AS (
  SELECT customer_id,
         COUNT(*) FILTER (WHERE entry_type = 'monthly_charge') AS monthly_charge_count,
         SUM(amount) FILTER (WHERE entry_type = 'monthly_payment') AS payment_credits,
         SUM(amount) FILTER (WHERE entry_type = 'adjustment') AS adjustments,
         SUM(amount) AS ledger_balance
  FROM public.account_ledger_entries GROUP BY customer_id
), reminder_summary AS (
  SELECT customer_id, MAX(sent_at) FILTER (WHERE status = 'sent') AS last_reminder_sent_at
  FROM public.customer_email_notifications GROUP BY customer_id
)
SELECT c.customer_id, c.name, c.status, c.email, c.activation_date,
       c.monthly_fee AS current_profile_fee, c.package_id,
       COALESCE(r.rate_count, 0) AS rate_count, r.first_rate_date,
       CASE WHEN r.customer_id IS NULL THEN 'No rate history'
            ELSE 'First rate starts after activation; review initial rate' END AS review_reason,
       COALESCE(l.monthly_charge_count, 0) AS monthly_charge_count,
       COALESCE(l.payment_credits, 0) AS payment_credits,
       COALESCE(l.adjustments, 0) AS adjustments,
       COALESCE(l.ledger_balance, 0) AS ledger_balance,
       n.last_reminder_sent_at
FROM public.customers c
LEFT JOIN rate_summary r USING (customer_id)
LEFT JOIN ledger_summary l USING (customer_id)
LEFT JOIN reminder_summary n USING (customer_id)
WHERE NOT c.hidden_from_app
  AND c.activation_date IS NOT NULL
  AND c.monthly_fee > 0
  AND (r.customer_id IS NULL OR r.first_rate_date > c.activation_date)
ORDER BY c.status, c.customer_id;
COMMIT;
