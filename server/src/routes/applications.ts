/** Implements application intake, matching, service activation, and closure decisions. */
import { hasCable } from "../cableBoxes.js";
import { isIP } from "node:net";
import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { pool } from "../db.js";
import { advanceWebsiteMessageAi, getWebsiteMessageAi } from "./websiteMessageAi.js";
import { getWebsiteMessageHistory } from "./websiteMessageConversation.js";
import { getWebsiteMessageAccount, setWebsiteMessageAccount } from "./websiteMessageAiAccount.js";
import { applyWebsiteMessageStaffAction } from "./websiteMessageStaffActions.js";
import { replyToWebsiteMessage } from "./websiteMessageReplies.js";
import { lockWebsiteReference, matchWebsiteReference } from "./websiteIntake.js";
import { normalizeExactCustomerName } from "../huawei/matchOntCustomers.js";
import { OltVerificationError, readOntFromOlt } from "../huawei/verifyOnt.js";
import { insertStatusHistory } from "./accounts.js";
import { loadReceipt } from "./payments.js";
// Shared so the installation cap is the same code as the repair cap,
// rather than a second implementation that can drift from it.
import { readTechnicianQueue, queueFullMessage } from "./serviceTickets.js";
import { parseAppointment, formatAppointment, APPOINTMENT_ERROR } from "../appointments.js";

// Application workflow API, including the MVP 3 activation handoff from an
// approved application to an active customer account.
const applicationsRouter = Router();

// These are the only application states that may still receive a decision.
const activeStatuses = [
  "pending",
  "legacy_unresolved",
  "match_review",
] as const;

function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (!req.session.employee) {
    return res.status(401).json({ error: "Not authenticated." });
  }
  next();
}

function requireApplicationDecisionRole(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const employee = req.session.employee;
  if (!employee) {
    return res.status(401).json({ error: "Not authenticated." });
  }
  if (!['admin', 'head_office'].includes(employee.role)) {
    return res.status(403).json({
      error: "Only Admin and Head Office can decide applications.",
    });
  }
  next();
}

function cleanText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

// One Huawei location field (frame / slot / PON port / ONT ID). Mirrors the
// range checks in the network-access route so a mapping entered at activation
// is validated identically to one entered on the customer profile card.
function parseOltWholeNumber(
  value: unknown,
  max: number
): { value: number } | { error: string } {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) {
    return { error: "Enter a whole number for every OLT location field." };
  }
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < 0 || number > max) {
    return { error: `OLT location values must be between 0 and ${max}.` };
  }
  return { value: number };
}

// Whether an imported row may still be decided. Every caller separately
// requires an active status, so this is only ever asked about pending,
// match_review and legacy_unresolved rows.
//
// Until Aug 2026 this also demanded a 2026 application_date on legacy rows,
// which froze the whole legacy_unresolved backlog - roughly half the active
// queue showed no buttons at all and could never be cleared. Head office works
// those by hand now. The date test was redundant besides: migration 020 only
// ever assigns match_review to 2026 rows in the first place, so the extra
// condition could not admit anything, and would silently strand a row if that
// ever stopped being true.
function isImportedDecisionAllowed(application: {
  legacy_source: unknown;
  status: unknown;
}) {
  if (!application.legacy_source) return true;

  return (
    application.status === "match_review" ||
    application.status === "legacy_unresolved"
  );
}

function parseApplicationId(req: Request, res: Response) {
  const value = req.params.applicationId;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    res.status(400).json({ error: "Invalid application ID." });
    return null;
  }
  return Number(value);
}

applicationsRouter.get("/packages", requireAuth, async (req, res) => {
  try {
    // The New Application form only offers the standard catalog. Manage
    // Subscription (context=subscription) also needs legacy plans like Old
    // Internet (5 Mbps), which stay active for existing customers only.
    const forSubscription = req.query.context === "subscription";
    const result = await pool.query(`
      SELECT
        package_id,
        name,
        default_monthly_charge,
        -- Drives the installation fee prefilled on the New Application form.
        installation_fee,
        service_type,
        plan_tier,
        speed_mbps
      FROM public.packages
      WHERE is_active = TRUE
        AND (available_for_new_applications = TRUE OR $1)
      ORDER BY display_order, package_id;
    `, [forSubscription]);
    res.json({ packages: result.rows });
  } catch (error) {
    console.error("Could not load packages:", error);
    res.status(500).json({ error: "Could not load packages." });
  }
});

// Load the searchable, five-row application work queue and its summary counts.
applicationsRouter.get("/applications", requireAuth, async (req, res) => {
  try {
    const search = cleanText(req.query.search);
    const view = cleanText(req.query.view) || "active";
    const searchPattern = `%${search}%`;
    const requestedPage = Math.max(
      Number.parseInt(cleanText(req.query.page), 10) || 1,
      1
    );
    const limit = 5;

    /**
     * The state of the most recent installation sent out for an application.
     *
     * Written as a correlated subquery rather than reading the LATERAL join in
     * the list SELECT, because the same clause has to work in the COUNT query
     * and the summary query, and neither of those joins anything.
     *
     * Only the latest one counts. A first visit that found nobody home is
     * history; what the office needs to act on is where this stands now.
     */
    const latestInstall = (alias: string) => `
      (SELECT t.status FROM public.service_tickets t
        WHERE t.application_id = ${alias}.application_id
          AND t.job_type = 'installation'
        ORDER BY t.service_ticket_id DESC
        LIMIT 1)
    `;

    const engineerReturn = (alias: string) => `COALESCE(
      (SELECT t.field_return_kind FROM public.service_tickets t
        WHERE t.application_id = ${alias}.application_id AND t.job_type = 'installation'
        ORDER BY t.service_ticket_id DESC LIMIT 1)
      IN ('engineer_completed', 'engineer_sent_back'), FALSE)`;

    const latestInstallAppointment = (alias: string) => `
      (SELECT t.rescheduled_for FROM public.service_tickets t
        WHERE t.application_id = ${alias}.application_id
          AND t.job_type = 'installation'
        ORDER BY t.service_ticket_id DESC
        LIMIT 1)
    `;

    const openInstall = (alias: string) => `
      EXISTS (SELECT 1 FROM public.service_tickets t
        WHERE t.application_id = ${alias}.application_id
          AND t.job_type = 'installation'
          AND t.status IN ('assigned', 'in_progress'))
    `;

    // Share this predicate between the tab, pagination count and summary.
    // An installed application can still be pending activation, but is no
    // longer unfinished installation work. NULL means no visit sent yet.
    const overdueClause = (alias: string) => `
      (
        ${alias}.status IN ('pending', 'match_review')
        OR (${alias}.status = 'legacy_unresolved'
          AND ${alias}.legacy_source IS DISTINCT FROM 'Copy of ApplicationTBL')
      )
      AND ${alias}.application_date <
        (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::DATE - 14
      AND ${latestInstall(alias)} IS DISTINCT FROM 'completed'
    `;

    const viewClauses: Record<string, string> = {
      active: `
        a.website_submission_id IS NULL AND (
          a.status = 'pending'
          OR a.status = 'match_review'
          OR (
            a.status = 'legacy_unresolved'
            AND a.legacy_source IS DISTINCT FROM 'Copy of ApplicationTBL'
          )
        )
      `,
      website: "a.website_submission_id IS NOT NULL AND a.status = 'pending'",
      refunds: "EXISTS (SELECT 1 FROM public.application_refunds r WHERE r.application_id = a.application_id AND r.status = 'pending')",
      engineers: `a.status = 'pending' AND ${engineerReturn("a")}`,
      overdue: overdueClause("a"),
      pending: "a.status = 'pending'",
      review: "a.status = 'match_review'",
      serviced: "a.status = 'serviced'",
      closed: "a.status IN ('cancelled', 'declined')",
      unresolved: "a.status = 'legacy_unresolved'",

      // The three installation states, which the office was previously having
      // to find by opening applications one at a time.
      //
      // Note these are about the INSTALLATION, not the application: all three
      // hold applications that are still 'pending', because the office has
      // not activated them yet. 'legacy_unresolved' above is a different
      // thing entirely - an artefact of the Access import - which is why the
      // tab for it is now labelled Legacy rather than Unresolved.
      out_for_install: openInstall("a"),

      // Done, and waiting on the office. This is the queue that matters most:
      // a technician has finished and nobody has activated the customer yet.
      installed: `a.status = 'pending' AND ${latestInstall("a")} = 'completed'`,

      // The technician got there and could not do it - nobody home, no answer.
      // It needs re-sending, and until now there was no way to see it at all.
      // Unsuccessful visits and explicit returns have separate office queues.
      // Engineer returns belong exclusively to Engineers.
      install_failed: `a.status = 'pending' AND ${latestInstall("a")} = 'unresolved'`,
      sent_back: `a.status = 'pending' AND ${latestInstall("a")} = 'open'
        AND (SELECT t.field_return_kind FROM public.service_tickets t
          WHERE t.application_id = a.application_id AND t.job_type = 'installation'
          ORDER BY t.service_ticket_id DESC LIMIT 1) = 'technician_sent_back'`,

      // Field reschedules return open and unassigned for office dispatch;
      // office-booked or re-dispatched appointments may still be assigned.
      rescheduled: `a.status = 'pending' AND ${latestInstall("a")} IN ('open', 'assigned')
                    AND ${latestInstallAppointment("a")} IS NOT NULL`,
      // Applications confirmed to be an existing customer. Deliberately absent
      // from every other view, including 'active' and 'review', so confirming
      // one clears it off the queue. Still reachable here and under 'all'.
      confirmed: "a.status = 'confirmed_existing'",
      all: "TRUE",
    };
    const viewClause = viewClauses[view] ?? viewClauses.active;

    const countResult = await pool.query(
      `
      SELECT COUNT(*)::INTEGER AS total
      FROM public.applications a
      WHERE ${viewClause}
        AND (
          $1 = ''
          OR a.application_id::TEXT ILIKE $2
          OR COALESCE(a.legacy_application_id::TEXT, '') ILIKE $2
          OR a.name ILIKE $2
          OR COALESCE(a.telephone, '') ILIKE $2
          OR COALESCE(a.address, '') ILIKE $2
          OR COALESCE(a.website_reference, '') ILIKE $2
        );
      `,
      [search, searchPattern]
    );
    const total = countResult.rows[0].total as number;
    const totalPages = Math.max(Math.ceil(total / limit), 1);
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * limit;

    const applicationsResult = await pool.query(
      `
      SELECT
        a.application_id,
        a.legacy_application_id,
        a.legacy_source,
        a.website_reference,
        a.website_reference_verified_at,
        a.website_notes,
        a.name,
        a.alias,
        a.address,
        a.occupation,
        a.telephone,
        a.email,
        a.id_type,
        a.id_number,
        a.package_id,
        a.monthly_fee,
        a.application_date,
        a.activation_date,
        a.adult_channel,
        a.additional_box,
        a.pole_box_number,
        a.port_number,
        a.status,
        a.customer_id,
        a.suggested_customer_id,
        a.additional_service_for_customer_id,
        a.match_method,
        a.closure_reason,
        a.match_confirmed_at,
        p.name AS package_name,
        suggested.name AS suggested_customer_name,
        additional_service_customer.name AS additional_service_customer_name,
        linked.name AS linked_customer_name,
        CONCAT_WS(' ', confirmer.first_name, confirmer.last_name)
          AS match_confirmed_by_name,
        (SELECT r.status FROM public.application_refunds r WHERE r.application_id = a.application_id
          ORDER BY r.application_refund_id DESC LIMIT 1) AS refund_status,
        fee.payment_id AS installation_payment_id,
        fee.amount_paid AS installation_amount,
        fee.receipt_number AS installation_receipt_number,
        (fee.voided_at IS NOT NULL) AS installation_voided,
        (
          a.status = ANY($3::TEXT[])
          AND a.application_date <
            (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::DATE - 14
        ) AS is_overdue,
        -- The most recent installation job sent to a technician, if any. Only
        -- the latest matters: a first visit that found nobody home is history,
        -- and what the office needs to see is where this stands now.
        install.service_ticket_id AS install_ticket_id,
        install.status AS install_status,
        install.resolution_notes AS install_notes,
        install.updated_at AS install_updated_at,
        install.assigned_employee_id AS install_technician_id,
        install.rescheduled_for AS install_rescheduled_for,
        CONCAT_WS(' ', install_tech.first_name, install_tech.last_name)
          AS install_technician_name,
        -- A technician handed this installation back (migration 085).
        install.field_return_kind AS install_field_return_kind,
        install.handback_reason AS install_handback_reason,
        CONCAT_WS(' ', handback_tech.first_name, handback_tech.last_name)
          AS install_handed_back_by_name
      FROM public.applications a
      LEFT JOIN LATERAL (
        SELECT t.service_ticket_id, t.status, t.resolution_notes,
               t.updated_at, t.assigned_employee_id, t.rescheduled_for,
               t.field_return_kind, t.handback_reason, t.handed_back_by_employee_id
        FROM public.service_tickets t
        WHERE t.application_id = a.application_id
          AND t.job_type = 'installation'
        ORDER BY t.service_ticket_id DESC
        LIMIT 1
      ) AS install ON TRUE
      LEFT JOIN public.employees install_tech
        ON install_tech.employee_id = install.assigned_employee_id
      LEFT JOIN public.employees handback_tech
        ON handback_tech.employee_id = install.handed_back_by_employee_id
      LEFT JOIN public.packages p
        ON a.package_id = p.package_id
      LEFT JOIN public.customers suggested
        ON a.suggested_customer_id = suggested.customer_id
      LEFT JOIN public.customers additional_service_customer
        ON a.additional_service_for_customer_id = additional_service_customer.customer_id
      LEFT JOIN public.customers linked
        ON a.customer_id = linked.customer_id
      LEFT JOIN public.employees confirmer
        ON a.match_confirmed_by_employee_id = confirmer.employee_id
      -- The installation fee taken with this application, if any. A live one
      -- is preferred over a voided one so the drawer shows what is actually
      -- outstanding; the partial unique index guarantees at most one live row.
      LEFT JOIN LATERAL (
        SELECT payment_id, amount_paid, receipt_number, voided_at
        FROM public.payments
        WHERE application_id = a.application_id AND application_refund_id IS NULL
        ORDER BY voided_at NULLS FIRST, payment_id
        LIMIT 1
      ) fee ON TRUE
      WHERE ${viewClause}
        AND (
          $1 = ''
          OR a.application_id::TEXT ILIKE $2
          OR COALESCE(a.legacy_application_id::TEXT, '') ILIKE $2
          OR a.name ILIKE $2
          OR COALESCE(a.telephone, '') ILIKE $2
          OR COALESCE(a.address, '') ILIKE $2
          OR COALESCE(a.website_reference, '') ILIKE $2
        )
      ORDER BY
        ${view === "website" ? "(a.website_reference_verified_at IS NOT NULL) DESC," : ""}
        (install.field_return_kind = 'engineer_completed') DESC NULLS LAST, ${view === "overdue"
        ? "a.application_date ASC, a.application_id ASC"
        : `CASE
            WHEN a.status = 'pending' THEN 0
            WHEN a.status = 'match_review' THEN 1
            WHEN a.status = 'legacy_unresolved' THEN 2
            ELSE 3
          END, a.application_date DESC, a.application_id DESC`}
      LIMIT $4
      OFFSET $5;
      `,
      [search, searchPattern, activeStatuses, limit, offset]
    );

    const summaryResult = await pool.query(`
      SELECT
        COUNT(*) FILTER (
          WHERE website_submission_id IS NULL AND (
            status IN ('pending', 'match_review')
            OR (
              status = 'legacy_unresolved'
              AND legacy_source IS DISTINCT FROM 'Copy of ApplicationTBL'
            )
          )
        )::INTEGER AS active,
        COUNT(*) FILTER (
          WHERE website_submission_id IS NOT NULL AND status = 'pending'
        )::INTEGER AS website,
        COUNT(*) FILTER (
          WHERE status IN ('cancelled', 'declined')
        )::INTEGER AS closed,
        COUNT(*) FILTER (
          WHERE status = 'confirmed_existing'
        )::INTEGER AS confirmed,
        COUNT(*) FILTER (
          WHERE ${overdueClause("applications")}
        )::INTEGER AS overdue,
        COUNT(*) FILTER (
          WHERE ${openInstall("applications")}
        )::INTEGER AS out_for_install,
        COUNT(*) FILTER (
          WHERE status = 'pending'
            AND ${latestInstall("applications")} = 'completed'
        )::INTEGER AS installed,
        COUNT(*) FILTER (
          WHERE status = 'pending'
            AND ${latestInstall("applications")} = 'unresolved'
        )::INTEGER AS install_failed,
        COUNT(*) FILTER (
          WHERE status = 'pending'
            AND ${latestInstall("applications")} IN ('open', 'assigned')
            AND ${latestInstallAppointment("applications")} IS NOT NULL
        )::INTEGER AS rescheduled
      FROM public.applications;
    `);

    res.json({
      applications: applicationsResult.rows,
      summary: summaryResult.rows[0],
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    });
  } catch (error) {
    console.error("Could not load applications:", error);
    res.status(500).json({ error: "Could not load applications." });
  }
});


const messageStatuses = ["new", "replied", "follow_up", "done", "spam"];

applicationsRouter.get("/website-contact-messages", requireAuth, requireApplicationDecisionRole, async (req, res) => {
  const before = cleanText(req.query.before);
  const status = cleanText(req.query.status);
  if (before && !/^[1-9]\d{0,17}$/.test(before)) {
    return res.status(400).json({ error: "Invalid message page." });
  }
  if (status && !messageStatuses.includes(status)) {
    return res.status(400).json({ error: "Choose a valid message status." });
  }

  try {
    const result = await pool.query(
      `SELECT message_id, first_name, last_name, email, telephone, message, submitted_at, status, source,
         (SELECT left(r.body,240) FROM public.website_message_replies r
          WHERE r.message_id=m.message_id AND r.automatic_kind IS NOT NULL AND r.sent_at IS NOT NULL
          ORDER BY r.sent_at DESC LIMIT 1) AS jolyne_reply
       FROM public.website_contact_messages m
       WHERE ($1::BIGINT IS NULL OR (submitted_at, message_id) < (
         SELECT submitted_at, message_id FROM public.website_contact_messages WHERE message_id = $1
       ))
       AND ($2::TEXT IS NULL OR status = $2)
       ORDER BY submitted_at DESC, message_id DESC LIMIT 21`,
      [before || null, status || null]
    );
    const messages = result.rows.slice(0, 20);
    res.json({ messages, next: result.rows.length > 20 ? messages.at(-1).message_id : null });
  } catch (error) {
    console.error("Could not load messages:", error);
    res.status(500).json({ error: "Could not load messages." });
  }
});

applicationsRouter.post(
  "/website-contact-messages/:messageId/replies",
  requireAuth,
  requireApplicationDecisionRole,
  replyToWebsiteMessage,
);

applicationsRouter.get(
  "/website-contact-messages/:messageId/history",
  requireAuth,
  requireApplicationDecisionRole,
  getWebsiteMessageHistory,
);

applicationsRouter.get(
  "/website-contact-messages/:messageId/account",
  requireAuth,
  requireApplicationDecisionRole,
  getWebsiteMessageAccount,
);

applicationsRouter.put(
  "/website-contact-messages/:messageId/account",
  requireAuth,
  requireApplicationDecisionRole,
  setWebsiteMessageAccount,
);

applicationsRouter.post(
  "/website-contact-messages/:messageId/actions",
  requireAuth,
  requireApplicationDecisionRole,
  applyWebsiteMessageStaffAction,
);

applicationsRouter.get(
  "/website-contact-messages/:messageId/ai",
  requireAuth,
  requireApplicationDecisionRole,
  getWebsiteMessageAi,
);

applicationsRouter.post(
  "/website-contact-messages/:messageId/ai",
  requireAuth,
  requireApplicationDecisionRole,
  advanceWebsiteMessageAi,
);

applicationsRouter.patch("/website-contact-messages/:messageId/status", requireAuth, requireApplicationDecisionRole, async (req, res) => {
  const { messageId } = req.params;
  const { status, previousStatus } = req.body ?? {};
  if (typeof messageId !== "string" || !/^[1-9]\d{0,17}$/.test(messageId) ||
      !messageStatuses.includes(status) || !messageStatuses.includes(previousStatus)) {
    return res.status(400).json({ error: "Choose a valid message and status." });
  }

  try {
    const result = await pool.query(
      `UPDATE public.website_contact_messages SET status = $2
       WHERE message_id = $1 AND status = $3
       RETURNING message_id, status`,
      [messageId, status, previousStatus]
    );
    if (result.rowCount) return res.json(result.rows[0]);

    const current = await pool.query(
      "SELECT message_id, status FROM public.website_contact_messages WHERE message_id = $1",
      [messageId]
    );
    if (!current.rowCount) return res.status(404).json({ error: "Message not found." });
    if (current.rows[0].status === status) return res.json(current.rows[0]);
    return res.status(409).json({
      error: "Someone else changed this message. Review its current status and try again.",
      status: current.rows[0].status,
    });
  } catch (error) {
    console.error("Could not update message status:", error);
    return res.status(500).json({ error: "Could not update message status." });
  }
});

applicationsRouter.patch("/applications/:applicationId/website-reference", requireAuth, requireApplicationDecisionRole, async (req, res) => {
  const applicationId = parseApplicationId(req, res);
  if (applicationId === null) return;
  const reference = cleanText(req.body?.reference).toUpperCase();
  const original = cleanText(req.body?.original);
  if (!reference || reference.length > 128 || reference.includes("\0") || !original || original.length > 128 || original.includes("\0")) {
    return res.status(400).json({ error: "Enter the payment reference number." });
  }
  const employee = req.session.employee!;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockWebsiteReference(client, reference);
    const result = await client.query(
      `SELECT website_reference FROM public.applications
       WHERE application_id = $1 AND website_submission_id IS NOT NULL AND status = 'pending'
         AND website_reference_verified_at IS NULL AND website_reference = $2
       FOR UPDATE`,
      [applicationId, original]
    );
    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This reference changed or was verified. Refresh the queue and try again." });
    }
    if (reference !== original) {
      await client.query(
        "UPDATE public.applications SET website_reference = $2, updated_at = CURRENT_TIMESTAMP WHERE application_id = $1",
        [applicationId, reference]
      );
      await client.query(
        `INSERT INTO public.audit_logs (
           employee_id, actor_name, action, entity_type, entity_id,
           field_name, old_value, new_value, occurred_at
         ) VALUES ($1, $2, 'Edited payment reference', 'application', $3, 'website_reference', $4, $5, CURRENT_TIMESTAMP)`,
        [employee.employeeId, `${employee.firstName} ${employee.lastName}`, String(applicationId), original, reference]
      );
    }
    await matchWebsiteReference(client, reference);
    const updated = await client.query(
      "SELECT website_reference, website_reference_verified_at FROM public.applications WHERE application_id = $1",
      [applicationId]
    );
    await client.query("COMMIT");
    return res.json({ application: updated.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Could not update website payment reference:", error);
    return res.status(500).json({ error: "Could not update the payment reference." });
  } finally {
    client.release();
  }
});

// Corrections to the submitted form do not alter an account or payment.
applicationsRouter.patch("/applications/:applicationId", requireAuth, async (req, res) => {
  const applicationId = parseApplicationId(req, res);
  if (applicationId === null) return;
  const fields = ["name", "alias", "address", "occupation", "telephone", "email", "id_type", "id_number",
    "package_id", "monthly_fee", "application_date", "adult_channel", "additional_box", "pole_box_number", "port_number"] as const;
  const changes = req.body?.changes;
  const original = req.body?.original;
  if (!changes || typeof changes !== "object" || Array.isArray(changes) ||
      !original || typeof original !== "object" || Array.isArray(original) ||
      Object.keys(changes).some((key) => !fields.includes(key as typeof fields[number]))) {
    return res.status(400).json({ error: "Enter valid application corrections." });
  }
  const keys = fields.filter((field) => Object.hasOwn(changes, field));
  const normalized: Record<string, string | number | boolean | null> = {};
  for (const field of keys) {
    if (!Object.hasOwn(original, field)) return res.status(400).json({ error: "Refresh the application before editing." });
    const value = changes[field];
    if (field === "adult_channel") {
      if (typeof value !== "boolean") return res.status(400).json({ error: "Choose a valid adult-channel option." });
      normalized[field] = value;
    } else if (field === "package_id" || field === "additional_box") {
      if (!/^\d+$/.test(String(value)) || Number(value) > 32767 || (field === "package_id" && Number(value) < 1)) {
        return res.status(400).json({ error: "Choose a valid package and cable box count." });
      }
      normalized[field] = Number(value);
    } else if (field === "monthly_fee") {
      if (!/^\d+(\.\d{1,2})?$/.test(String(value)) || Number(value) > 999999999999) return res.status(400).json({ error: "Enter a valid monthly fee." });
      normalized[field] = Number(value).toFixed(2);
    } else if (field === "application_date") {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) return res.status(400).json({ error: "Enter a valid application date." });
      normalized[field] = value;
    } else {
      if (typeof value !== "string" || !(typeof original[field] === "string" || original[field] === null)) return res.status(400).json({ error: "Enter valid application details." });
      normalized[field] = cleanText(value) || null;
    }
  }
  if (keys.includes("name") && !normalized.name) return res.status(400).json({ error: "Full name is required." });
  const employee = req.session.employee!;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      "SELECT * FROM public.applications WHERE application_id = $1 FOR UPDATE",
      [applicationId]
    );
    const application = result.rows[0];
    if (!application) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Application not found." });
    }
    const comparable = (field: string, value: unknown) => {
      if (value == null) return null;
      if (field === "application_date") return value instanceof Date ? value.toLocaleDateString("en-CA") : String(value).slice(0, 10);
      if (["package_id", "additional_box", "monthly_fee"].includes(field)) return Number(value);
      return value;
    };
    if (keys.some((field) => comparable(field, application[field]) !== comparable(field, original[field]))) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This application was edited by someone else. Close this form and refresh before trying again." });
    }
    if (keys.includes("package_id") || keys.includes("additional_box")) {
      const packageResult = await client.query(
        "SELECT package_id, name, service_type FROM public.packages WHERE package_id = $1",
        [normalized.package_id ?? application.package_id]
      );
      const selectedPackage = packageResult.rows[0];
      if (!selectedPackage) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Selected package does not exist." });
      }
      if (!hasCable(selectedPackage.service_type) && Number(normalized.additional_box ?? application.additional_box ?? 0) > 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Cable boxes require a cable or cable-and-internet package." });
      }
      application.package_name = selectedPackage.name;
    }
    for (const field of keys) {
      const value = normalized[field];
      if (value === application[field]) continue;
      // field comes exclusively from the allowlist above.
      await client.query(
        `UPDATE public.applications SET ${field} = $1, updated_at = CURRENT_TIMESTAMP WHERE application_id = $2`,
        [value, applicationId]
      );
      await client.query(
        `INSERT INTO public.audit_logs (
          employee_id, actor_name, action, entity_type, entity_id,
          field_name, old_value, new_value, occurred_at
        ) VALUES ($1, $2, 'Edited application', 'application', $3, $4, $5, $6, CURRENT_TIMESTAMP)`,
        [employee.employeeId, `${employee.firstName} ${employee.lastName}`, String(applicationId), field, application[field], value]
      );
      application[field] = value;
    }
    await client.query("COMMIT");
    return res.json({ application });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Could not edit application", error);
    return res.status(500).json({ error: "Could not save application changes." });
  } finally {
    client.release();
  }
});

applicationsRouter.post("/applications", requireAuth, async (req, res) => {
  const employee = req.session.employee!;
  const name = cleanText(req.body.name);
  const address = cleanText(req.body.address);
  const telephone = cleanText(req.body.telephone);
  const email = cleanText(req.body.email);
  const packageIdText = String(req.body.packageId ?? "").trim();
  const monthlyFeeText = String(req.body.monthlyFee ?? "").trim();
  const applicationDate = cleanText(req.body.applicationDate);
  const additionalBoxText = String(req.body.additionalBox ?? "0").trim();
  const additionalServiceForCustomerIdText = String(
    req.body.additionalServiceForCustomerId ?? ""
  ).trim();
  // Cash taken across the counter when the form is filled in. The client
  // prefills it from the chosen package; an empty value or a zero means no
  // money changed hands and no payment is recorded.
  const installationFeeSupplied = req.body.installationFee !== undefined;
  const installationFeeText = String(req.body.installationFee ?? "").trim();

  if (!name || !address || !telephone || !email) {
    return res.status(400).json({
      error: "Name, address, telephone, and email are required.",
    });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  if (
    !/^\d+$/.test(packageIdText) ||
    Number(packageIdText) < 1 ||
    Number(packageIdText) > 32767
  ) {
    return res.status(400).json({ error: "Select a valid package." });
  }
  if (
    !/^\d+(\.\d{1,2})?$/.test(monthlyFeeText) ||
    Number(monthlyFeeText) > 999999999999
  ) {
    return res.status(400).json({ error: "Enter a valid monthly fee." });
  }
  if (
    !/^\d+$/.test(additionalBoxText) ||
    Number(additionalBoxText) > 32767
  ) {
    return res.status(400).json({ error: "Enter a valid additional-box count." });
  }
  if (applicationDate && !/^\d{4}-\d{2}-\d{2}$/.test(applicationDate)) {
    return res.status(400).json({ error: "Enter a valid application date." });
  }
  if (
    installationFeeSupplied &&
    installationFeeText !== "" &&
    (!/^\d+(\.\d{1,2})?$/.test(installationFeeText) ||
      Number(installationFeeText) > 999999999999)
  ) {
    return res.status(400).json({ error: "Enter a valid installation fee." });
  }
  if (
    additionalServiceForCustomerIdText &&
    !/^\d+$/.test(additionalServiceForCustomerIdText)
  ) {
    return res.status(400).json({ error: "Choose a valid existing customer." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Validate the foreign key explicitly so users receive a useful 400 error.
    const packageResult = await client.query(
      `SELECT package_id, installation_fee, service_type
       FROM public.packages WHERE package_id = $1;`,
      [Number(packageIdText)]
    );
    if (packageResult.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Selected package does not exist." });
    }

    if (!hasCable(packageResult.rows[0].service_type) && Number(additionalBoxText) > 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Cable boxes require a cable or cable-and-internet package." });
    }

    if (additionalServiceForCustomerIdText) {
      const existingCustomerResult = await client.query(
        `SELECT customer_id
         FROM public.customers
         WHERE customer_id = $1 AND hidden_from_app = FALSE
         FOR UPDATE;`,
        [Number(additionalServiceForCustomerIdText)]
      );
      if (existingCustomerResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Selected existing customer was not found." });
      }
    }

    // The package fee is the default; an explicit value from the counter wins,
    // including an explicit blank when nothing was collected.
    const feeText = installationFeeSupplied
      ? installationFeeText
      : (Number(packageResult.rows[0].installation_fee || 0) + Number(additionalBoxText) * 2500).toFixed(2);
    const collectingFee = feeText !== "" && Number(feeText) > 0;

    // A payment has to say which office took it. Branch staff without an
    // office assigned cannot record money anywhere in this application, and
    // silently dropping the fee would lose it.
    if (collectingFee && employee.role === "branch" && employee.locationId === null) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "Your employee account needs a branch before recording the installation fee.",
      });
    }

    const result = await client.query(
      `
      INSERT INTO public.applications (
        name,
        alias,
        address,
        occupation,
        telephone,
        email,
        id_type,
        id_number,
        package_id,
        monthly_fee,
        application_date,
        adult_channel,
        additional_box,
        additional_service_for_customer_id,
        status,
        submitted_by_employee_id
      )
      VALUES (
        $1, NULLIF($2, ''), $3, NULLIF($4, ''), $5,
        NULLIF($6, ''), NULLIF($7, ''), NULLIF($8, ''),
        $9, $10,
        COALESCE(NULLIF($11, '')::DATE,
          (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::DATE),
        $12, $13, NULLIF($14, '')::INTEGER, 'pending', $15
      )
      RETURNING application_id, status, application_date;
      `,
      [
        name,
        cleanText(req.body.alias),
        address,
        cleanText(req.body.occupation),
        telephone,
        email,
        cleanText(req.body.idType),
        cleanText(req.body.idNumber),
        Number(packageIdText),
        monthlyFeeText,
        applicationDate,
        req.body.adultChannel === true,
        Number(additionalBoxText),
        additionalServiceForCustomerIdText,
        employee.employeeId,
      ]
    );
    const application = result.rows[0];

    await client.query(
      `
      INSERT INTO public.audit_logs (
        employee_id, actor_name, action, entity_type, entity_id,
        field_name, old_value, new_value, occurred_at
      )
      VALUES ($1, $2, 'Created application', 'application', $3,
        'status', NULL, 'pending', CURRENT_TIMESTAMP);
      `,
      [
        employee.employeeId,
        `${employee.firstName} ${employee.lastName}`,
        String(application.application_id),
      ]
    );

    // The installation fee is collected when the application is taken, so it
    // belongs in today's takings for the office that took it - not in the
    // takings for whatever later day somebody gets around to activating the
    // account. It hangs off the application until then.
    //
    // payment_date is today in Jamaica even when the application itself is
    // backdated, because it is the day the money arrived. That matches the
    // rule for every other payment: the date is what happened, and a
    // discrepancy goes in the note rather than in the date.
    let installationPayment = null;
    if (collectingFee) {
      const paymentResult = await client.query(
        `
        INSERT INTO public.payments (
          application_id,
          payment_type,
          amount_paid,
          payment_date,
          location,
          cashier_name,
          recorded_by_employee_id,
          location_id,
          note,
          recorded_at
        )
        VALUES (
          $1, 'Installation Fee', $2,
          (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::DATE,
          $3, $4, $5, $6, $7, CURRENT_TIMESTAMP
        )
        RETURNING payment_id;
        `,
        [
          application.application_id,
          feeText,
          employee.locationName ?? "Unassigned location",
          `${employee.firstName} ${employee.lastName}`,
          employee.employeeId,
          employee.locationId,
          `Installation fee collected with application #${application.application_id}`,
        ]
      );
      const paymentId = Number(paymentResult.rows[0].payment_id);

      // Separate statement on purpose: an UPDATE in the same WITH clause as the
      // INSERT reads the pre-insert snapshot and matches nothing.
      await client.query(
        `
        UPDATE public.payments
        SET receipt_number =
          'SPCL-' || TO_CHAR(payment_date, 'YYYYMMDD') || '-' ||
          LPAD(payment_id::TEXT, 9, '0')
        WHERE payment_id = $1;
        `,
        [paymentId]
      );

      // No ledger entry. Installation is one-off work with no matching charge
      // on the account, exactly as when a cashier records one against an
      // existing customer - crediting it would hand somebody a balance they
      // were never owed. And there is no account to credit yet regardless.
      await client.query(
        `
        INSERT INTO public.audit_logs (
          employee_id, actor_name, action, entity_type, entity_id,
          field_name, old_value, new_value, reason, occurred_at
        )
        VALUES ($1, $2, 'Recorded installation fee with application', 'payment',
          $3, 'amount_paid', NULL, $4, $5, CURRENT_TIMESTAMP);
        `,
        [
          employee.employeeId,
          `${employee.firstName} ${employee.lastName}`,
          String(paymentId),
          feeText,
          `Collected with application #${application.application_id}`,
        ]
      );

      installationPayment = await loadReceipt(client, paymentId);
    }

    await client.query("COMMIT");
    res.status(201).json({ application, installationPayment });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Could not create application:", error);
    res.status(500).json({ error: "Could not create application." });
  } finally {
    client.release();
  }
});

applicationsRouter.patch(
  "/applications/:applicationId/activate",
  requireAuth,
  requireApplicationDecisionRole,
  async (req, res) => {
    const applicationId = parseApplicationId(req, res);
    if (applicationId === null) return;

    const employee = req.session.employee!;
    const requestedCustomerId = req.body.customerId;
    const createNew = req.body.createNew === true;
    const requestedAdditionalServiceForCustomerId =
      req.body.additionalServiceForCustomerId;
    const note = cleanText(req.body.note);
    const requestedActivationDate = cleanText(req.body.activationDate);

    if (note.length > 500) {
      return res.status(400).json({
        error: "The activation note must be 500 characters or fewer.",
      });
    }
    if (
      requestedActivationDate &&
      !/^\d{4}-\d{2}-\d{2}$/.test(requestedActivationDate)
    ) {
      return res.status(400).json({ error: "Choose a valid activation date." });
    }

    if (requestedCustomerId != null && !/^\d+$/.test(String(requestedCustomerId))) {
      return res.status(400).json({ error: "Invalid customer selection." });
    }
    if (
      requestedAdditionalServiceForCustomerId != null &&
      !/^\d+$/.test(String(requestedAdditionalServiceForCustomerId))
    ) {
      return res.status(400).json({ error: "Invalid existing customer selection." });
    }
    if (
      Number(requestedCustomerId != null) +
        Number(createNew) +
        Number(requestedAdditionalServiceForCustomerId != null) >
      1
    ) {
      return res.status(400).json({
        error: "Choose one activation outcome.",
      });
    }

    // OLT information is mandatory to activate a brand-new (non-legacy)
    // application - the same scope as the pole box and port requirement below.
    // The entered ONT location is checked against the live OLT here, before the
    // activation transaction opens, so a new account never goes active on a
    // port that has no ONT answering. The slow CLI read is deliberately kept
    // outside the transaction so it never holds the application row lock.
    const oltName = cleanText(req.body.oltName);
    const oltManagementIp = cleanText(req.body.oltManagementIp);
    let oltTarget: {
      managementIp: string;
      frameNumber: number;
      slotNumber: number;
      ponPortNumber: number;
      ontId: number;
    } | null = null;
    let oltLocation = "";
    let liveOnt: Awaited<ReturnType<typeof readOntFromOlt>> = null;

    const prelim = await pool.query(
      `SELECT legacy_source, status, additional_service_for_customer_id,
              website_reference, website_reference_verified_at
       FROM public.applications
       WHERE application_id = $1;`,
      [applicationId]
    );
    if (prelim.rows.length === 0) {
      return res.status(404).json({ error: "Application not found." });
    }
    const prelimApp = prelim.rows[0];
    if (prelimApp.website_reference && !prelimApp.website_reference_verified_at) {
      return res.status(409).json({ error: "Verify the website payment reference first." });
    }
    if (
      prelimApp.additional_service_for_customer_id != null &&
      requestedAdditionalServiceForCustomerId != null &&
      Number(prelimApp.additional_service_for_customer_id) !==
        Number(requestedAdditionalServiceForCustomerId)
    ) {
      return res.status(409).json({
        error: "This application is assigned to a different existing customer. Reload and try again.",
      });
    }
    const additionalServiceForCustomerId =
      requestedAdditionalServiceForCustomerId != null
        ? Number(requestedAdditionalServiceForCustomerId)
        : prelimApp.additional_service_for_customer_id != null
          ? Number(prelimApp.additional_service_for_customer_id)
          : null;
    const createsServiceAccount = createNew || additionalServiceForCustomerId !== null;

    if (
      (requestedCustomerId != null || createNew) &&
      additionalServiceForCustomerId !== null
    ) {
      return res.status(400).json({ error: "Choose one activation outcome." });
    }

    if (createsServiceAccount) {
      if (!prelimApp.legacy_source) {
        if (!activeStatuses.includes(prelimApp.status)) {
          return res.status(409).json({
            error: "This application has already been decided.",
          });
        }
        if (oltName.length < 2 || oltName.length > 120) {
          return res.status(400).json({
            error: "Enter the OLT name to activate a new application.",
          });
        }
        if (isIP(oltManagementIp) === 0) {
          return res
            .status(400)
            .json({ error: "Enter a valid OLT management IP address." });
        }
        const frame = parseOltWholeNumber(req.body.frameNumber, 255);
        const slot = parseOltWholeNumber(req.body.slotNumber, 255);
        const ponPort = parseOltWholeNumber(req.body.ponPortNumber, 255);
        const ontId = parseOltWholeNumber(req.body.ontId, 4095);
        if ("error" in frame) return res.status(400).json({ error: frame.error });
        if ("error" in slot) return res.status(400).json({ error: slot.error });
        if ("error" in ponPort)
          return res.status(400).json({ error: ponPort.error });
        if ("error" in ontId) return res.status(400).json({ error: ontId.error });

        oltTarget = {
          managementIp: oltManagementIp,
          frameNumber: frame.value,
          slotNumber: slot.value,
          ponPortNumber: ponPort.value,
          ontId: ontId.value,
        };
        oltLocation =
          `${frame.value}/${slot.value}/${ponPort.value}/${ontId.value}`;

        // Keep the submitted management address consistent with inventory.
        const configuredOltResult = await pool.query(
          `SELECT normalized_name, host(management_ip) AS management_ip
           FROM public.olts
           WHERE normalized_name = UPPER(TRIM($1))
             AND is_active = TRUE;`,
          [oltName]
        );
        const configuredOlt = configuredOltResult.rows[0] ?? null;
        if (
          configuredOlt &&
          configuredOlt.management_ip !== oltManagementIp
        ) {
          return res.status(409).json({
            error: `${oltName} already uses management IP ${configuredOlt.management_ip}.`,
          });
        }
        try {
          liveOnt = await readOntFromOlt(oltTarget);
        } catch (error) {
          if (error instanceof OltVerificationError) {
            return res.status(error.kind === "configuration" ? 503 : 502).json({
              error: error.message,
              code: `olt_${error.kind}_error`,
            });
          } else {
            console.error(
              "Could not verify the ONT location during activation:",
              error
            );
            return res.status(502).json({
              error: "Could not reach the OLT to verify the ONT location.",
            });
          }
        }

        if (!liveOnt) {
          return res.status(409).json({
            error:
              `No ONT answers at ${oltName} ${oltLocation}. ` +
              "Enter the correct OLT location, then activate.",
          });
        }
      }
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Lock the application for the entire decision so it cannot be activated
      // by two employees at once.
      const applicationResult = await client.query(
        `SELECT * FROM public.applications WHERE application_id = $1 FOR UPDATE;`,
        [applicationId]
      );
      const application = applicationResult.rows[0];
      if (!application) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Application not found." });
      }
      if (application.website_reference && !application.website_reference_verified_at) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Verify the website payment reference first." });
      }
      const pendingRefund = await client.query("SELECT 1 FROM public.application_refunds WHERE application_id = $1 AND status = 'pending'", [applicationId]);
      if (pendingRefund.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Review the pending refund before changing this application." });
      }
      if (!isImportedDecisionAllowed(application)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "Only imported 2026 Match Review applications can be decided.",
        });
      }
      if (!activeStatuses.includes(application.status)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "This application has already been decided.",
        });
      }

      const packageIdText = String(
        req.body.packageId ?? application.package_id ?? ""
      ).trim();
      const monthlyFeeText = String(
        req.body.monthlyFee ?? application.monthly_fee ?? ""
      ).trim();
      const poleBoxNumber =
        cleanText(req.body.poleBoxNumber) || application.pole_box_number || "";
      const portNumber =
        cleanText(req.body.portNumber) || application.port_number || "";

      // Package and rate are confirmed at activation time because installation
      // details may have changed since the application was submitted.
      if (!/^\d+$/.test(packageIdText)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Select a valid package." });
      }
      if (
        !/^\d+(\.\d{1,2})?$/.test(monthlyFeeText) ||
        Number(monthlyFeeText) > 999999999999
      ) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Enter a valid monthly fee." });
      }
      if (!application.legacy_source && createsServiceAccount && (!poleBoxNumber || !portNumber)) {
        // Imported rows may lack installation data. New applications must have
        // both values before an account can go live.
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Pole box and port are required to activate a new application.",
        });
      }
      // New service accounts require a live ONT verification at every location.
      if (
        !application.legacy_source &&
        createsServiceAccount &&
        (!oltTarget || !liveOnt)
      ) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error:
            "OLT information is required to activate a new application, and its ONT location must verify against the live OLT.",
        });
      }

      const packageResult = await client.query(
        `SELECT package_id, service_type FROM public.packages WHERE package_id = $1;`,
        [Number(packageIdText)]
      );
      if (packageResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Selected package does not exist." });
      }

      // Register newly used pole-box numbers in the MVP 4 inventory. Existing
      // legacy spelling is preserved while the generated normalized key avoids
      // duplicate boxes that differ only by case or surrounding spaces.
      if (poleBoxNumber) {
        await client.query(
          `
          INSERT INTO public.pole_boxes (box_number, notes, created_by_employee_id)
          VALUES ($1, 'Added during customer activation', $2)
          ON CONFLICT (normalized_box_number) DO NOTHING;
          `,
          [poleBoxNumber, employee.employeeId]
        );
      }

      let customerId: number;
      let createdCustomer = false;
      let oltMappingResult:
        | {
            oltName: string;
            location: string;
            ontSerial: string | null;
            descriptionMatches: boolean | null;
            liveControlFlag: "active" | "deactivated" | null;
            liveRunState: "online" | "offline" | null;
            verificationMethod: "live";
            descriptionOverrideApplied: boolean;
          }
        | null = null;

      if (requestedCustomerId != null) {
        // Match Review can link to the suggested existing customer instead of
        // creating a duplicate account.
        customerId = Number(requestedCustomerId);
        const customerResult = await client.query(
          `SELECT customer_id FROM public.customers WHERE customer_id = $1 FOR UPDATE;`,
          [customerId]
        );
        if (customerResult.rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: "Selected customer not found." });
        }
      } else {
        if (application.suggested_customer_id && !createsServiceAccount) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            error: "Review the suggested customer before creating a duplicate.",
            suggestedCustomerId: application.suggested_customer_id,
          });
        }

        let accountGroupId: number | null = null;
        if (additionalServiceForCustomerId !== null) {
          const existingCustomerResult = await client.query(
            `SELECT customer_id, name, account_group_id
             FROM public.customers
             WHERE customer_id = $1 AND hidden_from_app = FALSE
             FOR UPDATE;`,
            [additionalServiceForCustomerId]
          );
          const existingCustomer = existingCustomerResult.rows[0];
          if (!existingCustomer) {
            await client.query("ROLLBACK");
            return res.status(404).json({
              error: "The customer selected for this additional service was not found.",
            });
          }

          accountGroupId = existingCustomer.account_group_id;
          if (!accountGroupId) {
            const groupResult = await client.query(
              `INSERT INTO public.customer_account_groups (
                 display_name, created_by_employee_id
               ) VALUES ($1, $2)
               RETURNING account_group_id;`,
              [existingCustomer.name || application.name, employee.employeeId]
            );
            accountGroupId = Number(groupResult.rows[0].account_group_id);
            await client.query(
              `UPDATE public.customers
               SET account_group_id = $1
               WHERE customer_id = $2;`,
              [accountGroupId, additionalServiceForCustomerId]
            );
          }
        }

        // Legacy imports supplied customer IDs manually, so synchronize the
        // sequence under an advisory lock before allocating the next ID.
        await client.query("SELECT pg_advisory_xact_lock(834201);");
        await client.query(`
          SELECT SETVAL(
            'public.customer_id_seq',
            GREATEST(
              (SELECT COALESCE(MAX(customer_id), 1) FROM public.customers),
              (SELECT last_value FROM public.customer_id_seq)
            ),
            TRUE
          );
        `);
        const nextIdResult = await client.query(
          `SELECT NEXTVAL('public.customer_id_seq')::INTEGER AS customer_id;`
        );
        customerId = nextIdResult.rows[0].customer_id;

        await client.query(
          `
          INSERT INTO public.customers (
            customer_id, name, address, occupation, telephone, email,
            id_type, id_number, package_id, legacy_package_id, monthly_fee,
            application_date, activation_date, status, adult_channel,
            pole_box_number, port_number, legacy_alias_notes,
            legacy_card_number, legacy_additional_box_notes, account_group_id, additional_cable_boxes
          )
          VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11,
            $12,
            COALESCE(
              NULLIF($13, '')::DATE,
              (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::DATE
            ),
            'active', $14, $15, $16, $17, $18,
            CASE WHEN $19::SMALLINT > 0 THEN $19::TEXT ELSE NULL END,
            $20, $21
          );
          `,
          [
            customerId,
            application.name,
            application.address,
            application.occupation,
            application.telephone,
            application.email,
            application.id_type,
            application.id_number,
            Number(packageIdText),
            application.legacy_package_id,
            monthlyFeeText,
            application.application_date,
            requestedActivationDate,
            application.adult_channel,
            poleBoxNumber || null,
            portNumber || null,
            application.alias,
            application.legacy_card_number,
            application.additional_box,
            accountGroupId,
            hasCable(packageResult.rows[0].service_type) ? Math.max(0, Number(application.additional_box) || 0) : 0,
          ]
        );
        // Billing generates charges from effective-dated rates, not the profile
        // fee. Keep this in the activation transaction so an account cannot go
        // live without its initial billing rate. Read the stored activation date
        // to use the same Jamaica-date default and any confirmed custom fee.
        await client.query(
          `INSERT INTO public.customer_rate_history (
             customer_id, package_id, monthly_fee, effective_date, reason,
             changed_by_employee_id, is_legacy_estimate, source_key
           )
           SELECT customer_id, package_id, monthly_fee, activation_date,
                  $2, $3, FALSE, 'activation-rate:' || customer_id::TEXT
           FROM public.customers WHERE customer_id = $1;`,
          [customerId, `Initial rate at activation from application #${applicationId}`, employee.employeeId],
        );
        createdCustomer = true;

        // A newly activated customer starts its permanent history at Active.
        await insertStatusHistory(client, {
          customerId,
          fromStatus: null,
          toStatus: "active",
          reason: note || `Activated from application #${applicationId}`,
          employeeId: employee.employeeId,
          applicationId,
          effectiveDate: requestedActivationDate,
        });

        await client.query(
          `
          INSERT INTO public.audit_logs (
            employee_id, actor_name, action, entity_type, entity_id,
            field_name, old_value, new_value, reason, occurred_at
          )
          VALUES (
            $1, $2, 'Activated customer account', 'customer', $3,
            'status', NULL, 'active', $4, CURRENT_TIMESTAMP
          );
          `,
          [
            employee.employeeId,
            `${employee.firstName} ${employee.lastName}`,
            String(customerId),
            note || `Activated from application #${applicationId}`,
          ]
        );

        // Store the live-verified mapping and serial for every location.
        if (oltTarget && liveOnt) {
          let oltRow = await client.query(
            `SELECT olt_id, host(management_ip) AS management_ip
             FROM public.olts
             WHERE normalized_name = UPPER(TRIM($1))
             FOR UPDATE;`,
            [oltName]
          );
          if (
            oltRow.rows.length > 0 &&
            oltRow.rows[0].management_ip !== oltManagementIp
          ) {
            await client.query("ROLLBACK");
            return res.status(409).json({
              error: `${oltName} already uses management IP ${oltRow.rows[0].management_ip}.`,
            });
          }
          if (oltRow.rows.length === 0) {
            oltRow = await client.query(
              `INSERT INTO public.olts (name, management_ip, created_by_employee_id)
               VALUES ($1, $2::INET, $3)
               RETURNING olt_id, host(management_ip) AS management_ip;`,
              [oltName, oltManagementIp, employee.employeeId]
            );
          }
          const oltId = oltRow.rows[0].olt_id;

          const locationHolder = await client.query(
            `SELECT holder.customer_id, holder.name, holder.status
             FROM public.customer_ont_assignments occupying
             JOIN public.customers holder
               ON holder.customer_id = occupying.customer_id
             WHERE occupying.ended_at IS NULL
               AND occupying.olt_id = $1
               AND occupying.frame_number = $2
               AND occupying.slot_number = $3
               AND occupying.pon_port_number = $4
               AND occupying.ont_id = $5
             LIMIT 1;`,
            [
              oltId,
              oltTarget.frameNumber,
              oltTarget.slotNumber,
              oltTarget.ponPortNumber,
              oltTarget.ontId,
            ]
          );
          if (locationHolder.rows.length > 0) {
            await client.query("ROLLBACK");
            const holder = locationHolder.rows[0];
            return res.status(409).json({
              error:
                `${oltName} ${oltLocation} is already assigned to customer ` +
                `#${holder.customer_id} ${holder.name} ` +
                `(${String(holder.status).replace(/_/g, " ")}). ` +
                "Release it from that customer, then activate.",
            });
          }

          const serial = liveOnt?.ontSerial ?? null;
          if (serial) {
            const serialHolder = await client.query(
              `SELECT holder.customer_id, holder.name
               FROM public.customer_ont_assignments occupying
               JOIN public.customers holder
                 ON holder.customer_id = occupying.customer_id
               WHERE occupying.ended_at IS NULL
                 AND occupying.ont_serial IS NOT NULL
                 AND UPPER(TRIM(occupying.ont_serial)) = UPPER(TRIM($1))
               LIMIT 1;`,
              [serial]
            );
            if (serialHolder.rows.length > 0) {
              await client.query("ROLLBACK");
              const holder = serialHolder.rows[0];
              return res.status(409).json({
                error:
                  `ONT serial ${serial} is already assigned to customer ` +
                  `#${holder.customer_id} ${holder.name}. ` +
                  "Release it from that customer, then activate.",
              });
            }
          }

          const descriptionMatches =
            liveOnt
              ? !!liveOnt.description &&
                  normalizeExactCustomerName(liveOnt.description) ===
                  normalizeExactCustomerName(application.name)
              : null;
          const mappingStatus = "verified";
          const approvedDescriptionOverride = null;
          const descriptionOverrideReason = null;

          await client.query(
            `INSERT INTO public.customer_ont_assignments (
               customer_id, olt_id, frame_number, slot_number,
               pon_port_number, ont_id, ont_serial, source, mapping_status,
               ont_description_override, description_override_reason,
               description_overridden_at, description_overridden_by_employee_id,
               verified_at, verified_by_employee_id,
               created_by_employee_id, updated_by_employee_id
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7, 'manual', $8,
               $9, $10,
               CASE WHEN $9::TEXT IS NOT NULL THEN CURRENT_TIMESTAMP ELSE NULL END,
               CASE WHEN $9::TEXT IS NOT NULL THEN $11::BIGINT ELSE NULL END,
               CASE WHEN $8 = 'verified' THEN CURRENT_TIMESTAMP ELSE NULL END,
               CASE WHEN $8 = 'verified' THEN $11::BIGINT ELSE NULL END,
               $11, $11
             );`,
            [
              customerId,
              oltId,
              oltTarget.frameNumber,
              oltTarget.slotNumber,
              oltTarget.ponPortNumber,
              oltTarget.ontId,
              serial,
              mappingStatus,
              approvedDescriptionOverride,
              descriptionOverrideReason,
              employee.employeeId,
            ]
          );

          await client.query(
            `
            INSERT INTO public.audit_logs (
              employee_id, actor_name, action, entity_type, entity_id,
              field_name, old_value, new_value, reason, occurred_at
            )
            VALUES ($1, $2, 'Added customer OLT information', 'customer', $3,
              'network_access', NULL, $4, $5, CURRENT_TIMESTAMP);
            `,
            [
              employee.employeeId,
              `${employee.firstName} ${employee.lastName}`,
              String(customerId),
              JSON.stringify({
                oltName,
                oltLocation,
                ontSerial: serial,
                mappingStatus,
                liveControlFlag: liveOnt?.controlFlag ?? null,
                liveRunState: liveOnt?.runState ?? null,
                descriptionMatches,
                approvedDescriptionOverride,
                verificationMethod: "live",
              }),
              `Verified live during activation of application #${applicationId}`,
            ]
          );

          oltMappingResult = {
            oltName,
            location: oltLocation,
            ontSerial: serial,
            descriptionMatches,
            liveControlFlag: liveOnt?.controlFlag ?? null,
            liveRunState: liveOnt?.runState ?? null,
            verificationMethod: "live",
            descriptionOverrideApplied: !!approvedDescriptionOverride,
          };
        }
      }

      // Preserve the application as Serviced and link it to the resulting
      // customer. The old application is never deleted after activation.
      await client.query(
        `
        UPDATE public.applications
        SET
          status = 'serviced',
          customer_id = $1,
          suggested_customer_id = $1,
          package_id = $2,
          monthly_fee = $3,
          pole_box_number = NULLIF($4, ''),
          port_number = NULLIF($5, ''),
          activation_date = COALESCE(
            NULLIF($6, '')::DATE,
            (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::DATE
          ),
          serviced_by_employee_id = $7,
          serviced_at = CURRENT_TIMESTAMP,
          additional_service_for_customer_id = COALESCE(
            additional_service_for_customer_id,
            $9::INTEGER
          ),
          updated_at = CURRENT_TIMESTAMP
        WHERE application_id = $8;
        `,
        [
          customerId,
          Number(packageIdText),
          monthlyFeeText,
          poleBoxNumber,
          portNumber,
          requestedActivationDate,
          employee.employeeId,
          applicationId,
          additionalServiceForCustomerId,
        ]
      );

      // Hand the installation fee to the account it was always for. The same
      // payment row is re-pointed rather than copied, so the receipt number
      // the applicant is holding stays valid, the day's takings do not move,
      // and it lands in the customer's history as their first payment - dated
      // when the money was actually taken.
      //
      // No ledger entry is posted here for the same reason none was posted
      // when it was collected: installation has no matching charge.
      const installationResult = await client.query(
        `
        UPDATE public.payments
        SET customer_id = $1
        WHERE application_id = $2
          AND customer_id IS NULL
          AND voided_at IS NULL
        RETURNING payment_id, amount_paid, receipt_number;
        `,
        [customerId, applicationId]
      );
      const installationPayment = installationResult.rows[0] ?? null;

      if (installationPayment) {
        await client.query(
          `
          INSERT INTO public.audit_logs (
            employee_id, actor_name, action, entity_type, entity_id,
            field_name, old_value, new_value, reason, occurred_at
          )
          VALUES ($1, $2, 'Assigned installation fee to activated customer',
            'payment', $3, 'customer_id', NULL, $4, $5, CURRENT_TIMESTAMP);
          `,
          [
            employee.employeeId,
            `${employee.firstName} ${employee.lastName}`,
            String(installationPayment.payment_id),
            String(customerId),
            `Collected on application #${applicationId}; receipt ${installationPayment.receipt_number}`,
          ]
        );
      }

      await client.query(
        `
        INSERT INTO public.audit_logs (
          employee_id, actor_name, action, entity_type, entity_id,
          field_name, old_value, new_value, reason, occurred_at
        )
        VALUES ($1, $2, $3, 'application', $4,
          'status', $5, 'serviced', NULLIF($6, ''), CURRENT_TIMESTAMP);
        `,
        [
          employee.employeeId,
          `${employee.firstName} ${employee.lastName}`,
          createdCustomer
            ? additionalServiceForCustomerId !== null
              ? "Activated application and added service account"
              : "Activated application and created customer"
            : "Activated application and linked customer",
          String(applicationId),
          application.status,
          note,
        ]
      );

      // Customer creation/linking, application servicing, history, and both
      // audit entries succeed or roll back together.
      await client.query("COMMIT");
      res.json({
        applicationId,
        customerId,
        createdCustomer,
        additionalService: additionalServiceForCustomerId !== null,
        accountGroupCustomerId: additionalServiceForCustomerId,
        status: "serviced",
        installationPayment,
        oltMapping: oltMappingResult,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      if (
        typeof error === "object" &&
        error &&
        "code" in error &&
        error.code === "23505"
      ) {
        // A concurrent activation claimed this OLT location or ONT serial
        // between the live read and the transaction commit.
        return res.status(409).json({
          error:
            "That OLT location or ONT serial was assigned to another customer moments ago. Reload and try again.",
        });
      }
      console.error("Could not activate application:", error);
      res.status(500).json({ error: "Could not activate application." });
    } finally {
      client.release();
    }
  }
);

// Confirm that an application belongs to a customer who already exists.
//
// This is not an activation. No customer is created, and the customer named
// here is not modified in any way - not their address, package, rate, status,
// activation date or billing. The only thing that changes is the application:
// it records which customer it turned out to be, and leaves the work queue.
applicationsRouter.patch(
  "/applications/:applicationId/confirm-match",
  requireAuth,
  requireApplicationDecisionRole,
  async (req, res) => {
    const applicationId = parseApplicationId(req, res);
    if (applicationId === null) return;

    const note = cleanText(req.body.note);
    // The reviewer may confirm against a customer they found themselves rather
    // than the suggested one; falling back to the suggestion covers the
    // ordinary case of agreeing with it.
    const requestedCustomerId = String(req.body.customerId ?? "").trim();
    if (requestedCustomerId && !/^\d+$/.test(requestedCustomerId)) {
      return res.status(400).json({ error: "Invalid customer ID." });
    }

    const employee = req.session.employee!;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const applicationResult = await client.query(
        `
        SELECT status, legacy_source, application_date, suggested_customer_id
        FROM public.applications
        WHERE application_id = $1
        FOR UPDATE;
        `,
        [applicationId]
      );
      const application = applicationResult.rows[0];
      if (!application) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Application not found." });
      }
      const pendingRefund = await client.query("SELECT 1 FROM public.application_refunds WHERE application_id = $1 AND status = 'pending'", [applicationId]);
      if (pendingRefund.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Review the pending refund before changing this application." });
      }
      if (!isImportedDecisionAllowed(application)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "This imported application is kept as historical evidence.",
        });
      }
      if (!activeStatuses.includes(application.status)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "This application has already been decided.",
        });
      }

      const customerId = requestedCustomerId
        ? Number(requestedCustomerId)
        : application.suggested_customer_id;

      if (customerId == null) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Choose the existing customer this applicant matches.",
        });
      }

      const customerResult = await client.query(
        `SELECT customer_id, name FROM public.customers WHERE customer_id = $1;`,
        [customerId]
      );
      if (customerResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Selected customer not found." });
      }

      await client.query(
        `
        UPDATE public.applications
        SET
          status = 'confirmed_existing',
          customer_id = $1,
          suggested_customer_id = COALESCE(suggested_customer_id, $1),
          match_confirmed_by_employee_id = $2,
          match_confirmed_at = CURRENT_TIMESTAMP,
          closure_reason = NULLIF($3, ''),
          updated_at = CURRENT_TIMESTAMP
        WHERE application_id = $4;
        `,
        [customerId, employee.employeeId, note, applicationId]
      );

      // The one thing that does follow the applicant to the existing customer:
      // money already taken from them. If the counter collected an installation
      // fee on this application, it moves to that customer's payment history
      // rather than sitting against an application nobody will ever activate.
      // Nothing is charged and no balance moves - installation never posts to
      // the ledger.
      const installationResult = await client.query(
        `
        UPDATE public.payments
        SET customer_id = $1
        WHERE application_id = $2
          AND customer_id IS NULL
          AND voided_at IS NULL
        RETURNING payment_id, amount_paid, receipt_number;
        `,
        [customerId, applicationId]
      );
      const installationPayment = installationResult.rows[0] ?? null;

      if (installationPayment) {
        await client.query(
          `
          INSERT INTO public.audit_logs (
            employee_id, actor_name, action, entity_type, entity_id,
            field_name, old_value, new_value, reason, occurred_at
          )
          VALUES ($1, $2, 'Assigned installation fee to matched customer',
            'payment', $3, 'customer_id', NULL, $4, $5, CURRENT_TIMESTAMP);
          `,
          [
            employee.employeeId,
            `${employee.firstName} ${employee.lastName}`,
            String(installationPayment.payment_id),
            String(customerId),
            `Collected on application #${applicationId}; receipt ${installationPayment.receipt_number}`,
          ]
        );
      }

      await client.query(
        `
        INSERT INTO public.audit_logs (
          employee_id, actor_name, action, entity_type, entity_id,
          field_name, old_value, new_value, reason, occurred_at
        )
        VALUES ($1, $2, 'Confirmed application matches existing customer',
          'application', $3, 'status', $4, 'confirmed_existing',
          NULLIF($5, ''), CURRENT_TIMESTAMP);
        `,
        [
          employee.employeeId,
          `${employee.firstName} ${employee.lastName}`,
          String(applicationId),
          application.status,
          note || `Confirmed as existing customer #${customerId}`,
        ]
      );

      await client.query("COMMIT");
      res.json({
        applicationId,
        customerId,
        customerName: customerResult.rows[0].name,
        status: "confirmed_existing",
        installationPayment,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Could not confirm application match:", error);
      res.status(500).json({ error: "Could not confirm the match." });
    } finally {
      client.release();
    }
  }
);

// Undo a confirmation made against the wrong customer. Returns the application
// to the review queue; nothing else was ever changed, so there is nothing else
// to put back.
applicationsRouter.patch(
  "/applications/:applicationId/reopen-match",
  requireAuth,
  requireApplicationDecisionRole,
  async (req, res) => {
    const applicationId = parseApplicationId(req, res);
    if (applicationId === null) return;

    const reason = cleanText(req.body.reason);
    if (reason.length < 3 || reason.length > 500) {
      return res.status(400).json({
        error: "Give a reason of 3 to 500 characters for reopening this match.",
      });
    }

    const employee = req.session.employee!;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const applicationResult = await client.query(
        `
        SELECT status, customer_id
        FROM public.applications
        WHERE application_id = $1
        FOR UPDATE;
        `,
        [applicationId]
      );
      const application = applicationResult.rows[0];
      if (!application) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Application not found." });
      }
      if (application.status !== "confirmed_existing") {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "Only a confirmed match can be reopened.",
        });
      }

      // customer_id is cleared because the confirmation is what put it there.
      // suggested_customer_id stays, so the reviewer sees the same suggestion
      // they saw the first time.
      await client.query(
        `
        UPDATE public.applications
        SET
          status = 'match_review',
          customer_id = NULL,
          match_confirmed_by_employee_id = NULL,
          match_confirmed_at = NULL,
          closure_reason = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE application_id = $1;
        `,
        [applicationId]
      );

      // A confirmation against the wrong person also put this application's
      // installation fee on the wrong customer's history. Take it back to the
      // application, where the next reviewer's decision will place it again.
      const detachedResult = await client.query(
        `
        UPDATE public.payments
        SET customer_id = NULL
        WHERE application_id = $1
          AND voided_at IS NULL
        RETURNING payment_id, receipt_number;
        `,
        [applicationId]
      );
      const detachedPayment = detachedResult.rows[0] ?? null;

      if (detachedPayment) {
        await client.query(
          `
          INSERT INTO public.audit_logs (
            employee_id, actor_name, action, entity_type, entity_id,
            field_name, old_value, new_value, reason, occurred_at
          )
          VALUES ($1, $2, 'Removed installation fee from reopened match',
            'payment', $3, 'customer_id', $4, NULL, $5, CURRENT_TIMESTAMP);
          `,
          [
            employee.employeeId,
            `${employee.firstName} ${employee.lastName}`,
            String(detachedPayment.payment_id),
            String(application.customer_id ?? ""),
            reason,
          ]
        );
      }

      await client.query(
        `
        INSERT INTO public.audit_logs (
          employee_id, actor_name, action, entity_type, entity_id,
          field_name, old_value, new_value, reason, occurred_at
        )
        VALUES ($1, $2, 'Reopened a confirmed application match',
          'application', $3, 'status', 'confirmed_existing', 'match_review',
          $4, CURRENT_TIMESTAMP);
        `,
        [
          employee.employeeId,
          `${employee.firstName} ${employee.lastName}`,
          String(applicationId),
          reason,
        ]
      );

      await client.query("COMMIT");
      res.json({ applicationId, status: "match_review" });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Could not reopen application match:", error);
      res.status(500).json({ error: "Could not reopen the match." });
    } finally {
      client.release();
    }
  }
);

applicationsRouter.patch(
  "/applications/:applicationId/close",
  requireAuth,
  requireApplicationDecisionRole,
  async (req, res) => {
    const applicationId = parseApplicationId(req, res);
    if (applicationId === null) return;

    const status = cleanText(req.body.status);
    const reason = cleanText(req.body.reason);
    if (!['cancelled', 'declined'].includes(status)) {
      return res.status(400).json({
        error: "Choose cancelled or declined.",
      });
    }

    const employee = req.session.employee!;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const applicationResult = await client.query(
        `
        SELECT status, legacy_source, application_date
        FROM public.applications
        WHERE application_id = $1
        FOR UPDATE;
        `,
        [applicationId]
      );
      const application = applicationResult.rows[0];
      if (!application) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Application not found." });
      }
      const pendingRefund = await client.query("SELECT 1 FROM public.application_refunds WHERE application_id = $1 AND status = 'pending'", [applicationId]);
      if (pendingRefund.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Review the pending refund before changing this application." });
      }
      if (!isImportedDecisionAllowed(application)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "Only imported 2026 Match Review applications can be decided.",
        });
      }
      if (!activeStatuses.includes(application.status)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "This application has already been decided.",
        });
      }

      const collected = await client.query(`SELECT 1 FROM public.payments WHERE application_id = $1
        AND voided_at IS NULL AND amount_paid > 0 AND application_refund_id IS NULL FOR UPDATE`, [applicationId]);
      if (collected.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "This application has a collected payment. Request a refund instead of closing it." });
      }

      await client.query(
        `
        UPDATE public.applications
        SET
          status = $1,
          closure_reason = NULLIF($2, ''),
          closed_by_employee_id = $3,
          closed_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE application_id = $4;
        `,
        [status, reason, employee.employeeId, applicationId]
      );

      await client.query(
        `
        INSERT INTO public.audit_logs (
          employee_id, actor_name, action, entity_type, entity_id,
          field_name, old_value, new_value, reason, occurred_at
        )
        VALUES ($1, $2, $3, 'application', $4,
          'status', $5, $6, NULLIF($7, ''), CURRENT_TIMESTAMP);
        `,
        [
          employee.employeeId,
          `${employee.firstName} ${employee.lastName}`,
          status === "cancelled" ? "Cancelled application" : "Declined application",
          String(applicationId),
          application.status,
          status,
          reason,
        ]
      );

      await client.query("COMMIT");
      res.json({ applicationId, status });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Could not close application:", error);
      res.status(500).json({ error: "Could not close application." });
    } finally {
      client.release();
    }
  }
);

/**
 * Sends an application out to a technician to be installed.
 *
 * The installation rides the service-ticket rail (migration 079) rather than
 * getting a workflow of its own, so it inherits the technician's queue, the
 * ten-job latch, 'unresolved' and the history table without any of them being
 * written a second time.
 *
 * What the technician can do with it is deliberately narrow: go, install,
 * mark it done. They do not record pole box or port - the boxes are not
 * numbered yet, so there is nothing true to record - and they cannot service
 * the application. Servicing mints a customer ID, takes the installation fee
 * and runs the OLT mapping, none of which belongs on a phone in a yard. The
 * office does that afterwards, from the report.
 */
applicationsRouter.post(
  "/applications/:applicationId/dispatch",
  requireAuth,
  async (req, res) => {
    const employee = req.session.employee!;
    const { applicationId } = req.params;

    if (typeof applicationId !== "string" || !/^\d+$/.test(applicationId)) {
      return res.status(400).json({ error: "Invalid application ID." });
    }

    const assigneeText = String(req.body?.assignedEmployeeId ?? "").trim();
    if (!/^\d+$/.test(assigneeText)) {
      return res.status(400).json({ error: "Choose a technician." });
    }
    const assignedEmployeeId = Number(assigneeText);

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const applicationResult = await client.query(
        `SELECT application_id, name, address, status, website_reference, website_reference_verified_at
         FROM public.applications
         WHERE application_id = $1
         FOR UPDATE;`,
        [Number(applicationId)]
      );
      const application = applicationResult.rows[0];

      if (!application) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Application not found." });
      }

      // Only something still waiting to be installed can be sent out. A
      // serviced application already has a customer; a declined or cancelled
      // one should not have anybody driving to it.
      if (application.website_reference && !application.website_reference_verified_at) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Verify the website payment reference first." });
      }
      const pendingRefund = await client.query("SELECT 1 FROM public.application_refunds WHERE application_id = $1 AND status = 'pending'", [applicationId]);
      if (pendingRefund.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Review the pending refund before dispatching this application." });
      }
      if (application.status !== "pending") {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: `This application is ${application.status.replace(/_/g, " ")}, so there is nothing to install.`,
        });
      }

      const technicianResult = await client.query(
        `SELECT employee_id, first_name, last_name
         FROM public.employees
         WHERE employee_id = $1 AND is_active = TRUE AND role IN ('technician', 'engineer');`,
        [assignedEmployeeId]
      );
      const technician = technicianResult.rows[0];

      if (!technician) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Selected technician is unavailable." });
      }

      // The installation cap, which is separate from the repair one: somebody
      // full of repairs can still be sent out to install.
      const queue = await readTechnicianQueue(client, assignedEmployeeId, "installation");

      if (queue && !queue.canTakeWork) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: queueFullMessage(queue) });
      }

      // The partial unique index from migration 079 refuses a second open
      // installation for the same application; this turns that into a
      // sentence rather than a constraint violation.
      const openResult = await client.query(
        `SELECT service_ticket_id FROM public.service_tickets
         WHERE application_id = $1 AND job_type = 'installation'
           AND status IN ('assigned', 'in_progress');`,
        [Number(applicationId)]
      );

      if (openResult.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "This application is already out with a technician.",
        });
      }

      // A job a technician handed back (migration 085) is still sitting there,
      // open and unassigned. Sending it out again re-uses that ticket rather
      // than opening a second one beside it - otherwise every hand-back would
      // leave an orphan open installation behind, and the history of why the
      // first technician gave it up would end up on a ticket nobody looks at.
      const handedBackResult = await client.query(
        `SELECT service_ticket_id FROM public.service_tickets
         WHERE application_id = $1 AND job_type = 'installation' AND status = 'open'
         ORDER BY service_ticket_id DESC
         LIMIT 1
         FOR UPDATE;`,
        [Number(applicationId)]
      );
      const handedBack = handedBackResult.rows[0];

      const ticketResult = handedBack
        ? await client.query(
            // The trigger from migration 085 clears the hand-back label as
            // soon as the ticket has a technician again.
            `UPDATE public.service_tickets
             SET status = 'assigned', assigned_employee_id = $1,
                 updated_by_employee_id = $2, updated_at = CURRENT_TIMESTAMP
             WHERE service_ticket_id = $3
             RETURNING *;`,
            [assignedEmployeeId, employee.employeeId, handedBack.service_ticket_id]
          )
        : await client.query(
            `
            INSERT INTO public.service_tickets (
              application_id, job_type, issue_summary, priority, status,
              reported_date, assigned_employee_id,
              created_by_employee_id, updated_by_employee_id
            ) VALUES (
              $1, 'installation', $2, 'normal', 'assigned',
              (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::DATE, $3, $4, $4
            )
            RETURNING *;
            `,
            [
              Number(applicationId),
              `Install service for ${application.name}`,
              assignedEmployeeId,
              employee.employeeId,
            ]
          );
      const ticket = ticketResult.rows[0];

      await client.query(
        `INSERT INTO public.service_ticket_history
          (service_ticket_id, event_type, from_status, to_status, note, changed_by_employee_id)
         VALUES ($1, $2, $3, 'assigned', $4, $5);`,
        [
          ticket.service_ticket_id,
          handedBack ? "status_changed" : "created",
          handedBack ? "open" : null,
          `Installation sent to ${technician.first_name} ${technician.last_name}`,
          employee.employeeId,
        ]
      );

      await client.query(
        `INSERT INTO public.audit_logs
          (employee_id, actor_name, action, entity_type, entity_id, field_name, new_value, reason)
         VALUES ($1, $2, 'Sent application for installation', 'application', $3, 'installation', $4, $5);`,
        [
          employee.employeeId,
          `${employee.firstName} ${employee.lastName}`,
          String(applicationId),
          `${technician.first_name} ${technician.last_name}`,
          `Install service for ${application.name}`,
        ]
      );

      await client.query("COMMIT");

      res.status(201).json({
        ticket,
        message: `Sent to ${technician.first_name} ${technician.last_name}.`,
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("Could not dispatch the installation:", error);
      res.status(500).json({ error: "Could not send this to a technician." });
    } finally {
      client.release();
    }
  }
);

/**
 * Changes an installation that is still out: who is going, when, or both.
 *
 * Moving it leaves the first technician's phone on their next refresh and
 * appears on the second's, and the latch trigger (migration 079) re-reads
 * both queues. Rescheduling it - the applicant rang the office rather than
 * the technician - stamps the agreed time on it (migration 080); the job
 * stays where it is, now with a badge saying when. Both at once is the
 * "Andre is off tomorrow, Devon will do the nine o'clock" case.
 *
 * Only while it is out - assigned or in progress. Once it is done or failed
 * there is nothing to move; a failed one is re-sent from scratch instead,
 * which keeps the record of who could not get in the first time.
 *
 * Head Office and admin only, the same people who can decide an application.
 * Branch staff can see where a job is; changing who is driving to it is a
 * dispatch decision.
 */
applicationsRouter.patch(
  "/applications/:applicationId/dispatch",
  requireApplicationDecisionRole,
  async (req, res) => {
    const employee = req.session.employee!;
    const { applicationId } = req.params;

    if (typeof applicationId !== "string" || !/^\d+$/.test(applicationId)) {
      return res.status(400).json({ error: "Invalid application ID." });
    }

    const assigneeText = String(req.body?.assignedEmployeeId ?? "").trim();
    const moving = assigneeText !== "";
    if (moving && !/^\d+$/.test(assigneeText)) {
      return res.status(400).json({ error: "Choose a technician." });
    }
    const assignedEmployeeId = moving ? Number(assigneeText) : null;

    const rescheduleRequested =
      req.body?.rescheduledFor !== undefined && req.body?.rescheduledFor !== null && req.body?.rescheduledFor !== "";
    const rescheduledFor = rescheduleRequested ? parseAppointment(req.body.rescheduledFor) : null;

    if (rescheduleRequested && rescheduledFor === null) {
      return res.status(400).json({ error: APPOINTMENT_ERROR });
    }
    if (!moving && !rescheduleRequested) {
      return res.status(400).json({ error: "Choose a technician, a new time, or both." });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // Locked, so a technician tapping Start on their phone at the same
      // moment cannot have that write land on a row that has just been
      // handed to somebody else.
      const ticketResult = await client.query(
        `SELECT t.service_ticket_id, t.status, t.assigned_employee_id,
                CONCAT_WS(' ', e.first_name, e.last_name) AS current_name
         FROM public.service_tickets t
         LEFT JOIN public.employees e ON e.employee_id = t.assigned_employee_id
         WHERE t.application_id = $1
           AND t.job_type = 'installation'
           AND t.status IN ('assigned', 'in_progress')
         FOR UPDATE OF t;`,
        [Number(applicationId)]
      );
      const ticket = ticketResult.rows[0];

      if (!ticket) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "This application is not out with a technician right now.",
        });
      }

      // A move to the person who already has it is not a move. It is still a
      // valid request if a new time came with it.
      const actuallyMoving = moving && Number(ticket.assigned_employee_id) !== assignedEmployeeId;

      if (moving && !actuallyMoving && !rescheduleRequested) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: `It is already with ${ticket.current_name}.`,
        });
      }

      let newName = ticket.current_name as string;

      if (actuallyMoving) {
        const technicianResult = await client.query(
          `SELECT employee_id, first_name, last_name
           FROM public.employees
           WHERE employee_id = $1 AND is_active = TRUE AND role IN ('technician', 'engineer');`,
          [assignedEmployeeId]
        );
        const technician = technicianResult.rows[0];

        if (!technician) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "Selected technician is unavailable." });
        }

        // The receiving technician's installation cap. Moving a job is still
        // giving somebody work.
        const queue = await readTechnicianQueue(client, assignedEmployeeId!, "installation");

        if (queue && !queue.canTakeWork) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: queueFullMessage(queue) });
        }

        newName = `${technician.first_name} ${technician.last_name}`;
      }

      // Back to 'assigned' whatever it was. If the technician had tapped
      // Start, that progress is over either way: a new person has not been to
      // the address yet, and a rescheduled visit is not happening right now.
      //
      // The appointment: a new one replaces whatever was there; a plain move
      // keeps the existing one, because the applicant's nine o'clock does not
      // change when a different van turns up for it.
      await client.query(
        `UPDATE public.service_tickets
         SET assigned_employee_id = COALESCE($1, assigned_employee_id),
             status = 'assigned',
             rescheduled_for = COALESCE($4::TIMESTAMPTZ, rescheduled_for),
             updated_by_employee_id = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE service_ticket_id = $3;`,
        [actuallyMoving ? assignedEmployeeId : null, employee.employeeId, ticket.service_ticket_id, rescheduledFor]
      );

      const note = [
        actuallyMoving ? `Moved from ${ticket.current_name || "unassigned"} to ${newName}` : null,
        rescheduledFor ? `Rescheduled for ${formatAppointment(rescheduledFor)} by the office` : null,
      ].filter(Boolean).join(" · ");

      await client.query(
        `INSERT INTO public.service_ticket_history
          (service_ticket_id, event_type, from_status, to_status, note, changed_by_employee_id)
         VALUES ($1, $2, $3, 'assigned', $4, $5);`,
        [
          ticket.service_ticket_id,
          ticket.status === "assigned" ? "updated" : "status_changed",
          ticket.status,
          note,
          employee.employeeId,
        ]
      );

      await client.query(
        `INSERT INTO public.audit_logs
          (employee_id, actor_name, action, entity_type, entity_id, field_name, old_value, new_value)
         VALUES ($1, $2, $6, 'application', $3, 'installation', $4, $5);`,
        [
          employee.employeeId,
          `${employee.firstName} ${employee.lastName}`,
          String(applicationId),
          ticket.current_name,
          newName,
          actuallyMoving ? "Moved installation to another technician" : "Rescheduled installation",
        ]
      );

      await client.query("COMMIT");

      res.json({
        message: [
          actuallyMoving ? `Moved to ${newName}` : null,
          rescheduledFor ? `booked for ${formatAppointment(rescheduledFor)}` : null,
        ].filter(Boolean).join(", ") + ".",
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("Could not move the installation:", error);
      res.status(500).json({ error: "Could not move this to another technician." });
    } finally {
      client.release();
    }
  }
);

export default applicationsRouter;
