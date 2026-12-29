import type { Request, Response } from "express";
import { pool } from "../db.js";
import { readWebsiteAiRunToken, validWebsiteMessageId } from "./websiteMessageConversation.js";

const accountNumber = /^[1-9]\d{0,9}$/;

const readQueries = {
  account: `
    SELECT c.customer_id::text AS account_number, c.status AS recorded_service_status,
           p.name AS plan, b.outstanding_balance AS posted_outstanding_jmd,
           b.credit_balance AS posted_credit_jmd
    FROM public.customers c
    LEFT JOIN public.packages p USING (package_id)
    LEFT JOIN LATERAL public.spcl_customer_billing_status(c.customer_id) b ON true
    WHERE c.customer_id = $1`,
  payments: `
    SELECT payment_date, amount_paid AS amount_paid_jmd,
           coalesce(payment_type, legacy_payment_type) AS payment_type, month_paid,
           voided_at IS NOT NULL AS is_voided, receipt_number IS NOT NULL AS has_receipt
    FROM public.payments WHERE customer_id = $1
    ORDER BY payment_date DESC NULLS LAST, payment_id DESC LIMIT 12`,
  receipts: `
    SELECT pay.receipt_number, pay.payment_date, pay.amount_paid AS amount_paid_jmd,
           pay.voided_at IS NOT NULL AS is_voided, delivery.status AS email_delivery_status,
           delivery.sent_at AS email_sent_at
    FROM public.payments pay
    LEFT JOIN LATERAL (
        SELECT status, sent_at FROM public.receipt_email_deliveries
        WHERE payment_id = pay.payment_id ORDER BY receipt_email_delivery_id DESC LIMIT 1
    ) delivery ON true
    WHERE pay.customer_id = $1 AND pay.receipt_number IS NOT NULL
    ORDER BY pay.payment_date DESC NULLS LAST, pay.payment_id DESC LIMIT 12`,
  service_issues: `
    SELECT service_ticket_id::text AS ticket_number, left(issue_summary, 160) AS issue_summary, priority, status, reported_date,
           completed_at
    FROM public.service_tickets WHERE customer_id = $1
    ORDER BY (status IN ('completed', 'cancelled')), reported_date DESC, service_ticket_id DESC LIMIT 10`,
};

export type AccountTool = keyof typeof readQueries;
export const isAccountTool = (tool: unknown): tool is AccountTool =>
  typeof tool === "string" && Object.hasOwn(readQueries, tool);

export async function readWebsiteAiAccountTool(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const { messageId, tool } = req.params;
  const runId = readWebsiteAiRunToken(req);
  if (!validWebsiteMessageId(messageId) || !runId || !isAccountTool(tool)) return res.sendStatus(404);

  const client = await pool.connect().catch(() => null);
  if (!client) return res.sendStatus(503);
  try {
    // Read-only at the database transaction boundary as well as the HTTP boundary.
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const scoped = await client.query<{ ai_customer_id: number | null }>(
      `SELECT c.customer_id AS ai_customer_id FROM public.website_message_ai ai
       JOIN public.website_contact_messages m USING (message_id)
       LEFT JOIN public.customers c ON c.customer_id = m.ai_customer_id AND NOT c.hidden_from_app
       WHERE ai.message_id = $1 AND ai.run_id = $2 AND ai.state->>'status' = 'working'
         AND ai.run_until > now() AND m.status IN ('new', 'follow_up')`,
      [messageId, runId],
    );
    const context = scoped.rows[0];
    if (!context?.ai_customer_id) {
      await client.query("COMMIT");
      return context ? res.json({ status: "account_required" }) : res.sendStatus(404);
    }
    const result = await client.query(readQueries[tool], [context.ai_customer_id]);
    await client.query("COMMIT");
    return res.json({ status: "ok", as_of: new Date().toISOString(), records: result.rows });
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Could not read website AI account tool", tool, messageId);
    return res.sendStatus(503);
  } finally {
    client.release();
  }
}

export async function getWebsiteMessageAccount(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const { messageId } = req.params;
  if (!validWebsiteMessageId(messageId)) return res.status(400).json({ error: "Invalid message." });
  try {
    const result = await pool.query(
      `SELECT c.customer_id::text AS "accountNumber", c.name FROM public.website_contact_messages m
       LEFT JOIN public.customers c ON c.customer_id = m.ai_customer_id AND NOT c.hidden_from_app
       WHERE m.message_id = $1`, [messageId],
    );
    if (!result.rowCount) return res.status(404).json({ error: "Message not found." });
    const account = result.rows[0];
    return res.json({ account: account.accountNumber ? account : null });
  } catch {
    return res.status(500).json({ error: "Could not load the linked account." });
  }
}

export async function setWebsiteMessageAccount(req: Request, res: Response) {
  const { messageId } = req.params;
  const { account, previousAccount } = req.body ?? {};
  const validAccount = (value: unknown) =>
    value === null || (typeof value === "string" && accountNumber.test(value) && Number(value) <= 2147483647);
  if (!validWebsiteMessageId(messageId) || !validAccount(account) || !validAccount(previousAccount)) {
    return res.status(400).json({ error: "Enter a valid customer account number." });
  }
  const client = await pool.connect().catch(() => null);
  if (!client) return res.status(503).json({ error: "Could not reach the customer account service." });
  try {
    await client.query("BEGIN");
    const current = await client.query<{ account: string | null; status: string }>(
      `SELECT ai_customer_id::text AS account, status FROM public.website_contact_messages
       WHERE message_id = $1 FOR UPDATE`, [messageId],
    );
    const row = current.rows[0];
    if (!row || row.account !== previousAccount || !["new", "follow_up"].includes(row.status)) {
      await client.query("ROLLBACK");
      if (!row) return res.status(404).json({ error: "Message not found." });
      return res.status(409).json({ error: "This message or its linked account changed. Reopen it and try again." });
    }
    const customer = account === null ? null : (await client.query(
      `SELECT customer_id::text AS "accountNumber", name FROM public.customers WHERE customer_id = $1 AND NOT hidden_from_app`,
      [account],
    )).rows[0];
    if (account !== null && !customer) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Customer account not found." });
    }
    if (account !== row.account) {
      await client.query(
        `UPDATE public.website_contact_messages SET ai_customer_id = $2,
             ai_customer_verified_by = $3, ai_customer_verified_at = now() WHERE message_id = $1`,
        [messageId, account, req.session.employee!.employeeId],
      );
      if (row.account === null) {
        // The previous run never had account records. Retain any answered questions.
        await client.query(
          `UPDATE public.website_message_ai SET state = jsonb_build_object('status', 'queued', 'lane', worker_lane), attempts = 0,
               run_until = now(), state_changed_at = now() WHERE message_id = $1`, [messageId],
        );
      } else {
        // Invalidate the old run and discard provisional material about the previous account.
        await client.query("DELETE FROM public.website_message_ai WHERE message_id = $1", [messageId]);
      }
    }
    await client.query("COMMIT");
    return res.json({ account: customer });
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Could not set website message account link", messageId);
    return res.status(500).json({ error: "Could not update the linked account." });
  } finally {
    client.release();
  }
}
