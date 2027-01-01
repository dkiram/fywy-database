import { createHmac, timingSafeEqual } from "node:crypto";
import express, { Router } from "express";
import type { Request } from "express";
import type { PoolClient } from "pg";
import { pool } from "../db.js";

export const websiteIntakeRouter = Router();
const json = express.json({ limit: "32kb" });
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const websitePlans = new Map([
  ["Starter - $3,000/month", 2],
  ["Family - $4,000/month", 4],
  ["Power - $5,000/month", 5],
  ["Business - $7,500/month", 6],
  ["Cable Only - $2,500/month", 1],
  ["Cable & Internet - $4,500/month", 3],
]);

const usdFees: Record<string, string | undefined> = {
  cable: process.env.FYGARO_CABLE_FEE_USD,
  internet: process.env.FYGARO_INTERNET_FEE_USD,
  cable_internet: process.env.FYGARO_COMBO_FEE_USD,
};

function readText(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text.length <= limit && !text.includes("\0") ? text : "";
}

function money(value: unknown) {
  const text = readText(value, 15);
  return /^\d{1,12}(\.\d{1,2})?$/.test(text) && Number(text) > 0 ? text : null;
}

async function validateEmail(email: string) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { status: 400, error: "Enter a valid email address." };
  }
  const apiKey = process.env.EMAILVALIDATION_API_KEY?.trim();
  if (!apiKey) return null;

  const url = new URL("https://api.emailvalidation.io/v1/info");
  url.searchParams.set("email", email);
  url.searchParams.set("timeout", "8");
  const unavailable = {
    status: 503,
    error: "Email verification is temporarily unavailable. Please try again shortly.",
  };
  try {
    const response = await fetch(url, {
      headers: { apikey: apiKey },
      redirect: "error",
      signal: AbortSignal.timeout(11000),
    });
    if (!response.ok) return unavailable;
    const result = await response.json() as { status?: string };
    switch (result.status) {
      case "valid": return null;
      case "invalid":
        return { status: 422, error: "This address cannot receive email. Check for typos or enter another address." };
      case "do_not_mail":
        return { status: 422, error: "Enter a permanent email address where we can contact you." };
      case "catch_all":
      case "unknown":
      case "risky":
        return { status: 422, error: "We could not confirm this mailbox. Check the address or enter another address." };
      default: return unavailable;
    }
  } catch {
    return unavailable;
  }
}

// Intake, corrections, and the webhook take the same lock before matching.
// This covers either delivery order without allowing two applications to claim a reference.
export async function lockWebsiteReference(client: PoolClient, reference: string) {
  await client.query("SELECT pg_advisory_xact_lock(158301, hashtext($1))", [reference]);
}

export async function matchWebsiteReference(client: PoolClient, reference: string) {
  await client.query(
    `UPDATE public.applications a
     SET website_reference_verified_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE a.application_id = (
       SELECT candidate.application_id
       FROM public.applications candidate
       JOIN public.fygaro_payments p ON p.reference = candidate.website_reference
       WHERE candidate.website_reference = $1
         AND candidate.website_submission_id IS NOT NULL
         AND candidate.status = 'pending'
         AND p.amount >= CASE p.currency
            WHEN 'JMD' THEN candidate.website_fee_jmd
            WHEN 'USD' THEN candidate.website_fee_usd
         END
         AND NOT EXISTS (
           SELECT 1 FROM public.applications claimed
           WHERE claimed.website_reference = $1 AND claimed.website_reference_verified_at IS NOT NULL
         )
       ORDER BY candidate.application_id
       LIMIT 1
       FOR UPDATE OF candidate
     ) AND a.website_reference = $1 AND a.status = 'pending'`,
    [reference]
  );
}

websiteIntakeRouter.post("/applications", json, async (req, res) => {
  const body = req.body ?? {};
  const submissionId = readText(body.submissionId, 36);
  const reference = readText(body["Reference Number"], 128).toUpperCase();
  const firstName = readText(body["First Name"], 120);
  const lastName = readText(body["Last Name"], 120);
  const email = readText(body.Email, 254);
  const telephone = readText(body.Phone, 60);
  const idType = readText(body["ID Type"], 100);
  const idNumber = readText(body["ID Number"], 100);
  const occupation = readText(body.Occupation, 160);
  const parish = readText(body.Parish, 100);
  const street = readText(body["Street Address"], 300);
  const town = readText(body.Town, 120);
  const postOffice = readText(body["P.O."], 120);
  const notes = readText(body.Notes, 4000);
  const packageId = websitePlans.get(readText(body.Plan, 100));
  if (!uuidPattern.test(submissionId) || !reference || !firstName || !lastName || !telephone ||
      !idType || !idNumber || !occupation || !parish || !street || !town || !packageId ||
      (body.Notes && !notes) || (body["P.O."] && !postOffice)) {
    return res.status(400).json({ error: "Check your application details and submit again." });
  }

  try {
    const existing = await pool.query(
      "SELECT 1 FROM public.applications WHERE website_submission_id = $1",
      [submissionId]
    );
    if (existing.rowCount) return res.json({ success: true });

    const emailError = await validateEmail(email);
    if (emailError) return res.status(emailError.status).json({ error: emailError.error, field: "email" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockWebsiteReference(client, reference);
      const result = await client.query(
        `SELECT default_monthly_charge, installation_fee, service_type
         FROM public.packages WHERE package_id = $1 AND is_active AND available_for_new_applications`,
        [packageId]
      );
      const selected = result.rows[0];
      if (!selected) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "This plan is currently unavailable. Choose another plan." });
      }
      const address = [street, town, postOffice, parish].filter(Boolean).join(", ");
      await client.query(
        `INSERT INTO public.applications (
           name, address, occupation, telephone, email, id_type, id_number,
           package_id, monthly_fee, status, application_date, additional_box,
           website_submission_id, website_reference, website_notes, website_fee_jmd, website_fee_usd
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending',
           (CURRENT_TIMESTAMP AT TIME ZONE 'America/Jamaica')::DATE, 0, $10, $11, $12, $13, $14)
         ON CONFLICT (website_submission_id) DO NOTHING`,
        [`${firstName} ${lastName}`, address, occupation, telephone, email, idType, idNumber, packageId,
          selected.default_monthly_charge, submissionId, reference, notes || null, selected.installation_fee,
          money(usdFees[selected.service_type])]
      );
      await matchWebsiteReference(client, reference);
      await client.query("COMMIT");
      return res.status(201).json({ success: true });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Could not save a website application", (error as { code?: string })?.code);
    return res.status(500).json({ error: "Could not save your application. Please try again." });
  }
});

websiteIntakeRouter.post("/contact", json, async (req, res) => {
  const body = req.body ?? {};
  const submissionId = readText(body.submissionId, 36);
  const firstName = readText(body.firstName, 120);
  const lastName = readText(body.lastName, 120);
  const email = readText(body.email, 254);
  const telephone = readText(body.phone, 60);
  const message = readText(body.message, 6000);
  if (!uuidPattern.test(submissionId) || !firstName || !lastName || !message || (body.phone && !telephone)) {
    return res.status(400).json({ error: "Check your name, phone and message, then submit again." });
  }

  try {
    const existing = await pool.query("SELECT 1 FROM public.website_contact_messages WHERE submission_id = $1", [submissionId]);
    if (existing.rowCount) return res.json({ success: true });
    const emailError = await validateEmail(email);
    if (emailError) return res.status(emailError.status).json({ error: emailError.error, field: "email" });
    await pool.query(
      `INSERT INTO public.website_contact_messages (submission_id, first_name, last_name, email, telephone, message, autonomous_reply)
       VALUES ($1, $2, $3, $4, $5, $6, true) ON CONFLICT (submission_id) DO NOTHING`,
      [submissionId, firstName, lastName, email, telephone || null, message]
    );
    return res.status(201).json({ success: true });
  } catch (error) {
    console.error("Could not save a website contact message", (error as { code?: string })?.code);
    return res.status(500).json({ error: "Could not save your message. Please try again." });
  }
});

function verifyFygaroSignature(req: Request, keyId: string, secret: string) {
  if (req.get("Fygaro-Key-ID") !== keyId || !Buffer.isBuffer(req.body)) return false;
  const parts = (req.get("Fygaro-Signature") ?? "").split(",").map((part) => part.trim());
  const timestamps = parts.filter((part) => part.startsWith("t="));
  const timestamp = timestamps[0]?.slice(2);
  if (timestamps.length !== 1 || !timestamp || !/^\d+$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;

  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(req.body).digest();
  return parts.some((part) => /^v1=[a-f0-9]{64}$/i.test(part) &&
    timingSafeEqual(Buffer.from(part.slice(3), "hex"), expected));
}

websiteIntakeRouter.post("/fygaro", express.raw({ type: "application/json", limit: "32kb", inflate: false }), async (req, res) => {
  const keyId = process.env.FYGARO_WEBHOOK_KEY_ID?.trim();
  const secret = process.env.FYGARO_WEBHOOK_SECRET;
  if (!keyId || !secret) return res.sendStatus(503);
  if (!verifyFygaroSignature(req, keyId, secret)) return res.sendStatus(401);

  let event;
  try {
    event = JSON.parse(req.body.toString("utf8"));
  } catch {
    return res.sendStatus(400);
  }
  const reference = readText(event?.reference, 128).toUpperCase();
  const transactionId = readText(event?.transactionId, 128);
  const currency = readText(event?.currency, 3);
  const amount = money(event?.amount);
  if (!reference || !transactionId || !amount) return res.sendStatus(400);
  if (!["JMD", "USD"].includes(currency)) return res.sendStatus(200);

  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockWebsiteReference(client, reference);
      await client.query(
        `INSERT INTO public.fygaro_payments (reference, transaction_id, currency, amount)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [reference, transactionId, currency, amount]
      );
      await matchWebsiteReference(client, reference);
      await client.query("COMMIT");
      return res.sendStatus(200);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Could not record a Fygaro webhook", (error as { code?: string })?.code);
    return res.sendStatus(500);
  }
});
