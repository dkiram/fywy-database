import type { Request, Response } from "express";
import { pool } from "../db.js";
import { isEmail, sendAutomatedEmail } from "../email/gmailClient.js";

const maxReplyLength = 10000;
const defaultSubject = "Thanks for reaching out to Fywy Wireless";

export async function replyToWebsiteMessage(req: Request, res: Response) {
  const { messageId } = req.params;
  const { requestId, subject, text } = req.body ?? {};
  const body = typeof text === "string" ? text.trim() : "";
  const title = subject === undefined ? defaultSubject : typeof subject === "string" ? subject.trim() : "";
  if (typeof messageId !== "string" || !/^[1-9]\d{0,17}$/.test(messageId) ||
      typeof requestId !== "string" ||
      !/^[0-9a-f]{32}$/.test(requestId) ||
      !body || body.length > maxReplyLength || body.includes("\0")) {
    return res.status(400).json({ error: "Enter a reply of up to 10,000 characters." });
  }
  if (!title || title.length > 100 || (typeof subject === "string" && /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(subject))) {
    return res.status(400).json({ error: "Enter a subject of up to 100 characters on one line." });
  }

  const employeeId = req.session.employee!.employeeId;
  try {
    const existing = await pool.query(
      "SELECT email, autonomous_reply FROM public.website_contact_messages WHERE message_id = $1",
      [messageId],
    );
    if (!existing.rowCount) return res.status(404).json({ error: "Message not found." });

    const recipient = existing.rows[0].email.trim();
    // Gmail's To header must contain exactly one mailbox, including for legacy imports.
    if (!isEmail(recipient) || !/^[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d.-]+$/i.test(recipient)) {
      return res.status(422).json({ error: "This message has no valid email address for a reply." });
    }

    const insert = `INSERT INTO public.website_message_replies (request_id, message_id, employee_id, recipient_email, body, subject)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING request_id`;
    const values = [requestId, messageId, employeeId, recipient, body, title];
    let reserved;
    if (existing.rows[0].autonomous_reply) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT 1 FROM public.website_contact_messages WHERE message_id=$1 FOR UPDATE", [messageId]);
        const pending = await client.query(
          `SELECT 1 FROM public.website_message_replies WHERE message_id=$1 AND delivery_state IN ('pending','sending')`, [messageId],
        );
        if (pending.rowCount) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "Jolyne is sending a reply. Check the conversation before sending another." });
        }
        reserved = await client.query(insert, values);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    } else {
      reserved = await pool.query(insert, values);
    }

    if (!reserved.rowCount) {
      const sent = await pool.query(
        `SELECT m.status, r.sent_at FROM public.website_message_replies r
         JOIN public.website_contact_messages m USING (message_id)
         WHERE r.request_id = $1 AND r.message_id = $2 AND r.employee_id = $3 AND r.body = $4
           AND ($5::text IS NULL OR r.subject = $5)
           AND r.sent_at IS NOT NULL`,
        [requestId, messageId, employeeId, body, subject === undefined ? null : title],
      );
      if (sent.rowCount) return res.json(sent.rows[0]);
      return res.status(409).json({
        error: "This reply is already being sent or Gmail has not confirmed its delivery. Check Sent mail before trying again.",
      });
    }

    let providerMessageId: string;
    try {
      ({ providerMessageId } = await sendAutomatedEmail({
        recipientEmail: recipient,
        subject: title,
        messageIdKey: `website-reply-${requestId}`,
        plainText: body,
      }, "support"));
    } catch (error) {
      const providerStatus = (error as { response?: { status?: number } })?.response?.status;
      const unconfigured = error instanceof Error &&
        error.message === "Email delivery is not configured on this server.";
      if (unconfigured || (providerStatus && providerStatus >= 400 && providerStatus < 500 && providerStatus !== 408)) {
        // Gmail rejected the request. Release the reservation so staff can retry.
        await pool.query("DELETE FROM public.website_message_replies WHERE request_id = $1", [requestId]);
        return res.status(502).json({
          error: unconfigured ? "Email delivery is not configured on this server." : "Gmail rejected the reply. Check the address or try again.",
        });
      }

      // Timeouts and other transport failures may have occurred after acceptance.
      console.error("Gmail did not confirm website reply", requestId, providerStatus);
      return res.status(503).json({
        error: "Gmail did not confirm whether the email was sent. Check Sent mail before sending another reply.",
      });
    }

    const result = await pool.query(
      `WITH delivery AS (
         UPDATE public.website_message_replies SET provider_message_id = $2, sent_at = CURRENT_TIMESTAMP
         WHERE request_id = $1 RETURNING message_id, sent_at
       )
       UPDATE public.website_contact_messages m SET status = 'replied'
       FROM delivery WHERE m.message_id = delivery.message_id
       RETURNING m.status, delivery.sent_at`,
      [requestId, providerMessageId],
    );
    return res.status(201).json(result.rows[0]);
  } catch {
    console.error("Could not complete website reply", requestId);
    return res.status(500).json({ error: "Could not complete the reply. Check Sent mail before trying again." });
  }
}
