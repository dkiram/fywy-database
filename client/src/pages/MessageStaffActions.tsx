import { useRef, useState } from "react";
import { apiFetch } from "../lib/api";

export type StaffTool = "update_customer_email" | "create_service_ticket";
export type SuggestedAction = { tool: StaffTool; subject?: string };
const button = "rounded-lg border border-outline-variant px-3 py-2 text-sm font-medium hover:bg-surface-container disabled:opacity-50";
const input = "mt-1 block w-full rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2 text-sm";

export default function MessageStaffActions({ messageId, accountNumber, original, suggestion, disabled, onApplied }: {
  messageId: string;
  accountNumber: string;
  original: string;
  suggestion: SuggestedAction | null;
  disabled: boolean;
  onApplied: () => void;
}) {
  const [tool, setTool] = useState<StaffTool | null>(null);
  const [email, setEmail] = useState("");
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const request = useRef<string | null>(null);

  function open(action: StaffTool) {
    setTool(action);
    setEmail("");
    setSummary((suggestion?.tool === action && suggestion.subject || original.split(/\r?\n/, 1)[0]).trim().slice(0, 160));
    setDescription(original.slice(0, 2000));
    setError("");
    setFeedback("");
    request.current = null;
  }

  async function apply(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tool || pending || disabled) return;
    if (!request.current) {
      const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
      request.current = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    setPending(true);
    setError("");
    try {
      const response = await apiFetch(`/api/website-contact-messages/${messageId}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool, requestId: request.current, customerId: accountNumber,
          email, issueSummary: summary, description }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not apply the staff action.");
      setTool(null);
      setFeedback(data.summary);
      onApplied();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not apply the staff action.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-3 border-t border-outline-variant pt-3">
      {suggestion && (
        <p className="text-sm text-on-surface-variant">
          {suggestion.tool === "create_service_ticket" ? "Jolyne suggests opening a service ticket." : "Jolyne suggests updating the account email."}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={disabled || pending} className={button} onClick={() => open("update_customer_email")}>Update email</button>
        <button type="button" disabled={disabled || pending} className={button} onClick={() => open("create_service_ticket")}>Create service ticket</button>
      </div>
      {tool && (
        <form onSubmit={apply} className="space-y-3 rounded-lg bg-surface-container-low p-3">
          {tool === "update_customer_email" ? (
            <label className="block text-sm font-medium">
              Verified new email address
              <input type="email" required maxLength={254} value={email} disabled={disabled || pending} className={input}
                onChange={event => { setEmail(event.target.value); request.current = null; }} />
            </label>
          ) : (
            <>
              <label className="block text-sm font-medium">
                Issue summary
                <input required minLength={3} maxLength={160} value={summary} disabled={disabled || pending} className={input}
                  onChange={event => { setSummary(event.target.value); request.current = null; }} />
              </label>
              <label className="block text-sm font-medium">
                Details
                <textarea maxLength={2000} rows={3} value={description} disabled={disabled || pending} className={input}
                  onChange={event => { setDescription(event.target.value); request.current = null; }} />
              </label>
              <p className="text-xs text-on-surface-variant">The ticket opens for staff to review and assign.</p>
            </>
          )}
          <button type="submit" disabled={disabled || pending} className={button}>
            {pending ? "Saving…" : tool === "update_customer_email" ? "Confirm email update" : "Confirm and create ticket"}
          </button>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-error">{error}</p>}
      {feedback && <p role="status" className="text-sm text-tertiary">{feedback}</p>}
    </div>
  );
}
