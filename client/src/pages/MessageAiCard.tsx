import { useEffect, useState } from "react";
import { apiFetch } from "../lib/api";
import type { StaffTool, SuggestedAction } from "./MessageStaffActions";

type Question = { id: string; type: "yes_no" | "text"; question: string };
type AiState =
  | { status: "question"; question: Question }
  | { status: "draft"; draft: string; subject?: string; suggestedTool?: StaffTool; lane?: "routine" | "service";
      fallback?: boolean; template?: boolean }
  | { status: "review"; reason: string; lane?: "routine" | "service" }
  | { status: "queued" | "working"; lane?: "routine" | "service"; routing?: boolean }
  | { status: "failed"; error?: string }
  | { status: "idle" | "disabled" };

const primaryButton = "rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary disabled:opacity-50";
const outlinedButton = "rounded-lg border border-outline-variant px-4 py-2 text-sm font-medium hover:bg-surface-container disabled:opacity-50";
const failureText: Partial<Record<string, string>> = {
  model_timeout: "Ollama took too long to respond. You can retry or write the reply yourself.",
  worker_timeout: "The assistant ran out of time. You can retry or write the reply yourself.",
  model_unavailable: "The assistant couldn’t reach the model. Try again in a moment.",
  model_rejected: "Ollama rejected the request. Check that the configured model is available.",
  context_unavailable: "The assistant couldn’t load this message. Reopen it and try again.",
  output_limit: "The model ran out of space before finishing its reply.",
  invalid_output: "The model’s reply couldn’t be used. You can try a new draft.",
  worker_failed: "The message assistant stopped before finishing the reply.",
};

function StaffQuestionCard({ question, pending, onAnswer }: {
  question: Question;
  pending: boolean;
  onAnswer: (answer: boolean | string, saveGuidance?: boolean) => void;
}) {
  const [text, setText] = useState("");
  const [saveGuidance, setSaveGuidance] = useState(false);
  const labelId = `ai-question-${question.id}`;

  if (question.type === "yes_no") {
    return (
      <div role="group" aria-labelledby={labelId} className="space-y-3">
        <p id={labelId} className="whitespace-pre-wrap break-words text-sm">{question.question}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={pending} onClick={() => onAnswer(true)} className={outlinedButton}>Yes</button>
          <button type="button" disabled={pending} onClick={() => onAnswer(false)} className={outlinedButton}>No</button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="space-y-3"
      onSubmit={event => {
        event.preventDefault();
        if (text.trim()) onAnswer(text.trim(), saveGuidance);
      }}
    >
      <label htmlFor={labelId} className="block whitespace-pre-wrap break-words text-sm">{question.question}</label>
      <textarea
        id={labelId}
        rows={3}
        maxLength={2000}
        required
        disabled={pending}
        value={text}
        onChange={event => setText(event.target.value)}
        className="w-full resize-y rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2 text-sm"
      />
      <label className="flex items-start gap-2 text-sm text-on-surface-variant">
        <input type="checkbox" checked={saveGuidance} disabled={pending} onChange={event => setSaveGuidance(event.target.checked)} />
        Save as reusable guidance for other customers. Include only general instructions.
      </label>
      <button type="submit" disabled={pending || !text.trim()} className={primaryButton}>Submit answer</button>
    </form>
  );
}

export default function MessageAiCard({ messageId, canUseDraft, onUseDraft, onHistoryChange, onSuggestion }: {
  messageId: string;
  canUseDraft: boolean;
  onUseDraft?: (draft: string, subject?: string) => void;
  onHistoryChange: () => void;
  onSuggestion: (suggestion: SuggestedAction | null) => void;
}) {
  const url = `/api/website-contact-messages/${messageId}/ai`;
  const [state, setState] = useState<AiState>({ status: "idle" });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (state.status !== "idle" && state.status !== "working" && state.status !== "queued") return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    async function load(start: boolean) {
      try {
        const response = await apiFetch(url, start ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal: controller.signal,
        } : { signal: controller.signal, cache: "no-store" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load the AI assistant.");
        if (controller.signal.aborted) return;
        setState(data);
        if (data.status === "draft") {
          onHistoryChange();
          onSuggestion(data.suggestedTool ? { tool: data.suggestedTool, subject: data.subject } : null);
        }
        if (!start && (data.status === "working" || data.status === "queued")) {
          timer = setTimeout(() => void load(false), 2500);
        }
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(failure instanceof Error ? failure.message : "Could not load the AI assistant.");
        }
      }
    }

    if (state.status === "idle") void load(true);
    else timer = setTimeout(() => void load(false), 1000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, state.status, attempt, onHistoryChange, onSuggestion]);

  async function submit(body: object) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const response = await apiFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 409) {
          setState(data.state ?? { status: "idle" });
          onHistoryChange();
        }
        throw new Error(data.error || "Could not continue with the AI assistant.");
      }
      setState(data);
      onSuggestion(data.status === "draft" && data.suggestedTool ? { tool: data.suggestedTool, subject: data.subject } : null);
      onHistoryChange();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not continue with the AI assistant.");
    } finally {
      setPending(false);
    }
  }

  if (state.status === "disabled") {
    return <p className="text-sm text-on-surface-variant">The AI reply assistant is unavailable. Check the server’s Ollama configuration.</p>;
  }
  if ((state.status === "idle" && !error) || (state.status === "draft" && !onUseDraft)) return null;
  const question = state.status === "question" ? state.question : null;

  return (
    <section aria-labelledby="message-ai-title" className="space-y-3 rounded-xl border border-primary/25 bg-primary/5 p-4">
      <h3 id="message-ai-title" className="text-sm font-semibold">
        {question ? "Question from Jolyne" : "Jolyne · Reply assistant"}
      </h3>
      {question && (
        <StaffQuestionCard
          key={question.id}
          question={question}
          pending={pending}
          onAnswer={(answer, saveGuidance) => void submit({ questionId: question.id, answer, saveGuidance })}
        />
      )}
      {pending && <p role="status" className="text-sm text-on-surface-variant">{question ? "Submitting answer…" : "Retrying…"}</p>}
      {state.status === "queued" && !error && (
        <p role="status" className="text-sm text-on-surface-variant">
          {state.lane === "service" ? "Queued for Inkling." : "Queued for Qwen."}
        </p>
      )}
      {state.status === "working" && !error && (
        <p role="status" className="text-sm text-on-surface-variant">
          {state.lane === "service"
            ? state.routing ? "Inkling is deciding who should handle this message…" : "Inkling is preparing a reply…"
            : state.routing ? "Qwen is sorting this message…" : "Qwen is preparing a reply…"}
        </p>
      )}
      {state.status === "review" && (
        <>
          <p className="break-words text-sm text-on-surface-variant">{state.reason}</p>
          <button type="button" disabled={pending} onClick={() => void submit({ retry: true })} className={outlinedButton}>Try a new draft</button>
        </>
      )}
      {state.status === "draft" && (
        <>
          {!state.template && state.lane === "service" && (
            <p className="text-sm text-on-surface-variant">
              {state.fallback ? "Troubleshooting draft. Inkling couldn’t finish this reply." : "Reviewed with Inkling."}
            </p>
          )}
          {!state.template && state.lane === "routine" && <p className="text-sm text-on-surface-variant">Drafted by Qwen.</p>}
          <button type="button" disabled={!canUseDraft} onClick={() => onUseDraft?.(state.draft, state.subject)} className={primaryButton}>Use draft</button>
        </>
      )}
      {error && <p role="alert" className="text-sm text-error">{error}</p>}
      {state.status === "failed" && (
        <>
          <p role="status" className="text-sm text-on-surface-variant">
            {state.error ? failureText[state.error] ?? "The assistant couldn’t complete this step." : "The previous run ended without reporting a reason. Retry to try again."}
          </p>
          <button type="button" disabled={pending} onClick={() => void submit({ retry: true })} className={outlinedButton}>Retry</button>
        </>
      )}
      {error && (state.status === "idle" || state.status === "working" || state.status === "queued") && (
        <button type="button" onClick={() => { setError(""); setAttempt(value => value + 1); }} className={outlinedButton}>Try again</button>
      )}
    </section>
  );
}
