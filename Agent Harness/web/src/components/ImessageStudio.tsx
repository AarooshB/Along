import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Actor, type ImessageOutcome, type StaffText } from "../api";

interface Contact {
  phone: string;
  actor: Actor;
}

/** One message in a conversation, stored once and rendered from each phone's point of view. */
interface Message {
  id: string;
  /** Sender phone, or "assistant". */
  from: string;
  text: string;
  at: Date;
}

interface Activity {
  id: string;
  at: Date;
  who: string;
  text: string;
  chat: "dm" | "group";
  outcome?: ImessageOutcome;
  error?: string;
  ms: number;
}

type ChatType = "dm" | "group";

const ASSISTANT = "assistant";
const ROUTE_LABEL: Record<ImessageOutcome["route"], string> = {
  unknown_sender: "Unknown number",
  staff_text_ack: "Saved for scheduling",
  agent: "Agent turn",
  group_observed: "Group text · not addressed",
};

const STAFF_SAMPLES = [
  "I can't work Saturday",
  "I might not be able to do Sunday, not sure yet",
  "can I get the 28th off?",
  "I can only work mornings next week",
  "the dishwasher is leaking again",
  "when am I working Friday?",
];
const GROUP_SAMPLES = ["I can't do Saturday", "I can cover Theo's Sunday", "Along, who's working Friday?"];
const MANAGER_SAMPLES = [
  "make next week's schedule from the staff texts",
  "show me all open tasks",
  "what's our time off policy?",
];

const firstName = (a: Actor) => a.displayName.replace(/\s*\(.*\)\s*$/, "").split(" ")[0];
const fullName = (a: Actor) => a.displayName.replace(/\s*\(.*\)\s*$/, "");
const clock = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/**
 * iMessage studio: two phones side by side, each showing ONE person's point of view.
 * Every text goes through POST /api/playground/imessage, the same handler the Photon
 * Interaction Engine calls for a real iPhone.
 */
export function ImessageStudio({
  companyId,
  companyName,
  identities,
  onOutcome,
  openPlanner,
}: {
  companyId: string | undefined;
  companyName: string;
  identities: Actor[];
  onOutcome: (text: string, outcome: ImessageOutcome) => void;
  openPlanner: () => void;
}) {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [threads, setThreads] = useState<Record<string, Message[]>>({});
  const [activity, setActivity] = useState<Activity[]>([]);
  const [inbox, setInbox] = useState<StaffText[]>([]);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  // Fresh assistant conversations per page load and per "Clear", so old turns don't carry over.
  const [run, setRun] = useState(() => crypto.randomUUID().slice(0, 8));

  const manager = identities.find((i) => i.companyId === companyId && i.role === "manager");

  const refreshInbox = useCallback(() => {
    if (manager) api.staffTexts(manager.userId).then(setInbox).catch(() => setInbox([]));
    else setInbox([]);
  }, [manager]);

  useEffect(() => {
    if (!companyId) return;
    setThreads({});
    setActivity([]);
    setError(null);
    api.imessageContacts(companyId).then(setContacts).catch((err) => setError(String(err)));
    refreshInbox();
  }, [companyId, refreshInbox]);

  const threadKey = (chat: ChatType, phone: string) => (chat === "group" ? `group-${companyId}` : `dm-${phone}`);

  async function send(phone: string, chat: ChatType, text: string) {
    const body = text.trim();
    const contact = contacts.find((c) => c.phone === phone);
    if (!body || !contact) return;
    const key = threadKey(chat, phone);
    const append = (m: Message) => setThreads((t) => ({ ...t, [key]: [...(t[key] ?? []), m] }));
    append({ id: crypto.randomUUID(), from: phone, text: body, at: new Date() });
    setPending((p) => ({ ...p, [key]: true }));
    const started = performance.now();
    try {
      const outcome = await api.imessage({
        conversationId: `sim-${run}-${key}`,
        messageId: `sim-${crypto.randomUUID()}`,
        sender: phone,
        text: body,
        sentAt: new Date().toISOString(),
        chatType: chat,
      });
      if (outcome.reply !== null) append({ id: crypto.randomUUID(), from: ASSISTANT, text: outcome.reply, at: new Date() });
      setActivity((a) => [{
        id: crypto.randomUUID(), at: new Date(), who: fullName(contact.actor), text: body, chat, outcome,
        ms: Math.round(performance.now() - started),
      }, ...a]);
      onOutcome(body, outcome);
      refreshInbox();
    } catch (err) {
      setActivity((a) => [{
        id: crypto.randomUUID(), at: new Date(), who: fullName(contact.actor), text: body, chat, error: String(err),
        ms: Math.round(performance.now() - started),
      }, ...a]);
    } finally {
      setPending((p) => ({ ...p, [key]: false }));
    }
  }

  const staffDefault = contacts.find((c) => c.actor.role === "employee")?.phone ?? contacts[0]?.phone ?? "";
  const managerDefault = contacts.find((c) => c.actor.role === "manager")?.phone ?? contacts[1]?.phone ?? "";

  return (
    <div className="studio">
      <div className="studio-intro">
        <div>
          <h2>iMessage</h2>
          <p className="muted">
            Each phone is one person at {companyName || "this company"}. Text the assistant as them, by direct message or in
            the staff group chat. The texts go through the same endpoint a real iPhone uses through Photon.
          </p>
        </div>
        <button className="ghost" onClick={() => { setThreads({}); setActivity([]); setRun(crypto.randomUUID().slice(0, 8)); }}>Clear conversations</button>
      </div>
      {error && <div className="error-box">{error}</div>}

      <div className="studio-grid">
        {contacts.length > 0 && (
          <>
            <Phone
              key={`a-${companyId}`}
              contacts={contacts}
              initialPhone={staffDefault}
              threads={threads}
              pending={pending}
              threadKey={threadKey}
              onSend={send}
            />
            <Phone
              key={`b-${companyId}`}
              contacts={contacts}
              initialPhone={managerDefault}
              threads={threads}
              pending={pending}
              threadKey={threadKey}
              onSend={send}
            />
          </>
        )}

        <aside className="studio-side">
          <section className="result-section">
            <div className="section-head">
              <strong>What the assistant did</strong>
              <span className="count">{activity.length}</span>
            </div>
            {activity.length === 0 ? (
              <p className="empty small">Send a text from either phone. Each one shows up here with how it was handled.</p>
            ) : (
              <ol className="activity">
                {activity.map((a) => <ActivityRow key={a.id} a={a} />)}
              </ol>
            )}
          </section>

          <section className="result-section">
            <div className="section-head">
              <strong>Staff texts saved for the next schedule</strong>
              <span className="count">{inbox.length}</span>
            </div>
            {inbox.length === 0 ? (
              <p className="empty small">None yet. Text something like “I can't work Saturday” as a staff member.</p>
            ) : (
              <ul className="inbox">
                {inbox.slice(-15).map((t) => (
                  <li key={t.id}>
                    <strong>{t.speaker}</strong> <span className="muted small">{t.chatType === "group" ? "group" : "DM"}</span>
                    <div>{t.text}</div>
                  </li>
                ))}
              </ul>
            )}
            <p className="small muted studio-hint">
              Then, on the manager's phone, text “make next week's schedule from the staff texts”.{" "}
              <button className="link" onClick={openPlanner}>Open Schedule Planner</button>
            </p>
          </section>
        </aside>
      </div>
    </div>
  );
}

function Phone({
  contacts,
  initialPhone,
  threads,
  pending,
  threadKey,
  onSend,
}: {
  contacts: Contact[];
  initialPhone: string;
  threads: Record<string, Message[]>;
  pending: Record<string, boolean>;
  threadKey: (chat: ChatType, phone: string) => string;
  onSend: (phone: string, chat: ChatType, text: string) => Promise<void>;
}) {
  const [phone, setPhone] = useState(initialPhone);
  const [chat, setChat] = useState<ChatType>("dm");
  const [draft, setDraft] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const me = contacts.find((c) => c.phone === phone) ?? contacts[0];
  const key = threadKey(chat, me.phone);
  const messages = threads[key] ?? [];
  const busy = !!pending[key];
  const isManager = me.actor.role === "manager";
  const samples = chat === "group" ? GROUP_SAMPLES : isManager ? MANAGER_SAMPLES : STAFF_SAMPLES;
  const nameOf = (from: string) => {
    const c = contacts.find((x) => x.phone === from);
    return c ? firstName(c.actor) : from;
  };

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [messages.length, busy]);

  function submit(text: string) {
    if (!text.trim() || busy) return;
    setDraft("");
    void onSend(me.phone, chat, text);
  }

  return (
    <div className="phone-col">
      <label className="phone-owner">
        <span className="muted small">This phone belongs to</span>
        <select value={me.phone} onChange={(e) => setPhone(e.target.value)}>
          {contacts.map((c) => (
            <option key={c.phone} value={c.phone}>
              {fullName(c.actor)} · {c.actor.role === "manager" ? "manager" : c.actor.displayName.match(/\((.*)\)/)?.[1] ?? "staff"}
            </option>
          ))}
        </select>
      </label>

      <div className="phone">
        <div className="phone-status"><span>{clock(new Date())}</span><span>{me.phone}</span></div>
        <div className="phone-head">
          <div className="avatar">{chat === "group" ? "👥" : "A"}</div>
          <div className="phone-title">{chat === "group" ? "Staff group chat" : "Along"}</div>
          <div className="phone-sub">{chat === "group" ? "everyone + Along" : "team assistant"}</div>
          <div className="seg phone-seg" role="group" aria-label="Conversation">
            <button className={chat === "dm" ? "on" : ""} onClick={() => setChat("dm")}>Along</button>
            <button className={chat === "group" ? "on" : ""} onClick={() => setChat("group")}>Group</button>
          </div>
        </div>

        <div className="phone-thread" ref={scroller} aria-live="polite">
          {messages.length === 0 && (
            <div className="phone-empty">
              {chat === "dm"
                ? `You're ${firstName(me.actor)}. Text the assistant like you would a coworker.`
                : "Everyone's texts show up here. Start a text with “Along,” to ask the assistant."}
            </div>
          )}
          {messages.map((m, i) => {
            const mine = m.from === me.phone;
            const prev = messages[i - 1];
            const showName = chat === "group" && !mine && prev?.from !== m.from;
            return (
              <div key={m.id} className={`bubble-row ${mine ? "mine" : "theirs"}`}>
                {showName && <div className="bubble-name">{m.from === ASSISTANT ? "Along" : nameOf(m.from)}</div>}
                <div className={`bubble ${mine ? "mine" : m.from === ASSISTANT ? "bot" : "theirs"}`}>{m.text}</div>
              </div>
            );
          })}
          {busy && (
            <div className="bubble-row theirs">
              <div className="bubble bot typing" aria-label="Along is typing"><i /><i /><i /></div>
            </div>
          )}
        </div>

        <div className="phone-samples">
          {samples.map((s) => (
            <button key={s} className="chip" disabled={busy} onClick={() => submit(s)}>{s}</button>
          ))}
        </div>
        <form className="phone-compose" onSubmit={(e) => { e.preventDefault(); submit(draft); }}>
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={chat === "group" ? "Text the group" : "iMessage"}
            aria-label={`Message as ${fullName(me.actor)}`}
          />
          <button type="submit" disabled={busy || !draft.trim()} aria-label="Send">↑</button>
        </form>
      </div>
    </div>
  );
}

function ActivityRow({ a }: { a: Activity }) {
  const o = a.outcome;
  const tools = o?.turn?.toolResults ?? [];
  return (
    <li className="activity-row">
      <div className="activity-top">
        <strong>{a.who}</strong>
        <span className="muted small">{a.chat === "group" ? "group" : "DM"} · {clock(a.at)} · {(a.ms / 1000).toFixed(1)}s</span>
      </div>
      <div className="activity-text">“{a.text}”</div>
      {a.error && <div className="error-box">{a.error}</div>}
      {o && (
        <div className="activity-tags">
          <span className={`badge ${o.route === "unknown_sender" ? "bad" : o.route === "agent" ? "neutral" : "good"}`}>
            {ROUTE_LABEL[o.route]}
          </span>
          {tools.map((t, i) => (
            <span key={i} className={`tool-pill ${t.ok ? "" : "failed"}`}>{t.tool}{t.ok ? "" : ` · ${t.errorType}`}</span>
          ))}
          {o.reply === null && <span className="muted small">no reply sent</span>}
        </div>
      )}
      {o?.staffText?.constraints.length ? (
        <ul className="activity-constraints">
          {o.staffText.constraints.map((c, i) => (
            <li key={i}>
              <span className={`status ${c.status}`}>{c.status === "apply" ? "will apply" : c.status === "needs_confirmation" ? "manager confirms" : "not used"}</span>{" "}
              {c.description}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
