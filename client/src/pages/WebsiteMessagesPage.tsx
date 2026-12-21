/** Displays messages submitted through the public website contact form. */
import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../lib/api";

const submittedAt = new Intl.DateTimeFormat("en-JM", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "America/Jamaica",
});

type WebsiteMessage = {
  message_id: string;
  first_name: string;
  last_name: string;
  email: string;
  telephone: string | null;
  message: string;
  submitted_at: string;
};

function WebsiteMessagesPage() {
  const [messages, setMessages] = useState<WebsiteMessage[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async (before?: string) => {
    setLoading(true);
    setError("");
    try {
      const response = await apiFetch(`/api/website-contact-messages${before ? `?before=${encodeURIComponent(before)}` : ""}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load website messages.");
      setMessages((current) => before ? [...current, ...data.messages] : data.messages);
      setNext(data.next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not load website messages.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-5 sm:px-6 sm:py-6 lg:px-8 lg:py-8">
      <h1 className="text-2xl font-semibold tracking-tight text-on-surface">Website Messages</h1>
      <section aria-label="Contact form submissions" className="space-y-4">
        {messages.map((item) => (
          <article key={item.message_id} className="rounded-xl border border-outline-variant bg-surface-container-lowest p-4 sm:p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-semibold">{item.first_name} {item.last_name}</h2>
              <time dateTime={item.submitted_at} className="text-xs text-on-surface-variant">{submittedAt.format(new Date(item.submitted_at))}</time>
            </div>
            <p className="mt-1 break-words text-sm text-on-surface-variant">{item.email}{item.telephone && ` · ${item.telephone}`}</p>
            <p className="mt-3 whitespace-pre-wrap break-words text-sm">{item.message}</p>
          </article>
        ))}
        {loading && <p role="status" className="text-sm text-on-surface-variant">Loading messages…</p>}
        {error && <p role="alert" className="text-sm text-error">{error}</p>}
        {!loading && !error && !messages.length && <p className="text-sm text-on-surface-variant">No website messages yet.</p>}
        {!loading && (next || error) && (
          <button type="button" onClick={() => void load(next ?? undefined)} className="rounded-lg bg-surface-container px-4 py-2 text-sm font-medium">
            {error ? "Try again" : "Load older messages"}
          </button>
        )}
      </section>
    </div>
  );
}

export default WebsiteMessagesPage;
