import type { Request, Response } from "express";
import { pool } from "../db.js";

export type SavedAnswer = {
  id: string;
  type: "yes_no" | "text";
  question: string;
  questionDate?: string | null;
  answer: boolean | string;
  date: string;
  sharedGuidance?: boolean;
};

type Event = {
  id: string;
  kind: "ai_question" | "staff_answer" | "ai_draft" | "staff_reply" | "staff_action" | "jolyne_reply" | "jolyne_action" | "delivery_review";
  text: string;
  subject?: string | null;
  date: string | null;
  sharedGuidance?: boolean;
};

export function validWebsiteMessageId(id: unknown): id is string {
  return typeof id === "string" && /^[1-9]\d{0,17}$/.test(id);
}

export function readWebsiteAiRunToken(req: Request) {
  const peer = req.socket.remoteAddress;
  if (peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1") return undefined;
  return req.get("authorization")?.match(/^Bearer ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/)?.[1];
}

export async function getWebsiteMessageHistory(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const { messageId } = req.params;
  if (!validWebsiteMessageId(messageId)) return res.status(400).json({ error: "Invalid message." });
  try {
    const result = await pool.query<{
      status: string;
      submitted_at: Date;
      answers: SavedAnswer[] | null;
      draft: string | null;
      draft_subject: string | null;
      draft_date: Date | null;
      replies: { id: string; text: string; date: string; subject: string; automatic: boolean; uncertain: boolean }[];
      actions: { id: string; text: string; date: string; automatic: boolean }[];
    }>(
      `SELECT m.status, m.submitted_at, ai.answers, ai.state->>'draft' AS draft,
              ai.state->>'subject' AS draft_subject, ai.state_changed_at AS draft_date,
              replies.items AS replies, actions.items AS actions
       FROM public.website_contact_messages m
       LEFT JOIN public.website_message_ai ai USING (message_id)
       CROSS JOIN LATERAL (
         SELECT coalesce(jsonb_agg(jsonb_build_object('id', request_id, 'text', body, 'date', coalesce(sent_at,created_at), 'subject', subject,
                                   'automatic', automatic_kind IS NOT NULL, 'uncertain', delivery_state='review')
                                   ORDER BY sent_at, request_id), '[]'::jsonb) AS items
         FROM public.website_message_replies
         WHERE message_id = m.message_id AND (sent_at IS NOT NULL OR delivery_state='review')
       ) replies
       CROSS JOIN LATERAL (
         SELECT coalesce(jsonb_agg(jsonb_build_object('id', request_id, 'text', summary, 'date', created_at, 'automatic', by_jolyne)
                                   ORDER BY created_at, request_id), '[]'::jsonb) AS items
         FROM public.website_message_staff_actions WHERE message_id = m.message_id
       ) actions WHERE m.message_id = $1`,
      [messageId],
    );
    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: "Message not found." });

    const ordered: { event: Event; time: number }[] = [];
    function add(event: Event, fallback: number) {
      ordered.push({ event, time: event.date ? Date.parse(event.date) : fallback });
    }
    // Older stored AI steps have no timestamp. Place them next to the answer
    // they prompted, or after the last known turn for a draft.
    let lastAnswer = row.submitted_at.getTime();
    for (const answer of row.answers ?? []) {
      lastAnswer = Date.parse(answer.date);
      add({ id: `question-${answer.id}`, kind: "ai_question", text: answer.question, date: answer.questionDate ?? null }, lastAnswer);
      add({ id: `answer-${answer.id}`, kind: "staff_answer",
        text: typeof answer.answer === "boolean" ? (answer.answer ? "Yes" : "No") : answer.answer,
        date: answer.date, sharedGuidance: answer.sharedGuidance }, lastAnswer);
    }
    if (row.draft) {
      add({ id: "draft", kind: "ai_draft", text: row.draft, subject: row.draft_subject,
        date: row.draft_date?.toISOString() ?? null }, lastAnswer);
    }
    for (const reply of row.replies) {
      add({ ...reply, id: `reply-${reply.id}`, kind: reply.uncertain ? "delivery_review" : reply.automatic ? "jolyne_reply" : "staff_reply" }, lastAnswer);
    }
    for (const action of row.actions) {
      add({ ...action, id: `action-${action.id}`, kind: action.automatic ? "jolyne_action" : "staff_action" }, lastAnswer);
    }
    ordered.sort((left, right) => left.time - right.time);
    return res.json({ status: row.status, events: ordered.map(({ event }) => event) });
  } catch {
    console.error("Could not load website message conversation", messageId);
    return res.status(500).json({ error: "Could not load the conversation history." });
  }
}

export async function getWebsiteMessageAiContext(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const { messageId } = req.params;
  const runId = readWebsiteAiRunToken(req);
  if (!validWebsiteMessageId(messageId) || !runId) {
    return res.sendStatus(404);
  }
  try {
    const result = await pool.query<{
      autonomous_reply: boolean;
      message: { first_name: string; body: string; submitted_at: string };
      answers: SavedAnswer[];
      replies: { date: string; body: string }[];
      guidance: { question: string; answer: string; date: string }[];
      actions: { text: string; date: string }[];
    }>(
      `SELECT m.autonomous_reply, jsonb_build_object('first_name', left(m.first_name, 120), 'body', left(m.message, 8000),
                                 'submitted_at', m.submitted_at) AS message, ai.answers,
              replies.items AS replies, guidance.items AS guidance, actions.items AS actions
       FROM public.website_message_ai ai
       JOIN public.website_contact_messages m USING (message_id)
       CROSS JOIN LATERAL (
         SELECT coalesce(jsonb_agg(jsonb_build_object('date', sent_at, 'body', body)
                                   ORDER BY sent_at, request_id), '[]'::jsonb) AS items
         FROM (
           SELECT sent_at, request_id, left(body, 1500) AS body FROM public.website_message_replies
           WHERE message_id = ai.message_id AND sent_at IS NOT NULL
           ORDER BY sent_at DESC, request_id DESC LIMIT 4
         ) recent
       ) replies
       CROSS JOIN LATERAL (
         SELECT coalesce(jsonb_agg(jsonb_build_object('question', question, 'answer', answer, 'date', approved_at)
                                   ORDER BY rank DESC, approved_at DESC), '[]'::jsonb) AS items
         FROM (
           SELECT g.question, g.answer, g.approved_at, ts_rank(g.searchable, terms.query) AS rank
           FROM public.website_ai_support_guidance g
           CROSS JOIN LATERAL (
             SELECT to_tsquery('simple', string_agg(quote_literal(word), ' | ')) AS query
             FROM unnest(tsvector_to_array(to_tsvector('english', left(m.message, 8000)))) AS words(word)
             WHERE length(word) >= 3
           ) terms
           WHERE g.searchable @@ terms.query
           ORDER BY rank DESC, g.approved_at DESC LIMIT 3
         ) matched
       ) guidance
       CROSS JOIN LATERAL (
         SELECT coalesce(jsonb_agg(jsonb_build_object('text', summary, 'date', created_at)
                                   ORDER BY created_at DESC), '[]'::jsonb) AS items
         FROM public.website_message_staff_actions
         WHERE message_id = m.message_id AND customer_id = m.ai_customer_id
       ) actions
       WHERE ai.message_id = $1 AND ai.run_id = $2 AND ai.state->>'status' = 'working'
         AND ai.run_until > now() AND m.status IN ('new', 'follow_up')`,
      [messageId, runId],
    );
    const row = result.rows[0];
    if (!row) return res.sendStatus(404);
    const history = row.answers.map(({ type, question, answer, date }) => ({ type, question, answer, date }));
    return res.json({ autonomous_reply: row.autonomous_reply, message: row.message, replies: row.replies, history, guidance: row.guidance, actions: row.actions });
  } catch {
    console.error("Could not load website message context", messageId);
    return res.sendStatus(500);
  }
}
