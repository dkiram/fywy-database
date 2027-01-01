import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Request, Response } from "express";
import { pool } from "../db.js";
import { validWebsiteMessageId } from "./websiteMessageConversation.js";
import type { SavedAnswer } from "./websiteMessageConversation.js";
import { isAccountTool } from "./websiteMessageAiAccount.js";
import type { AccountTool } from "./websiteMessageAiAccount.js";
import { isWebsiteStaffTool } from "./websiteMessageStaffActions.js";

import { deliverWebsiteReply, prepareAutomaticReply, requestedEmail } from "./websiteMessageAutomation.js";

type Lane = "routine" | "service";
type AiJob = { customer_request: string | null; message_id: string; run_id: string; lookup_tools: AccountTool[]; attempts: number; routing_complete: boolean };
type StaffQuestion = { type: "yes_no" | "text"; question: string };
const workerFailures = ["context_unavailable", "model_timeout", "model_unavailable", "model_rejected",
  "output_limit", "invalid_output", "worker_timeout", "worker_failed"] as const;
type Failure = typeof workerFailures[number];
class WorkerError extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

type AiOutput =
  | { status: "question"; question: StaffQuestion }
  | { status: "draft"; draft: string; subject: string; fallback?: boolean; template?: boolean;
      suggestedTool?: "update_customer_email" | "create_service_ticket" }
  | { status: "review"; reason: string };
type WorkerOutput = AiOutput | { status: "route"; lane: Lane; lookups: AccountTool[]; requiresLiveOutage: boolean };
type State =
  | (Exclude<AiOutput, { status: "question" }> & { lane?: Lane })
  | { status: "question"; question: StaffQuestion & { id: string } }
  | { status: "queued" | "working"; lane?: Lane }
  | { status: "failed"; error?: Failure }
  | { status: "idle" | "disabled" | "sending" | "sent" };
type SavedState = {
  state: State;
  answers: (SavedAnswer & { employeeId: string })[];
  state_changed_at: Date | null;
  worker_lane: Lane;
  routing_complete: boolean;
};

const aiEnabled = () => Boolean(process.env.WEBSITE_MESSAGE_AI_OLLAMA_URL);
const primaryLane = (): Lane => process.env.WEBSITE_MESSAGE_AI_PRIMARY === "qwen" ? "routine" : "service";
const workerBudgetSeconds = {
  routine: { routing: 290, draft: 290 },
  // The draft can use 20 minutes plus a 5-minute retry and context lookups.
  service: { routing: 680, draft: 26 * 60 },
};
const leaseGraceSeconds = 20;
const eligible = (status: string) => status === "new" || status === "follow_up";
const effectiveState = `
  CASE WHEN state->>'status' = 'working' AND run_until <= now()
       THEN CASE WHEN attempts < 2 THEN jsonb_build_object('status', 'queued', 'lane', worker_lane)
                 ELSE '{"status":"failed","error":"worker_timeout"}'::jsonb END
       ELSE state END AS state`;

function runPython(input: object, lane: Lane, routingComplete: boolean, signal: AbortSignal): Promise<WorkerOutput> {
  const script = process.env.WEBSITE_MESSAGE_AI_SCRIPT
    || fileURLToPath(new URL("../../../tools/website_message_ai.py", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = execFile("python3", ["-B", script], {
      env: {
        PATH: process.env.PATH,
        WEBSITE_MESSAGE_AI_OLLAMA_URL: process.env.WEBSITE_MESSAGE_AI_OLLAMA_URL,
        WEBSITE_MESSAGE_AI_MODEL: process.env.WEBSITE_MESSAGE_AI_MODEL,
        WEBSITE_MESSAGE_AI_SERVICE_MODEL: process.env.WEBSITE_MESSAGE_AI_SERVICE_MODEL,
      },
      encoding: "utf8",
      timeout: workerBudgetSeconds[lane][routingComplete ? "draft" : "routing"] * 1000,
      maxBuffer: 64_000,
      signal,
    }, (error, stdout) => {
      if (error) return reject(new WorkerError(error.killed && error.signal === "SIGTERM" ? "worker_timeout" : "worker_failed"));
      try {
        const result = JSON.parse(stdout) as WorkerOutput | { status: "error"; error: Failure };
        if (result.status === "error") {
          return reject(new WorkerError(workerFailures.includes(result.error) ? result.error : "invalid_output"));
        }
        if (!routingComplete && result.status === "route" && (result.lane === "routine" || result.lane === "service")
            && Array.isArray(result.lookups)
            && result.lookups.length <= 4 && result.lookups.every(isAccountTool)
            && typeof result.requiresLiveOutage === "boolean") {
          return resolve(result);
        }
        if (result.status === "question" && ["text", "yes_no"].includes(result.question.type)
            && result.question.question.trim() && result.question.question.length <= 500) {
          return resolve(result);
        }
        if (result.status === "draft" && result.draft.trim() && result.draft.length <= 10000 &&
            typeof result.subject === "string" && result.subject.trim() && result.subject.length <= 100 &&
            !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(result.subject) &&
            (result.fallback === undefined || typeof result.fallback === "boolean") &&
            (result.template === undefined || typeof result.template === "boolean") &&
            (result.suggestedTool === undefined || isWebsiteStaffTool(result.suggestedTool))) {
          return resolve(result);
        }
        if (result.status === "review" && typeof result.reason === "string") {
          return resolve({ ...result, reason: result.reason.slice(0, 500) });
        }
        reject(new WorkerError("invalid_output"));
      } catch {
        reject(new WorkerError("invalid_output"));
      }
    });
    child.stdin?.on("error", () => reject(new WorkerError("worker_failed")));
    child.stdin?.end(JSON.stringify(input));
  });
}

async function finishRun(job: AiJob, lane: Lane, port: number, signal: AbortSignal) {
  const { message_id: messageId, run_id: runId } = job;
  let state: State;
  let retryDelay = 0;
  const started = Date.now();
  try {
    const result: WorkerOutput = job.customer_request && requestedEmail(job.customer_request)
      ? { status: "draft", subject: "Your account email update", draft: "Thanks for your request.",
          suggestedTool: "update_customer_email" }
      : await runPython({
      context_url: `http://127.0.0.1:${port}/internal/website-message-ai/${messageId}`,
      run_token: runId,
      lane, lookups: job.lookup_tools, routing_complete: job.routing_complete,
    }, lane, job.routing_complete, signal);
    if (result.status === "route") {
      if (result.requiresLiveOutage) {
        state = { status: "review", reason: "Check live outage information before replying." };
      } else {
        await pool.query(
          `UPDATE public.website_message_ai SET state = jsonb_build_object('status', 'queued', 'lane', $3::text),
               worker_lane = $3, lookup_tools = $4, routing_complete = true,
               attempts = 0, run_until = now(), state_changed_at = now()
           WHERE message_id = $1 AND run_id = $2 AND run_until > now()`,
          [messageId, runId, result.lane, result.lookups],
        );
        return;
      }
    } else {
      state = result.status === "question"
        ? { status: "question", question: { id: runId, ...result.question } }
        : { ...result, lane };
    }
  } catch (failure) {
    const error = failure instanceof WorkerError ? failure.code : "worker_failed";
    const retryable = error !== "model_rejected" && error !== "output_limit" && error !== "invalid_output";
    if (!signal.aborted) {
      console.error("Website message AI could not complete", { messageId, lane, error, elapsedMs: Date.now() - started });
    }
    if (signal.aborted || (retryable && job.attempts < 2)) {
      state = { status: "queued", lane };
      retryDelay = signal.aborted ? 0 : 20;
    } else {
      state = { status: "failed", error };
    }
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const message = (await client.query(
      `SELECT autonomous_reply, source, first_name, email, message, ai_customer_id AS account,
              ai_customer_verified_at IS NOT NULL AS verified FROM public.website_contact_messages
       WHERE message_id=$1 AND status IN ('new','follow_up') FOR UPDATE`, [messageId],
    )).rows[0];
    const lease = await client.query(
      `SELECT 1 FROM public.website_message_ai WHERE message_id=$1 AND run_id=$2 AND run_until>now()
         AND state->>'status'='working' FOR UPDATE`, [messageId, runId],
    );
    if (message && lease.rowCount) {
      if (message.autonomous_reply && message.source === "website" &&
          (state.status === "draft" || state.status === "question" ||
            (state.status === "review" && state.reason.startsWith("Verify and link the customer account")))) {
        state = await prepareAutomaticReply(client, messageId, message, state) ?? state;
      }
      await client.query(
        `UPDATE public.website_message_ai SET state = $2::jsonb, state_changed_at = now(),
           run_until = CASE WHEN $2::jsonb->>'status' = 'queued'
                         THEN now() + ($3::int * interval '1 second') ELSE run_until END
         WHERE message_id=$1`, [messageId, JSON.stringify(state), retryDelay],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function claimJob(lane: Lane): Promise<AiJob | undefined> {
  const client = await pool.connect();
  const intakeLane = primaryLane();
  const budget = workerBudgetSeconds[lane];
  try {
    await client.query("BEGIN");
    const lock = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_xact_lock(214631, $1::int) AS acquired", [lane === "routine" ? 1 : 2],
    );
    if (!lock.rows[0].acquired) {
      await client.query("COMMIT");
      return;
    }
    const active = await client.query(
      `SELECT 1 FROM public.website_message_ai WHERE worker_lane = $1
       AND state->>'status' = 'working' AND run_until > now() LIMIT 1`, [lane],
    );
    if (active.rowCount) {
      await client.query("COMMIT");
      return;
    }
    if (lane === intakeLane) {
      // Admit live website submissions oldest first. Imported messages can
      // still enter the queue when a staff member opens them.
      await client.query(
        `INSERT INTO public.website_message_ai (message_id, state, run_id, run_until, worker_lane)
         SELECT m.message_id, jsonb_build_object('status', 'queued', 'lane', $2::text), $1, now(), $2
         FROM public.website_contact_messages m
         WHERE m.source = 'website' AND m.status = 'new'
           AND NOT EXISTS (SELECT 1 FROM public.website_message_ai ai WHERE ai.message_id = m.message_id)
         ORDER BY m.submitted_at, m.message_id LIMIT 1 FOR KEY SHARE OF m SKIP LOCKED
         ON CONFLICT (message_id) DO NOTHING`, [randomUUID(), intakeLane],
      );
    }
    const claimed = await client.query<AiJob>(
      `WITH candidate AS (
         SELECT ai.message_id, CASE WHEN m.autonomous_reply AND m.source='website' THEN m.message END AS customer_request
         FROM public.website_message_ai ai
         JOIN public.website_contact_messages m USING (message_id)
         WHERE (CASE WHEN ai.routing_complete THEN ai.worker_lane ELSE $4::text END) = $1
           AND m.status IN ('new', 'follow_up')
           AND ((ai.state->>'status' = 'queued' AND ai.run_until <= now())
                OR (ai.state->>'status' = 'working' AND ai.run_until <= now() AND ai.attempts < 2))
         ORDER BY m.submitted_at, m.message_id
         LIMIT 1 FOR UPDATE OF ai SKIP LOCKED
       )
       UPDATE public.website_message_ai ai
       SET state = jsonb_build_object('status', 'working', 'lane', $1::text, 'routing', NOT ai.routing_complete),
           worker_lane = $1, run_id = $2,
           run_until = now() + ((CASE WHEN ai.routing_complete THEN $3::int ELSE $5::int END) * interval '1 second'),
           attempts = ai.attempts + 1
       FROM candidate WHERE ai.message_id = candidate.message_id
       RETURNING candidate.customer_request, ai.message_id, ai.run_id, ai.lookup_tools, ai.attempts, ai.routing_complete`,
      [lane, randomUUID(), budget.draft + leaseGraceSeconds, intakeLane, budget.routing + leaseGraceSeconds],
    );
    await client.query("COMMIT");
    return claimed.rows[0];
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function startWebsiteMessageAiQueue(port: number) {
  const controller = new AbortController();
  if (!aiEnabled()) return () => controller.abort();
  const running = new Set<Lane>();
  async function tick(lane: Lane) {
    if (controller.signal.aborted || running.has(lane)) return;
    running.add(lane);
    try {
      const job = await claimJob(lane);
      if (job) await finishRun(job, lane, port, controller.signal);
    } catch {
      if (!controller.signal.aborted) console.error("Website message AI queue failed", lane);
    } finally {
      running.delete(lane);
    }
  }
  let delivering = false;
  async function deliver() {
    if (delivering || controller.signal.aborted) return;
    delivering = true;
    try { await deliverWebsiteReply(); }
    catch { console.error("Website reply delivery worker failed"); }
    finally { delivering = false; }
  }
  const timer = setInterval(() => {
    void deliver();
    void tick("routine");
    void tick("service");
  }, 2500).unref();
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}

export async function getWebsiteMessageAi(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const { messageId } = req.params;
  if (!validWebsiteMessageId(messageId)) return res.status(400).json({ error: "Invalid message." });
  if (!aiEnabled()) return res.json({ status: "disabled" });
  try {
    const result = await pool.query<{ status: string; state: State | null }>(
      `SELECT m.status, ${effectiveState} FROM public.website_contact_messages m
       LEFT JOIN public.website_message_ai USING (message_id) WHERE m.message_id = $1`,
      [messageId],
    );
    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: "Message not found." });
    if (row.status === "replied" && row.state?.status === "sent") return res.json(row.state);
    return res.json(eligible(row.status) ? row.state ?? { status: "idle" } : { status: "disabled" });
  } catch {
    console.error("Could not load website message AI state", messageId);
    return res.status(500).json({ error: "Could not load the AI assistant." });
  }
}

export async function advanceWebsiteMessageAi(req: Request, res: Response) {
  const { messageId } = req.params;
  if (!validWebsiteMessageId(messageId)) return res.status(400).json({ error: "Invalid message." });
  if (!aiEnabled()) return res.json({ status: "disabled" });
  const { questionId, answer, retry, saveGuidance } = req.body ?? {};
  if ((questionId !== undefined && typeof questionId !== "string") ||
      (questionId === undefined && answer !== undefined) ||
      (saveGuidance !== undefined && (typeof saveGuidance !== "boolean" || questionId === undefined)) ||
      (retry !== undefined && (retry !== true || questionId !== undefined))) {
    return res.status(400).json({ error: "Invalid AI request." });
  }

  const client = await pool.connect().catch(() => null);
  if (!client) return res.status(503).json({ error: "Could not reach the AI assistant's database." });
  try {
    await client.query("BEGIN");
    // Lock the message briefly to serialize opening, retrying and answering across staff sessions.
    const messages = await client.query<{ status: string }>(
      `SELECT status FROM public.website_contact_messages
       WHERE message_id = $1 FOR UPDATE`,
      [messageId],
    );
    const message = messages.rows[0];
    if (!message || !eligible(message.status)) {
      await client.query("ROLLBACK");
      if (!message) return res.status(404).json({ error: "Message not found." });
      return res.json({ status: "disabled" });
    }
    const saved = await client.query<SavedState>(
      `SELECT ${effectiveState}, answers, state_changed_at, worker_lane, routing_complete
       FROM public.website_message_ai WHERE message_id = $1 FOR UPDATE`,
      [messageId],
    );
    const state = saved.rows[0]?.state;
    const answers = saved.rows[0]?.answers ?? [];
    if (questionId !== undefined) {
      const value = typeof answer === "string" ? answer.trim() : answer;
      if (answers.some(item => item.id === questionId && item.answer === value)) {
        await client.query("COMMIT");
        return res.json(state);
      }
      if (state?.status !== "question" || state.question.id !== questionId) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "This question has already changed.", state });
      }
      const valid = state.question.type === "yes_no"
        ? typeof value === "boolean"
        : typeof value === "string" && value.length > 0 && value.length <= 2000 && !value.includes("\0");
      if (!valid) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Enter an answer in the requested format." });
      }
      if (saveGuidance === true) {
        const question = state.question.question;
        const privateDetail = /[^\s@]+@[^\s@]+|(?:\d[ ().-]*){7}|\b(?:account|ticket|receipt)\s*(?:number|#)\s*\d/i;
        if (state.question.type !== "text" || typeof value !== "string" ||
            privateDetail.test(question) || privateDetail.test(value)) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "Reusable guidance must be a text answer without customer contact details or identifiers." });
        }
        await client.query(
          `INSERT INTO public.website_ai_support_guidance (question_id, question, answer, approved_by)
           VALUES ($1, $2, $3, $4) ON CONFLICT (question_id) DO NOTHING`,
          [state.question.id, question, value, req.session.employee!.employeeId],
        );
      }
      answers.push({
        ...state.question, answer: value, date: new Date().toISOString(),
        questionDate: saved.rows[0].state_changed_at?.toISOString() ?? null,
        sharedGuidance: saveGuidance === true,
        employeeId: String(req.session.employee!.employeeId),
      });
    } else if (state && !(retry === true && (state.status === "failed" || state.status === "review"))) {
      await client.query("COMMIT");
      return res.json(state);
    }

    const queued = { status: "queued", lane: saved.rows[0]?.routing_complete ? saved.rows[0].worker_lane : primaryLane() };
    await client.query(
      `INSERT INTO public.website_message_ai (message_id, state, answers, run_id, run_until, worker_lane)
       VALUES ($1, $2::jsonb, $3::jsonb, $4, now(), $5)
       ON CONFLICT (message_id) DO UPDATE SET state = EXCLUDED.state, answers = EXCLUDED.answers,
           run_id = EXCLUDED.run_id, run_until = EXCLUDED.run_until, worker_lane = EXCLUDED.worker_lane, attempts = 0,
           state_changed_at = now()`,
      [messageId, JSON.stringify(queued), JSON.stringify(answers), randomUUID(), queued.lane],
    );
    await client.query("COMMIT");
    return res.status(202).json(queued);
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Could not advance website message AI", messageId);
    return res.status(500).json({ error: "Could not continue with the AI assistant." });
  } finally {
    client.release();
  }
}
