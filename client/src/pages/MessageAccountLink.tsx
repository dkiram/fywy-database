import { useEffect, useState } from "react";
import { apiFetch } from "../lib/api";

type Account = { accountNumber: string; name: string };
const buttonClass = "rounded-lg border border-outline-variant px-3 py-2 text-sm font-medium hover:bg-surface-container disabled:opacity-50";

export default function MessageAccountLink({ messageId, onChange, disabled }: {
  messageId: string;
  onChange: () => void;
  disabled: boolean;
}) {
  const url = `/api/website-contact-messages/${messageId}/account`;
  const [account, setAccount] = useState<Account | null>(null);
  const [candidate, setCandidate] = useState<Account | null>(null);
  const [number, setNumber] = useState("");
  const [pending, setPending] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await apiFetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Could not load the linked account.");
        const data = await response.json();
        if (controller.signal.aborted) return;
        setAccount(data.account);
        setLoaded(true);
      } catch {
        if (!controller.signal.aborted) setError("Could not load the linked account.");
      } finally {
        if (!controller.signal.aborted) setPending(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [url, reload]);

  async function findAccount(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = number.trim();
    if (pending || disabled || !/^[1-9]\d{0,9}$/.test(id)) return;
    setCandidate(null);
    setPending(true);
    setError("");
    try {
      const response = await apiFetch(`/api/customers/${id}`, { cache: "no-store" });
      if (!response.ok) throw new Error(response.status === 404 ? "Customer account not found." : "Could not look up this account.");
      const customer = await response.json();
      setCandidate({ accountNumber: String(customer.customer_id), name: customer.name });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not look up this account.");
    } finally {
      setPending(false);
    }
  }

  async function save(next: Account | null) {
    if (pending || disabled) return;
    setPending(true);
    setError("");
    try {
      const response = await apiFetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: next?.accountNumber ?? null, previousAccount: account?.accountNumber ?? null }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not update the linked account.");
      setAccount(data.account);
      setCandidate(null);
      setNumber("");
      onChange();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not update the linked account.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-labelledby="message-account-title" className="space-y-2 rounded-xl border border-outline-variant p-4">
      <h3 id="message-account-title" className="text-sm font-semibold">Customer account</h3>
      {loaded && (account ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <a href={`/customers/${account.accountNumber}`} target="_blank" rel="noreferrer" className="text-sm font-medium text-primary underline">
              #{account.accountNumber} · {account.name}
            </a>
            <button type="button" className={buttonClass} disabled={pending || disabled} onClick={() => void save(null)}>Remove link</button>
          </div>
          <p className="text-xs text-on-surface-variant">Removing the link clears AI replies and answers for this account.</p>
        </>
      ) : (
        <>
          <form className="flex flex-wrap items-end gap-2" onSubmit={findAccount}>
            <label className="text-sm">
              Account number
              <input value={number} inputMode="numeric" required maxLength={10} pattern="[1-9][0-9]*" disabled={pending || disabled}
                className="mt-1 block w-40 rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2"
                onChange={event => { setNumber(event.target.value); setCandidate(null); }} />
            </label>
            <button type="submit" disabled={pending || disabled} className={buttonClass}>Look up</button>
          </form>
          {candidate && (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span>#{candidate.accountNumber} · {candidate.name}</span>
              <button type="button" disabled={pending || disabled} className={buttonClass}
                onClick={() => void save(candidate)}>Confirm verified account</button>
            </div>
          )}
          <p className="text-xs text-on-surface-variant">Verify the sender’s account before linking it for the AI.</p>
        </>
      ))}
      {pending && <p role="status" className="text-sm text-on-surface-variant">Checking account…</p>}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-error">{error}</p>
          {!loaded && <button type="button" className={buttonClass} onClick={() => {
            setPending(true);
            setError("");
            setReload(value => value + 1);
          }}>Try again</button>}
        </div>
      )}
    </section>
  );
}
