import { useEffect, useMemo, useState } from "react";
import { api, type Actor, type ImessageOutcome, type StaffText } from "../api";

interface Contact {
  phone: string;
  actor: Actor;
}

interface Bubble {
  id: string;
  from: "staff" | "assistant" | "note";
  who?: string;
  text: string;
}

const SAMPLES = [
  "I can't work Saturday",
  "I might not be able to do Sunday, not sure yet",
  "can I get the 28th off?",
  "I can only work mornings next week",
  "the dishwasher is leaking again",
  "Along, who's working Friday?",
  "make next week's schedule from the staff texts",
];

const ROUTE_LABEL: Record<ImessageOutcome["route"], string> = {
  unknown_sender: "unknown number",
  staff_text_ack: "stored for scheduling · acknowledged without the model",
  agent: "agent turn",
  group_observed: "group text · not addressed, no reply",
};

/**
 * Text the harness as a seeded phone number, the way the Photon Interaction Engine does.
 * Direct messages always get a reply; in the staff group chat the assistant only answers
 * when addressed ("Along, …") but still collects availability texts.
 */
export function ImessageSimulator({
  companyId,
  viewer,
  onOutcome,
}: {
  companyId: string | undefined;
  /** The playground identity: the staff-text inbox is shown when it is a manager. */
  viewer: Actor | null;
  onOutcome: (text: string, outcome: ImessageOutcome) => void;
}) {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [phone, setPhone] = useState("");
  const [chatType, setChatType] = useState<"dm" | "group">("dm");
  const [threads, setThreads] = useState<Record<string, Bubble[]>>({});
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [inbox, setInbox] = useState<StaffText[]>([]);
  const [error, setError] = useState<string | null>(null);

  const isManager = viewer?.role === "manager" && viewer.companyId === companyId;

  useEffect(() => {
    if (!companyId) return;
    setThreads({});
    api.imessageContacts(companyId)
      .then((rows) => {
        setContacts(rows);
        setPhone(rows.find((c) => c.actor.role === "employee")?.phone ?? rows[0]?.phone ?? "");
      })
      .catch((err) => setError(String(err)));
  }, [companyId]);

  const refreshInbox = useMemo(() => () => {
    if (isManager && viewer) api.staffTexts(viewer.userId).then(setInbox).catch(() => setInbox([]));
    else setInbox([]);
  }, [isManager, viewer]);
  useEffect(refreshInbox, [refreshInbox]);

  const sender = contacts.find((c) => c.phone === phone);
  const conversationId = chatType === "group" ? `sim-group-${companyId}` : `sim-dm-${phone}`;
  const bubbles = threads[conversationId] ?? [];
  const firstName = (a: Actor) => a.displayName.replace(/\s*\(.*\)\s*$/, "");

  async function send(text: string) {
    const body = text.trim();
    if (!body || !sender || busy) return;
    const key = conversationId;
    const push = (...b: Bubble[]) => setThreads((t) => ({ ...t, [key]: [...(t[key] ?? []), ...b] }));
    push({ id: crypto.randomUUID(), from: "staff", who: firstName(sender.actor), text: body });
    setDraft("");
    setBusy(true);
    setError(null);
    try {
      const outcome = await api.imessage({
        conversationId: key,
        messageId: `sim-${crypto.randomUUID()}`,
        sender: phone,
        text: body,
        sentAt: new Date().toISOString(),
        chatType,
      });
      const notes: string[] = [ROUTE_LABEL[outcome.route]];
      for (const c of outcome.staffText?.constraints ?? []) notes.push(`${c.status}: ${c.description}`);
      push({ id: crypto.randomUUID(), from: "note", text: notes.join("\n") });
      if (outcome.reply !== null) push({ id: crypto.randomUUID(), from: "assistant", text: outcome.reply });
      onOutcome(body, outcome);
      refreshInbox();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="imsg">
      <div className="imsg-controls">
        <div className="seg" role="group" aria-label="Conversation">
          <button className={chatType === "dm" ? "on" : ""} onClick={() => setChatType("dm")}>Direct message</button>
          <button className={chatType === "group" ? "on" : ""} onClick={() => setChatType("group")}>Staff group chat</button>
        </div>
        <label className="select-label">
          Texting as
          <select value={phone} onChange={(e) => setPhone(e.target.value)}>
            {contacts.map((c) => (
              <option key={c.phone} value={c.phone}>
                {c.actor.displayName} · {c.phone}{c.actor.role === "manager" ? " · manager" : ""}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <div className="error-box">{error}</div>}

      <div className="imsg-thread" aria-live="polite">
        {bubbles.length === 0 && (
          <div className="empty">
            {chatType === "dm"
              ? "Text the assistant as this person. Availability is stored for the manager; problems become tickets."
              : "Everyone's texts land here. Availability is stored silently; start with “Along,” to ask the assistant."}
          </div>
        )}
        {bubbles.map((b) => (
          <div key={b.id} className={`imsg-bubble ${b.from}`}>
            {b.from === "staff" && chatType === "group" && <div className="msg-role">{b.who}</div>}
            <div className="msg-body">{b.text}</div>
          </div>
        ))}
        {busy && <div className="imsg-bubble assistant"><span className="dots" /></div>}
      </div>

      <div className="chips">
        {SAMPLES.map((s) => (
          <button key={s} className="chip" disabled={busy} onClick={() => send(s)}>{s}</button>
        ))}
      </div>
      <form className="composer imsg-composer" onSubmit={(e) => { e.preventDefault(); void send(draft); }}>
        <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="iMessage" aria-label="Message text" />
        <button type="submit" disabled={busy || !draft.trim()}>Send</button>
      </form>

      {isManager && (
        <div className="result-section">
          <div className="section-head">
            <strong>Staff texts collected for scheduling</strong>
            <span className="count">{inbox.length}</span>
          </div>
          {inbox.length === 0 ? (
            <div className="empty small">None yet. Text availability as a staff member.</div>
          ) : (
            <ul className="policies small">
              {inbox.slice(-12).map((t) => (
                <li key={t.id}><strong>{t.speaker}</strong>: {t.text} <span className="muted">({t.chatType})</span></li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
