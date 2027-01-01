import { useEffect, useState } from "react";
import { apiFetch } from "../lib/api";
import MessageStaffActions from "./MessageStaffActions";
import type { SuggestedAction } from "./MessageStaffActions";

type Account = { accountNumber: string; name: string };
type Suggestion = Account & { emailMatches: boolean; phoneMatches: boolean };
type MatchResponse = {
  account: Account | null;
  previousAccount: string | null;
  suggestions: Suggestion[];
  hasMore: boolean;
};
const buttonClass = "rounded-lg border border-outline-variant px-3 py-2 text-sm font-medium hover:bg-surface-container disabled:opacity-50";

export default function MessageAccountLink({ messageId, onChange, disabled, original, suggestion }: {
  messageId: string;
  onChange: () => void;
  disabled: boolean;
  original: string;
  suggestion: SuggestedAction | null;
}) {
  const url = `/api/website-contact-messages/${messageId}/account`;
  const [match, setMatch] = useState<MatchResponse | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<Account[] | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setPending(true);
      try {
        const response = await apiFetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Could not load the linked account.");
        const data = await response.json();
        if (controller.signal.aborted) return;
        setMatch(data);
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
    const name = search.trim();
    if (pending || disabled || name.length < 2) return;
    setResults(null);
    setPending(true);
    setError("");
    try {
      const response = await apiFetch(`/api/customers?search=${encodeURIComponent(name)}`, { cache: "no-store" });
      if (!response.ok) throw new Error("Could not look up customer accounts.");
      const customers: { customer_id: string | number; name: string }[] = await response.json();
      setResults(customers.map(customer => ({ accountNumber: String(customer.customer_id), name: customer.name })));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not look up this account.");
    } finally {
      setPending(false);
    }
  }

  async function save(next: Account | null) {
    if (pending || disabled || !match) return;
    setPending(true);
    setError("");
    try {
      const response = await apiFetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: next?.accountNumber ?? null, previousAccount: match.previousAccount }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not update the linked account.");
      setMatch(data.account ? { ...match, account: data.account, previousAccount: data.account.accountNumber } : null);
      setSearch("");
      setResults(null);
      setSearchOpen(false);
      if (!data.account) setReload(value => value + 1);
      onChange();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not update the linked account.");
    } finally {
      setPending(false);
    }
  }

  const account = match?.account;
  const showSearch = searchOpen || match?.suggestions.length === 0;
  const linkAccount = (candidate: Account, showNumber: boolean, detail?: string) => (
    <li key={candidate.accountNumber} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-container-low px-3 py-2">
      <div>
        <a href={`/customers/${candidate.accountNumber}`} target="_blank" rel="noreferrer" className="text-sm font-medium text-primary underline">
          {candidate.name}{showNumber ? ` · #${candidate.accountNumber}` : ""}
        </a>
        {detail && <p className="text-xs text-on-surface-variant">{detail}</p>}
      </div>
      <button type="button" disabled={pending || disabled} className={buttonClass}
        onClick={() => void save(candidate)}>Confirm verified account</button>
    </li>
  );

  return (
    <section aria-labelledby="message-account-title" className="space-y-2 rounded-xl border border-outline-variant p-4">
      <h3 id="message-account-title" className="text-sm font-semibold">Customer account</h3>
      {match && (account ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <a href={`/customers/${account.accountNumber}`} target="_blank" rel="noreferrer" className="text-sm font-medium text-primary underline">
              #{account.accountNumber} · {account.name}
            </a>
            <button type="button" className={buttonClass} disabled={pending || disabled} onClick={() => void save(null)}>Remove link</button>
          </div>
          <p className="text-xs text-on-surface-variant">Removing the link clears AI replies and answers for this account.</p>
          <MessageStaffActions key={account.accountNumber} messageId={messageId} accountNumber={account.accountNumber}
            original={original} suggestion={suggestion} disabled={disabled || pending} onApplied={onChange} />
        </>
      ) : (
        <>
          {match.suggestions.length > 0 ? (
            <>
              <p className="text-sm text-on-surface-variant">
                {match.suggestions.length === 1 ? "Suggested account" : "Several accounts match this name. Check the customer profile before choosing."}
              </p>
              <ul className="space-y-2">
                {match.suggestions.map(option => {
                  const detail = ["Name", option.emailMatches && "email", option.phoneMatches && "phone"].filter(Boolean).join(", ");
                  return linkAccount(option, match.suggestions.length > 1, `${detail} matched`);
                })}
              </ul>
              {match.hasMore && <p className="text-sm text-on-surface-variant">Search by full name or phone to narrow the results.</p>}
            </>
          ) : <p className="text-sm text-on-surface-variant">No account matches the sender’s name.</p>}
          {!showSearch && <button type="button" className={buttonClass} disabled={pending || disabled} onClick={() => setSearchOpen(true)}>Find a different account</button>}
          {showSearch && (
            <>
              <form className="flex flex-wrap items-end gap-2" onSubmit={findAccount}>
                <label className="text-sm">
                  Customer name or phone
                  <input value={search} type="search" required minLength={2} maxLength={120} disabled={pending || disabled}
                    className="mt-1 block rounded-lg border border-outline-variant bg-surface-container-lowest px-3 py-2"
                    onChange={event => { setSearch(event.target.value); setResults(null); }} />
                </label>
                <button type="submit" disabled={pending || disabled} className={buttonClass}>Search</button>
              </form>
              {results && (results.length > 0 ? (
                <>
                  <ul className="space-y-2">{results.slice(0, 12).map(option => linkAccount(option, results.length > 1))}</ul>
                  {results.length > 12 && <p className="text-sm text-on-surface-variant">Refine your search to see fewer matches.</p>}
                </>
              ) : <p className="text-sm text-on-surface-variant">No accounts found.</p>)}
            </>
          )}
          <p className="text-xs text-on-surface-variant">Verify the sender’s identity and reply address through a trusted account contact before linking. Jolyne can act on this message once linked.</p>
        </>
      ))}
      {pending && <p role="status" className="text-sm text-on-surface-variant">Checking account…</p>}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-error">{error}</p>
          {!match && <button type="button" className={buttonClass} onClick={() => {
            setPending(true);
            setError("");
            setReload(value => value + 1);
          }}>Try again</button>}
        </div>
      )}
    </section>
  );
}
