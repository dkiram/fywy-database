import { useEffect, useState } from "react";
import { apiFetch } from "../lib/api";

const labels = {
  customer: "Customer",
  ai_question: "Jolyne’s question",
  staff_answer: "Staff answer to Jolyne",
  ai_draft: "Jolyne’s draft",
  staff_reply: "Staff email · Sent",
  staff_action: "Staff action",
};

type Turn = {
  id: string;
  kind: keyof typeof labels;
  text: string;
  subject?: string | null;
  date: string | null;
  sharedGuidance?: boolean;
};

export default function MessageConversation({ messageId, original, submittedAt, revision, formatDate }: {
  messageId: string;
  original: string;
  submittedAt: string;
  revision: number;
  formatDate: (date: string) => string;
}) {
  const [turns, setTurns] = useState<Turn[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await apiFetch(`/api/website-contact-messages/${messageId}/history`, {
          signal: controller.signal, cache: "no-store",
        });
        if (!response.ok) throw new Error("Could not load the conversation history.");
        const data = await response.json();
        if (controller.signal.aborted) return;
        setTurns(data.events);
        setError("");
      } catch {
        if (!controller.signal.aborted) setError("Could not load the conversation history.");
      }
    }
    void load();
    return () => controller.abort();
  }, [messageId, revision, attempt]);

  const conversation: Turn[] = [
    { id: "customer", kind: "customer", text: original, date: submittedAt },
    ...(turns ?? []),
  ];
  return (
    <section aria-labelledby="message-conversation-title" className="space-y-3">
      <h3 id="message-conversation-title" className="text-sm font-semibold">Conversation</h3>
      <ol className="space-y-3">
        {conversation.map(turn => (
          <li key={turn.id} className={`rounded-xl px-4 py-3 ${
            turn.kind === "ai_question" || turn.kind === "ai_draft"
              ? "border border-primary/25 bg-primary/5" : "bg-surface-container-low"
          }`}>
            <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <p className="text-xs font-semibold text-on-surface-variant">
                {labels[turn.kind]}{turn.sharedGuidance ? " · Saved as reusable guidance" : ""}
              </p>
              {turn.date && <time dateTime={turn.date} className="text-xs text-on-surface-variant">{formatDate(turn.date)}</time>}
            </div>
            {turn.subject && <p className="mb-1 break-words text-sm font-semibold">{turn.subject}</p>}
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{turn.text}</p>
          </li>
        ))}
      </ol>
      {!turns && !error && <p role="status" className="text-sm text-on-surface-variant">Loading history…</p>}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-error">{error}</p>
          <button type="button" className="rounded-lg border border-outline-variant px-3 py-1 text-sm"
            onClick={() => { setError(""); setAttempt(value => value + 1); }}>Try again</button>
        </div>
      )}
    </section>
  );
}
