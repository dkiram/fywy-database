import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Request, Response } from "express";
import { pool } from "../db.js";

type Answer = boolean | string;
type StaffQuestion = { type: "yes_no" | "text"; question: string };
type SavedAnswer = StaffQuestion & { id: string; answer: Answer; date: string; employeeId: string };
type AiOutput =
  | { status: "question"; question: StaffQuestion }
  | { status: "draft"; draft: string }
  | { status: "review"; reason: string };
type State =
  | Exclude<AiOutput, { status: "question" }>
  | { status: "question"; question: StaffQuestion & { id: string } }
  | { status: "working" | "failed" | "idle" | "disabled" };
type SavedState = { state: State; answers: SavedAnswer[] };
type Message = { status: string; first_name: string; body: string; submitted_at: Date };

const aiEnabled = () => Boolean(process.env.WEBSITE_MESSAGE_AI_OLLAMA_URL);
const eligible = (status: string) => status === "new" || status === "follow_up";
const validMessageId = (id: unknown): id is string => typeof id === "string" && /^[1-9]\d{0,17}$/.test(id);
const effectiveState = `
  CASE WHEN state->>'status' = 'working' AND run_until <= now()
       THEN '{"status":"failed"}'::jsonb ELSE state END AS state`;

function runPython(input: object): Promise<AiOutput> {
  const script = process.env.WEBSITE_MESSAGE_AI_SCRIPT
    || fileURLToPath(new URL("../../../tools/website_message_ai.py", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = execFile("python3", ["-B", script], {
      env: {
        PATH: process.env.PATH,
        WEBSITE_MESSAGE_AI_OLLAMA_URL: process.env.WEBSITE_MESSAGE_AI_OLLAMA_URL,
        WEBSITE_MESSAGE_AI_MODEL: process.env.WEBSITE_MESSAGE_AI_MODEL,
      },
      encoding: "utf8",
      timeout: 185_000,
      maxBuffer: 64_000,
    }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const result = JSON.parse(stdout) as AiOutput;
        if (result.status === "question" && ["text", "yes_no"].includes(result.question.type)
            && result.question.question.trim() && result.question.question.length <= 500) {
          return resolve(result);
        }
        if (result.status === "draft" && result.draft.trim() && result.draft.length <= 10000) {
          return resolve(result);
        }
        if (result.status === "review" && typeof result.reason === "string") {
          return resolve({ ...result, reason: result.reason.slice(0, 500) });
        }
        reject(new Error("Invalid website message AI result."));
      } catch (failure) {
        reject(failure);
      }
    });
    child.stdin?.on("error", reject);
    child.stdin?.end(JSON.stringify(input));
  });
}

async function finishRun(messageId: string, runId: string, message: Message, answers: SavedAnswer[]) {
  let state: State;
  try {
    const replies = await pool.query(
      `SELECT sent_at AS date, left(body, 1500) AS body FROM public.website_message_replies
       WHERE message_id = $1 AND sent_at IS NOT NULL ORDER BY sent_at DESC, request_id DESC LIMIT 4`,
      [messageId],
    );
    const result = await runPython({
      message: { ...message, body: message.body.slice(0, 8000) },
      history: answers.map(({ type, question, answer, date }) => ({ type, question, answer, date })),
      replies: replies.rows.reverse(),
    });
    state = result.status === "question"
      ? { status: "question", question: { id: runId, ...result.question } }
      : result;
  } catch {
    console.error("Website message AI could not complete", messageId, runId);
    state = { status: "failed" };
  }
  await pool.query(
    `UPDATE public.website_message_ai SET state = $3::jsonb
     WHERE message_id = $1 AND run_id = $2 AND run_until > now()`,
    [messageId, runId, JSON.stringify(state)],
  );
}

export async function getWebsiteMessageAi(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const { messageId } = req.params;
  if (!validMessageId(messageId)) return res.status(400).json({ error: "Invalid message." });
  if (!aiEnabled()) return res.json({ status: "disabled" });
  try {
    const result = await pool.query<{ status: string; state: State | null }>(
      `SELECT m.status, ${effectiveState} FROM public.website_contact_messages m
       LEFT JOIN public.website_message_ai USING (message_id) WHERE m.message_id = $1`,
      [messageId],
    );
    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: "Message not found." });
    return res.json(eligible(row.status) ? row.state ?? { status: "idle" } : { status: "disabled" });
  } catch {
    console.error("Could not load website message AI state", messageId);
    return res.status(500).json({ error: "Could not load the AI assistant." });
  }
}

export async function advanceWebsiteMessageAi(req: Request, res: Response) {
  const { messageId } = req.params;
  if (!validMessageId(messageId)) return res.status(400).json({ error: "Invalid message." });
  if (!aiEnabled()) return res.json({ status: "disabled" });
  const { questionId, answer, retry } = req.body ?? {};
  if ((questionId !== undefined && typeof questionId !== "string") ||
      (questionId === undefined && answer !== undefined) ||
      (retry !== undefined && (retry !== true || questionId !== undefined))) {
    return res.status(400).json({ error: "Invalid AI request." });
  }

  const client = await pool.connect().catch(() => null);
  if (!client) return res.status(503).json({ error: "Could not reach the AI assistant's database." });
  try {
    await client.query("BEGIN");
    // Lock the message briefly to serialize opening, retrying and answering across staff sessions.
    const messages = await client.query<Message>(
      `SELECT status, first_name, message AS body, submitted_at FROM public.website_contact_messages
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
      `SELECT ${effectiveState}, answers FROM public.website_message_ai WHERE message_id = $1 FOR UPDATE`,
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
      answers.push({
        ...state.question, answer: value, date: new Date().toISOString(),
        employeeId: String(req.session.employee!.employeeId),
      });
    } else if (state && !(state.status === "failed" && retry === true)) {
      await client.query("COMMIT");
      return res.json(state);
    }

    const runId = randomUUID();
    await client.query(
      `INSERT INTO public.website_message_ai (message_id, state, answers, run_id, run_until)
       VALUES ($1, '{"status":"working"}', $2::jsonb, $3, now() + interval '200 seconds')
       ON CONFLICT (message_id) DO UPDATE SET state = EXCLUDED.state, answers = EXCLUDED.answers,
           run_id = EXCLUDED.run_id, run_until = EXCLUDED.run_until`,
      [messageId, JSON.stringify(answers), runId],
    );
    await client.query("COMMIT");
    void finishRun(messageId, runId, message, answers).catch(() => {
      console.error("Could not save website message AI result", messageId, runId);
    });
    return res.status(202).json({ status: "working" });
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Could not advance website message AI", messageId);
    return res.status(500).json({ error: "Could not continue with the AI assistant." });
  } finally {
    client.release();
  }
}
