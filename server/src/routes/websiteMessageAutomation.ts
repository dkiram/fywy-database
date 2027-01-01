import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db.js";
import { isEmail, sendAutomatedEmail } from "../email/gmailClient.js";
import { createServiceTicketRecord } from "./serviceTickets.js";

type Draft = { status: "draft"; draft: string; subject: string; suggestedTool?: string; fallback?: boolean };
type Message = { email: string; message: string; first_name: string; account: number | null; verified: boolean };
const signature = "\n\nBest,\nJolyne\nFywy Wireless Team";
const mailbox = /^[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d.-]+$/i;
const review = (reason: string) => ({ status: "review" as const, reason });

export function requestedEmail(text: string) {
  // Take the destination only from an explicit customer instruction. Ignore signatures,
  // form return addresses, quoted requests, and alternatives with multiple addresses.
  const match = text.trim().match(/^(?:hi[,!.]?\s+)?(?:please\s+|(?:can|could) you (?:please )?|i(?:['’]d like| would like| want) to )?(?:change|update|set|switch) my (?:account |contact )?email(?: address)? to\s+([^\s<>]+?)[.!]?(?:\s+thank(?:s| you)[.!]?)?$/i);
  const value = match?.[1];
  return value && mailbox.test(value) && isEmail(value) ? value : null;
}

async function act(client: PoolClient, id: string, msg: Message, draft: Draft) {
  const newEmail = requestedEmail(msg.message);
  const tool = newEmail ? "update_customer_email" : draft.suggestedTool;
  if (!tool) return draft;
  if (!msg.account || !msg.verified) return review("Verify the sender and link their account so Jolyne can continue.");
  const customer = (await client.query<{ email: string | null }>(
    "SELECT email FROM public.customers WHERE customer_id = $1 AND NOT hidden_from_app FOR UPDATE", [msg.account],
  )).rows[0];
  if (!customer) return review("The verified customer account is unavailable.");
  const name = /^[\p{L} ’'-]{1,40}$/u.test(msg.first_name) ? msg.first_name : "there";
  let activity: string;
  let confirmation: string;
  if (tool === "update_customer_email") {
    if (!newEmail) return review("The requested replacement address is unclear. Verify it with the customer.");
    if (customer.email?.toLowerCase() === newEmail.toLowerCase()) {
      return { ...draft, draft: `Hi ${name},\n\nThanks for reaching out. Your account already uses the requested email address.${signature}` };
    }
    await client.query("UPDATE public.customers SET email=$2 WHERE customer_id=$1", [msg.account, newEmail]);
    await client.query(
      `INSERT INTO public.audit_logs (actor_name, action, entity_type, entity_id, field_name, old_value, new_value, reason)
       VALUES ('Jolyne','Edited customer profile','customer',$1,'email',$2,$3,$4)`,
      [String(msg.account), customer.email, newEmail, `Verified website request #${id}`],
    );
    activity = "Jolyne updated the verified customer account email.";
    confirmation = "I’ve updated your account email address as requested.";
  } else {
    const result = await createServiceTicketRecord(client, null, {
      customerId: msg.account, issueSummary: draft.subject, description: msg.message.slice(0, 2000),
      priority: "normal", reportedDate: "", assignedEmployeeId: null, poleBoxNumber: "", portNumber: "",
    });
    if (!result.ticket) {
      if (result.existingTicket)
        return { ...draft, draft: `Hi ${name},\n\nThanks for letting us know. Your account already has a service ticket on record.${signature}` };
      return review(result.error ?? "Check the account before opening a ticket.");
    }
    activity = `Jolyne opened service ticket #${result.ticket.service_ticket_id}.`;
    confirmation = `I’ve opened service ticket #${result.ticket.service_ticket_id} for the team to check your issue.`;
  }
  await client.query(
    `INSERT INTO public.website_message_staff_actions(request_id,message_id,customer_id,tool,summary,by_jolyne)
     VALUES ($1,$2,$3,$4,$5,true)`, [randomUUID(), id, msg.account, tool, activity],
  );
  return { ...draft, draft: `Hi ${name},\n\nThanks for reaching out. ${confirmation}${signature}` };
}

export async function prepareAutomaticReply(client: PoolClient, id: string, msg: Message,
    step: Draft | { status: "question" | "review" }) {
  if (!isEmail(msg.email) || !mailbox.test(msg.email)) return review("Check the customer's return address.");
  let kind = step.status === "draft" ? "reply" : "acknowledgement";
  const previous = await client.query(
    `SELECT automatic_kind, delivery_state FROM public.website_message_replies
     WHERE message_id=$1 AND (automatic_kind IS NULL OR automatic_kind='reply' OR automatic_kind=$2)`, [id, kind],
  );
  if (previous.rows.some(r => r.automatic_kind === null)) return review("Staff have already started a reply.");
  const prior = previous.rows.find(r => r.automatic_kind === "reply");
  if (prior) {
    if (prior.delivery_state === "cancelled") return review("The queued reply was cancelled when the message was closed. Review it before replying.");
    if (prior.delivery_state === "review") return review("Check Sent mail before replying again.");
    return { status: prior.delivery_state === "sent" ? "sent" as const : "sending" as const };
  }
  let hold: ReturnType<typeof review> | undefined;
  let subject = "Thanks for reaching out to Fywy Wireless";
  let body = `Hi there,\n\nThanks for your message. We’ve received it and are checking the details.${signature}`;
  if (step.status === "draft") {
    const ready = await act(client, id, msg, step);
    if (ready.status === "review") {
      hold = ready;
      kind = "acknowledgement";
    } else {
      body = ready.draft;
      subject = ready.subject;
    }
  }
  await client.query(
    `INSERT INTO public.website_message_replies(request_id,message_id,recipient_email,subject,body,automatic_kind,delivery_state)
     VALUES ($1,$2,$3,$4,$5,$6,'pending') ON CONFLICT (message_id,automatic_kind) WHERE automatic_kind IS NOT NULL DO NOTHING`, [randomUUID().replaceAll("-", ""), id, msg.email, subject, body, kind],
  );
  if (kind === "reply") return { status: "sending" as const };
  return hold;
}

// Persist the reservation before contacting Gmail. An interrupted or ambiguous send
// must be reconciled by staff, since Gmail may already have accepted it.
export async function deliverWebsiteReply() {
  await pool.query(`UPDATE public.website_message_replies r SET delivery_state='cancelled'
    FROM public.website_contact_messages m WHERE r.message_id=m.message_id AND r.delivery_state='pending'
      AND m.status NOT IN ('new','follow_up')`);
  await pool.query(`WITH expired AS (
      UPDATE public.website_message_replies SET delivery_state='review'
      WHERE delivery_state='sending' AND delivery_started_at < now() - interval '3 minutes'
      RETURNING message_id,automatic_kind)
    UPDATE public.website_message_ai ai SET state='{"status":"review","reason":"Check Sent mail before replying again."}',state_changed_at=now()
    FROM expired WHERE expired.message_id=ai.message_id AND expired.automatic_kind='reply' AND ai.state->>'status'='sending'`);
  const mail = (await pool.query(`WITH next AS (
      SELECT r.request_id FROM public.website_message_replies r
      WHERE r.delivery_state='pending' AND EXISTS (SELECT 1 FROM public.website_contact_messages m
        WHERE m.message_id=r.message_id AND m.status IN ('new','follow_up')) AND NOT EXISTS (
        SELECT 1 FROM public.website_message_replies earlier WHERE earlier.message_id=r.message_id
          AND earlier.automatic_kind='acknowledgement' AND r.automatic_kind='reply'
          AND earlier.delivery_state IN ('pending','sending'))
      ORDER BY r.created_at FOR UPDATE OF r SKIP LOCKED LIMIT 1)
    UPDATE public.website_message_replies r SET delivery_state='sending',delivery_started_at=now()
    FROM next WHERE r.request_id=next.request_id RETURNING r.*`)).rows[0];
  if (!mail) return;
  let providerId: string | null = null;
  try {
    const result = await sendAutomatedEmail({ recipientEmail: mail.recipient_email, subject: mail.subject,
      plainText: mail.body, messageIdKey: `website-reply-${mail.request_id}`, automated: true }, "support");
    providerId = result.providerMessageId;
  } catch {
    console.error("Website reply delivery needs review", mail.request_id);
  }
  await pool.query(`WITH delivery AS (
      UPDATE public.website_message_replies SET delivery_state=CASE WHEN $2::text IS NULL THEN 'review' ELSE 'sent' END,
        provider_message_id=$2, sent_at=CASE WHEN $2::text IS NOT NULL THEN now() END
      WHERE request_id=$1 RETURNING message_id,automatic_kind,sent_at),
    finished AS (
      UPDATE public.website_contact_messages m SET status='replied' FROM delivery d
      WHERE m.message_id=d.message_id AND d.automatic_kind='reply' AND d.sent_at IS NOT NULL AND m.status IN ('new','follow_up'))
    UPDATE public.website_message_ai ai SET state=CASE WHEN d.sent_at IS NULL
      THEN '{"status":"review","reason":"Check Sent mail before replying again."}'::jsonb ELSE '{"status":"sent"}'::jsonb END,
      state_changed_at=now() FROM delivery d WHERE ai.message_id=d.message_id AND d.automatic_kind='reply'`,
    [mail.request_id, providerId]);
}
