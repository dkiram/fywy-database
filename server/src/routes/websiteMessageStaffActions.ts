import type { Request, Response } from "express";
import { pool } from "../db.js";
import { isEmail } from "../email/gmailClient.js";
import { createServiceTicketRecord } from "./serviceTickets.js";
import { validWebsiteMessageId } from "./websiteMessageConversation.js";

export const websiteStaffTools = ["update_customer_email", "create_service_ticket"] as const;
type StaffTool = typeof websiteStaffTools[number];
export function isWebsiteStaffTool(value: unknown): value is StaffTool {
  return typeof value === "string" && websiteStaffTools.some(tool => tool === value);
}

export async function applyWebsiteMessageStaffAction(req: Request, res: Response) {
  const { messageId } = req.params;
  const { customerId, tool, requestId, email, issueSummary, description } = req.body ?? {};
  const employee = req.session.employee!;
  const newEmail = typeof email === "string" ? email.trim() : "";
  const summary = typeof issueSummary === "string" ? issueSummary.trim() : "";
  const details = typeof description === "string" ? description.trim() : "";
  if (!validWebsiteMessageId(messageId) || typeof customerId !== "string" || !/^[1-9]\d{0,9}$/.test(customerId) ||
      !isWebsiteStaffTool(tool) || typeof requestId !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId)) {
    return res.status(400).json({ error: "Choose a valid action for the linked account." });
  }
  if (tool === "update_customer_email" && (!isEmail(newEmail) || /[\x00-\x1f\x7f]/.test(newEmail))) {
    return res.status(400).json({ error: "Enter a valid customer email address." });
  }
  if (tool === "create_service_ticket" && (summary.length < 3 || summary.length > 160 || details.length > 2000 ||
      summary.includes("\0") || details.includes("\0"))) {
    return res.status(400).json({ error: "Enter a summary of 3–160 characters and details of up to 2,000 characters." });
  }

  const client = await pool.connect().catch(() => null);
  if (!client) return res.status(503).json({ error: "Could not reach the customer account service." });
  try {
    await client.query("BEGIN");
    const linked = await client.query<{ account: string | null; status: string }>(
      `SELECT ai_customer_id::text AS account, status FROM public.website_contact_messages
       WHERE message_id = $1 AND ai_customer_verified_at IS NOT NULL FOR UPDATE`, [messageId],
    );
    const message = linked.rows[0];
    if (!message || message.account !== customerId) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Verify the linked account and reopen the message before applying the action." });
    }
    const previous = await client.query<{ summary: string }>(
      `SELECT summary FROM public.website_message_staff_actions
       WHERE request_id = $1 AND message_id = $2 AND customer_id = $3 AND employee_id = $4 AND tool = $5`,
      [requestId, messageId, customerId, employee.employeeId, tool],
    );
    if (previous.rows[0]) {
      await client.query("COMMIT");
      return res.json(previous.rows[0]);
    }
    if (!["new", "follow_up"].includes(message.status)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Reopen the message before applying a new action." });
    }
    const customer = await client.query<{ email: string | null }>(
      "SELECT email FROM public.customers WHERE customer_id = $1 AND NOT hidden_from_app FOR UPDATE",
      [customerId],
    );
    if (!customer.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "The linked customer account is no longer available." });
    }
    let activity: string;
    if (tool === "update_customer_email") {
      if (customer.rows[0].email === newEmail) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "The customer account already has that email address." });
      }
      await client.query("UPDATE public.customers SET email = $2 WHERE customer_id = $1", [customerId, newEmail]);
      await client.query(
        `INSERT INTO public.audit_logs
           (employee_id, actor_name, action, entity_type, entity_id, field_name, old_value, new_value, reason)
         VALUES ($1, $2, 'Edited customer profile', 'customer', $3, 'email', $4, $5, $6)`,
        [employee.employeeId, `${employee.firstName} ${employee.lastName}`, customerId, customer.rows[0].email,
          newEmail, `Verified by staff from website message #${messageId}`],
      );
      activity = "Staff updated the verified customer account email.";
    } else {
      const creation = await createServiceTicketRecord(client, employee, {
        customerId: Number(customerId), issueSummary: summary, description: details,
        priority: "normal", reportedDate: "", assignedEmployeeId: null, poleBoxNumber: "", portNumber: "",
      });
      if (!creation.ticket) {
        await client.query("ROLLBACK");
        return res.status(creation.code ?? 500).json({ error: creation.error, existingTicket: creation.existingTicket });
      }
      activity = `Staff opened service ticket #${creation.ticket.service_ticket_id}.`;
    }
    await client.query(
      `INSERT INTO public.website_message_staff_actions
         (request_id, message_id, customer_id, employee_id, tool, summary) VALUES ($1, $2, $3, $4, $5, $6)`,
      [requestId, messageId, customerId, employee.employeeId, tool, activity],
    );
    await client.query(
      `UPDATE public.website_message_ai SET state = jsonb_build_object('status', 'queued', 'lane', worker_lane),
           attempts = 0, run_until = now(), state_changed_at = now() WHERE message_id = $1`,
      [messageId],
    );
    await client.query("COMMIT");
    return res.status(201).json({ summary: activity });
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Could not apply website message staff action", messageId, tool);
    return res.status(500).json({ error: "Could not apply the staff action." });
  } finally {
    client.release();
  }
}
