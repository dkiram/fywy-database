import type { Request, Response } from "express";
import { pool } from "../db.js";
import { readWebsiteAiRunToken, validWebsiteMessageId } from "./websiteMessageConversation.js";

const accountNumber = /^[1-9]\d{0,9}$/;

type AccountMatchRow = { accountNumber: string; name: string; email: string | null; telephone: string | null };

function phoneNumbers(value: string | null) {
  return (value ?? "").split(/[,;/|]|\s+or\s+/i).map(part => {
    const digits = part.replace(/\D/g, "");
    return /^1\d{10}$/.test(digits) ? digits.slice(1) : digits;
  }).filter(digits => digits.length >= 7);
}

function phonesMatch(sender: string[], customer: string[]) {
  return sender.some(first => customer.some(second =>
    first === second || (/^(876|658)\d{7}$/.test(first) && first.slice(3) === second)
      || (/^(876|658)\d{7}$/.test(second) && second.slice(3) === first),
  ));
}

function suggestAccounts(rows: AccountMatchRow[], email: string | null, telephone: string | null) {
  const senderEmail = email?.trim().toLowerCase();
  const senderPhone = rows.length > 1 ? phoneNumbers(telephone) : [];
  const options = rows.map(row => ({
    accountNumber: row.accountNumber,
    name: row.name,
    emailMatches: Boolean(senderEmail && senderEmail === row.email?.trim().toLowerCase()),
    phoneMatches: senderPhone.length > 0 && phonesMatch(senderPhone, phoneNumbers(row.telephone)),
  }));
  const emails = options.filter(option => option.emailMatches);
  const phones = options.filter(option => option.phoneMatches);
  const both = emails.filter(option => option.phoneMatches);

  // Conflicting contact matches need staff selection. Don't silently favor one.
  if (emails.length && phones.length && !both.length) {
    return options.filter(option => option.emailMatches || option.phoneMatches);
  }
  if (both.length) return both;
  if (emails.length) return emails;
  if (phones.length) return phones;
  return options;
}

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
    const result = await pool.query<{
      accountNumber: string | null;
      name: string | null;
      linked_id: string | null;
      first_name: string;
      last_name: string;
      email: string | null;
      telephone: string | null;
    }>(
      `SELECT c.customer_id::text AS "accountNumber", c.name, m.ai_customer_id::text AS linked_id,
              m.first_name, m.last_name, m.email, m.telephone
       FROM public.website_contact_messages m
       LEFT JOIN public.customers c ON c.customer_id = m.ai_customer_id AND NOT c.hidden_from_app
       WHERE m.message_id = $1`, [messageId],
    );
    const message = result.rows[0];
    if (!message) return res.status(404).json({ error: "Message not found." });
    if (message.accountNumber) {
      return res.json({ account: { accountNumber: message.accountNumber, name: message.name },
        previousAccount: message.linked_id, suggestions: [], hasMore: false });
    }
    const matches = await pool.query<AccountMatchRow>(
      `WITH sender AS (
         SELECT lower(trim(regexp_replace($1, '[[:space:]]+', ' ', 'g'))) AS first,
                lower(trim(regexp_replace($2, '[[:space:]]+', ' ', 'g'))) AS last
       )
       SELECT c.customer_id::text AS "accountNumber", c.name, c.email, c.telephone
       FROM public.customers c CROSS JOIN sender
       CROSS JOIN LATERAL (SELECT lower(trim(regexp_replace(c.name, '[[:space:]]+', ' ', 'g'))) AS name) normalized
       WHERE NOT c.hidden_from_app AND sender.first <> '' AND sender.last <> ''
         AND (normalized.name = sender.first || ' ' || sender.last
              OR (starts_with(normalized.name, sender.first || ' ')
                  AND right(normalized.name, length(sender.last) + 1) = ' ' || sender.last
                  AND length(normalized.name) > length(sender.first) + length(sender.last) + 1))
       ORDER BY c.customer_id`,
      [message.first_name, message.last_name],
    );
    const suggestions = suggestAccounts(matches.rows, message.email, message.telephone);
    return res.json({ account: null, previousAccount: message.linked_id,
      suggestions: suggestions.slice(0, 20), hasMore: suggestions.length > 20 });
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
