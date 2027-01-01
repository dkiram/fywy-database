/** Shows contact submissions and lets Head Office track their replies. */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "../lib/api";
import MessageAiCard from "./MessageAiCard";
import MessageConversation from "./MessageConversation";
import MessageAccountLink from "./MessageAccountLink";
import type { SuggestedAction } from "./MessageStaffActions";

const statusLabels = {
  new: "New",
  replied: "Replied",
  follow_up: "Follow up",
  done: "Done",
  spam: "Spam",
};

const statusStyles = {
  new: "bg-primary/10 text-primary",
  replied: "bg-secondary-container text-secondary",
  follow_up: "bg-warning-container text-warning",
  done: "bg-tertiary/10 text-tertiary",
  spam: "bg-error/10 text-error",
};

type MessageStatus = keyof typeof statusLabels;

const messageStatuses = Object.keys(statusLabels) as MessageStatus[];
const defaultSubject = "Thanks for reaching out to Fywy Wireless";

const submittedAt = new Intl.DateTimeFormat("en-JM", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "America/Jamaica",
});

type ContactMessage = {
  message_id: string;
  first_name: string;
  last_name: string;
  email: string;
  telephone: string | null;
  message: string;
  jolyne_reply?: string | null;
  submitted_at: string;
  status: MessageStatus;
  source: "airtable" | "website";
};

function StatusBadge({ status }: { status: MessageStatus }) {
  return (
    <span className={`shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ${statusStyles[status]}`}>
      {statusLabels[status]}
    </span>
  );
}

function MessageDialog({ message, onClose, onStatusChange }: {
  message: ContactMessage;
  onClose: () => void;
  onStatusChange: (status: MessageStatus) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState(message.status);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [reply, setReply] = useState("");
  const [subject, setSubject] = useState(defaultSubject);
  const [sending, setSending] = useState(false);
  const [replyFeedback, setReplyFeedback] = useState<{ sent: boolean; text: string } | null>(null);
  const replyRequest = useRef<string | null>(null);
  const replyFromAi = useRef(false);
  const [accountRevision, setAccountRevision] = useState(0);
  const [suggestedAction, setSuggestedAction] = useState<SuggestedAction | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const refreshHistory = useCallback(() => setHistoryRevision(value => value + 1), []);
  const busy = saving || sending;

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  async function saveStatus(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const response = await apiFetch(`/api/website-contact-messages/${message.message_id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, previousStatus: message.status }),
      });
      const data = await response.json();
      if (response.status === 409) onStatusChange(data.status);
      if (!response.ok) throw new Error(data.error || "Could not update the status.");
      onStatusChange(data.status);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not update the status.");
    } finally {
      setSaving(false);
    }
  }

  async function sendReply(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !reply.trim() || !subject.trim()) return;
    const requestId = replyRequest.current ?? Array.from(
      crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    replyRequest.current = requestId;
    setSending(true);
    setReplyFeedback(null);
    try {
      const response = await apiFetch(`/api/website-contact-messages/${message.message_id}/replies`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, subject, text: reply }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not send the reply.");
      onStatusChange(data.status);
      setStatus(data.status);
      setReply("");
      setSubject(defaultSubject);
      replyRequest.current = null;
      replyFromAi.current = false;
      setReplyFeedback({ sent: true, text: "Email sent." });
      refreshHistory();
    } catch (failure) {
      setReplyFeedback({ sent: false, text: failure instanceof Error ? failure.message : "Could not send the reply." });
    } finally {
      setSending(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="message-title"
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={event => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
      className="fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto rounded-2xl bg-surface-container-lowest p-0 text-on-surface shadow-2xl backdrop:bg-black/50"
    >
      <div>
        <header className="flex items-start justify-between gap-4 border-b border-surface-container px-5 py-4 sm:px-6">
          <div className="min-w-0">
            <h2 id="message-title" className="break-words text-xl font-semibold">{message.first_name} {message.last_name}</h2>
            <p className="mt-1 text-sm text-on-surface-variant">
              <time dateTime={message.submitted_at}>{submittedAt.format(new Date(message.submitted_at))}</time>
              {message.source === "airtable" && " · Imported from Airtable"}
            </p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close message" className="shrink-0 rounded-full p-2 text-on-surface-variant hover:bg-surface-container disabled:opacity-50">
            <span aria-hidden="true" className="material-symbols-outlined">close</span>
          </button>
        </header>

        <div className="space-y-5 px-5 py-5 sm:px-6">
          <dl className="grid gap-4 sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-xs font-medium text-on-surface-variant">First name</dt>
              <dd className="mt-1 break-words text-sm">{message.first_name || "—"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs font-medium text-on-surface-variant">Last name</dt>
              <dd className="mt-1 break-words text-sm">{message.last_name || "—"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs font-medium text-on-surface-variant">Email</dt>
              <dd className="mt-1 break-words text-sm">{message.email || "—"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs font-medium text-on-surface-variant">Telephone</dt>
              <dd className="mt-1 break-words text-sm">{message.telephone || "—"}</dd>
            </div>
          </dl>
          <MessageConversation
            messageId={message.message_id}
            original={message.message}
            submittedAt={message.submitted_at}
            revision={historyRevision}
            onStatus={value => {
              if (messageStatuses.includes(value as MessageStatus) && value !== message.status) {
                setStatus(value as MessageStatus);
                onStatusChange(value as MessageStatus);
              }
            }}
            formatDate={date => submittedAt.format(new Date(date))}
          />

          {(message.status === "new" || message.status === "follow_up") && (
            <>
              <MessageAccountLink
                messageId={message.message_id}
                disabled={busy}
                original={message.message}
                suggestion={suggestedAction}
                onChange={() => {
                  if (replyFromAi.current) {
                    setReply("");
                    setSubject(defaultSubject);
                    replyRequest.current = null;
                    replyFromAi.current = false;
                  }
                  setAccountRevision(value => value + 1);
                  setSuggestedAction(null);
                  refreshHistory();
                }}
              />
              <MessageAiCard
                key={accountRevision}
                messageId={message.message_id}
                onHistoryChange={refreshHistory}
                onSuggestion={setSuggestedAction}
                canUseDraft={!busy && !reply.trim()}
                onUseDraft={message.email ? (draft, proposedSubject) => {
                  setReply(draft);
                  setSubject(proposedSubject || defaultSubject);
                  replyFromAi.current = true;
                  replyRequest.current = null;
                  setReplyFeedback(null);
                  dialogRef.current?.querySelector<HTMLTextAreaElement>("#message-reply")?.focus();
                } : undefined}
              />
            </>
          )}

          <form onSubmit={sendReply} className="space-y-3 border-t border-surface-container pt-4">
            {message.email ? (
              <label htmlFor="message-reply" className="block text-sm font-semibold">Reply by email</label>
            ) : <h3 className="text-sm font-semibold">Reply by email</h3>}
            {message.email ? (
              <>
                <p className="break-words text-sm text-on-surface-variant">To {message.email}</p>
                <label className="block text-sm font-medium">
                  Subject
                  <input
                    value={subject}
                    onChange={event => {
                      setSubject(event.target.value);
                      replyRequest.current = null;
                      setReplyFeedback(null);
                    }}
                    required
                    maxLength={100}
                    disabled={busy}
                    className="mt-1 block w-full rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2 text-sm"
                  />
                </label>
                <textarea
                  id="message-reply"
                  value={reply}
                  onChange={event => {
                    setReply(event.target.value);
                    replyRequest.current = null;
                    setReplyFeedback(null);
                  }}
                  required
                  maxLength={10000}
                  rows={4}
                  disabled={busy}
                  className="w-full resize-y rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2 text-sm"
                />
                <button type="submit" disabled={busy || !reply.trim() || !subject.trim()} className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary disabled:opacity-50">
                  {sending ? "Sending…" : "Send email"}
                </button>
              </>
            ) : <p className="text-sm text-on-surface-variant">No email address was provided.</p>}
            {replyFeedback && (
              <p role={replyFeedback.sent ? "status" : "alert"} className={`text-sm ${replyFeedback.sent ? "text-tertiary" : "text-error"}`}>
                {replyFeedback.text}
              </p>
            )}
          </form>

          {error && <p role="alert" className="text-sm text-error">{error}</p>}
          <form onSubmit={saveStatus} className="flex flex-wrap items-end gap-3 border-t border-surface-container pt-4">
            <label className="text-sm font-medium">
              Status
              <select
                value={status}
                onChange={event => setStatus(event.target.value as MessageStatus)}
                disabled={busy}
                className="mt-1 block min-w-36 rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2 text-sm"
              >
                {messageStatuses.map(value => <option key={value} value={value}>{statusLabels[value]}</option>)}
              </select>
            </label>
            <button type="submit" disabled={busy || status === message.status} className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary disabled:opacity-50">
              {saving ? "Saving…" : "Save status"}
            </button>
          </form>
        </div>
      </div>
    </dialog>
  );
}

function MessagesPage() {
  const [messages, setMessages] = useState<ContactMessage[]>([]);
  const [selected, setSelected] = useState<ContactMessage | null>(null);
  const [filter, setFilter] = useState<MessageStatus | "">("");
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async (before?: string, background = false) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!background) setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (before) params.set("before", before);
      if (filter) params.set("status", filter);
      const response = await apiFetch(`/api/website-contact-messages?${params}`, { signal: controller.signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load messages.");
      if (controller.signal.aborted) return;
      setMessages(current => before ? [...current, ...data.messages] : data.messages);
      setNext(data.next);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : "Could not load messages.");
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  useEffect(() => {
    if (selected || loading || messages.length > 20) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load(undefined, true);
    }, 10000);
    return () => clearInterval(timer);
  }, [selected, loading, messages.length, load]);

  function updateSelectedStatus(status: MessageStatus) {
    if (!selected) return;
    const updated = { ...selected, status };
    setSelected(updated);
    setMessages(current => current.flatMap(item => {
      if (item.message_id !== selected.message_id) return [item];
      return filter && filter !== status ? [] : [updated];
    }));
  }

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6 lg:px-8 lg:py-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight text-on-surface">Messages</h1>
        <select
          aria-label="Filter by status"
          value={filter}
          onChange={event => {
            setLoading(true);
            setError("");
            setMessages([]);
            setNext(null);
            setFilter(event.target.value as MessageStatus | "");
          }}
          className="rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2 text-sm text-on-surface"
        >
          <option value="">All statuses</option>
          {messageStatuses.map(value => <option key={value} value={value}>{statusLabels[value]}</option>)}
        </select>
      </div>

      <section aria-label="Contact form submissions" className="space-y-2.5">
        {messages.map(item => (
          <button
            key={item.message_id}
            type="button"
            onClick={() => setSelected(item)}
            aria-haspopup="dialog"
            aria-label={`Open message from ${item.first_name} ${item.last_name}, ${statusLabels[item.status]}`}
            className="group flex w-full items-center gap-3 rounded-xl border border-outline-variant bg-surface-container-lowest px-4 py-3 text-left transition hover:border-primary/50 hover:bg-surface-container-low focus-visible:outline-2 focus-visible:outline-primary sm:gap-5 sm:px-5"
          >
            <span className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[minmax(10rem,1fr)_minmax(0,2fr)] sm:items-center sm:gap-6">
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold text-on-surface">{item.first_name} {item.last_name}</span>
                <span className="mt-0.5 block truncate text-xs text-on-surface-variant">{item.email}</span>
              </span>
              <span className="min-w-0 text-sm text-on-surface-variant">
                <span className="line-clamp-2 break-words sm:line-clamp-1">{item.message}</span>
                {item.jolyne_reply && <span className="mt-1 block truncate"><strong>Jolyne:</strong> {item.jolyne_reply}</span>}
              </span>
            </span>
            <span className="flex shrink-0 flex-col items-end gap-1.5">
              <StatusBadge status={item.status} />
              <time dateTime={item.submitted_at} className="hidden whitespace-nowrap text-xs text-on-surface-variant md:block">
                {submittedAt.format(new Date(item.submitted_at))}
              </time>
            </span>
            <span aria-hidden="true" className="material-symbols-outlined shrink-0 text-lg text-on-surface-variant group-hover:text-primary">chevron_right</span>
          </button>
        ))}
        {loading && <p role="status" className="py-4 text-sm text-on-surface-variant">Loading messages…</p>}
        {error && <p role="alert" className="py-3 text-sm text-error">{error}</p>}
        {!loading && !error && !messages.length && <p className="py-4 text-sm text-on-surface-variant">No messages found.</p>}
        {!loading && (next || error) && (
          <button type="button" onClick={() => void load(next ?? undefined)} className="rounded-lg bg-surface-container px-4 py-2 text-sm font-medium">
            {error ? "Try again" : "Load older messages"}
          </button>
        )}
      </section>

      {selected && (
        <MessageDialog
          key={selected.message_id}
          message={selected}
          onClose={() => setSelected(null)}
          onStatusChange={updateSelectedStatus}
        />
      )}
    </div>
  );
}

export default MessagesPage;
