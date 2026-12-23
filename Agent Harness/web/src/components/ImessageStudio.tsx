import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Actor, type GroupCoverage, type ImessageOutcome, type MemoryRecord, type ScheduleDraft, type StaffText, type Ticket } from "../api";

interface Contact {
  phone: string;
  actor: Actor;
}

/** One message in a conversation, stored once and rendered from each phone's point of view. */
interface Message {
  id: string;
  /** Sender phone, or "assistant". */
  from: string;
  /** Which assistant spoke ("Along", "Maya's assistant"), for assistant messages. */
  name?: string;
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
  group_bots: "Personal assistants",
};

const MAX_PHONES = 4;

const STAFF_SAMPLES = [
  "I can't work Saturday",
  "I might not be able to do Sunday, not sure yet",
  "can I get the 28th off?",
  "I can only work mornings next week",
  "the dishwasher is leaking again",
  "when am I working Friday?",
];
const GROUP_SAMPLES = [
  "can't make Friday, can someone cover?",
  "yes",
  "approve",
  "Jordan's assistant, is Jordan free Saturday?",
  "I can't do Saturday",
  "the espresso machine is broken again",
  "fixed the espresso machine",
  "Along, who's working Friday?",
];
const MANAGER_SAMPLES = [
  "make next week's schedule from the staff texts",
  "show me all open tasks",
  "what did Priya say about Saturday?",
  "what's our time off policy?",
];

const firstName = (a: Actor) => a.displayName.replace(/\s*\(.*\)\s*$/, "").split(" ")[0];
const fullName = (a: Actor) => a.displayName.replace(/\s*\(.*\)\s*$/, "");
const clock = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const runKey = (companyId: string | undefined) => `imessage-studio-run:${companyId ?? ""}`;
function loadRun(companyId: string | undefined): string {
  try {
    const saved = localStorage.getItem(runKey(companyId));
    if (saved) return saved;
    const fresh = crypto.randomUUID().slice(0, 8);
    localStorage.setItem(runKey(companyId), fresh);
    return fresh;
  } catch {
    return "default";
  }
}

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
  const [tasks, setTasks] = useState<Ticket[]>([]);
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const [memory, setMemory] = useState<MemoryRecord[]>([]);
  const [coverage, setCoverage] = useState<GroupCoverage | null>(null);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const pendingRef = useRef<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  // Conversations are saved on the server, so they survive reloads and restarts. "Clear" starts
  // new ones (new conversation ids); the old ones stay in the transcript and in memory.
  const [run, setRun] = useState(() => loadRun(companyId));
  useEffect(() => setRun(loadRun(companyId)), [companyId]);

  const manager = identities.find((i) => i.companyId === companyId && i.role === "manager");
  const prefix = `sim-${run}-`;
  const groupConversation = `${prefix}group-${companyId}`;

  const refreshSide = useCallback(() => {
    if (!manager) {
      setInbox([]); setTasks([]); setDraft(null); setMemory([]); setCoverage(null);
      return;
    }
    const uid = manager.userId;
    api.groupCoverage(uid, groupConversation).then(setCoverage).catch(() => setCoverage(null));
    api.staffTexts(uid).then(setInbox).catch(() => setInbox([]));
    api.tickets(uid).then(setTasks).catch(() => {});
    api.schedules(uid).then((d) => setDraft(d[0] ?? null)).catch(() => {});
    api.memory(uid).then((m) => setMemory(m.records)).catch(() => {});
  }, [manager, groupConversation]);

  /** Rebuild every thread from the saved transcript (the manager may read all of the company's). */
  const syncThreads = useCallback(async () => {
    if (!manager || !contacts.length) return;
    const convs = await api.conversations(manager.userId, prefix);
    const loaded = await Promise.all(convs.map(async (c) => [c.conversationId.slice(prefix.length), await api.conversationMessages(manager.userId, c.conversationId)] as const));
    const phoneOf = (userId?: string) => contacts.find((c) => c.actor.userId === userId)?.phone;
    const server: Record<string, Message[]> = {};
    for (const [key, msgs] of loaded) {
      server[key] = msgs.map((m) => ({
        id: `s${m.seq}`,
        from: m.senderKind === "assistant" ? ASSISTANT : phoneOf(m.senderUserId) ?? m.senderName,
        ...(m.senderKind === "assistant" ? { name: m.senderName } : {}),
        text: m.text,
        at: new Date(m.sentAt),
      }));
    }
    // A thread that is waiting for a reply keeps its local copy until the reply is saved.
    setThreads((prev) => {
      const next = { ...server };
      for (const [key, busy] of Object.entries(pendingRef.current)) if (busy && prev[key]) next[key] = prev[key];
      return next;
    });
  }, [manager, contacts, prefix]);

  useEffect(() => {
    if (!companyId) return;
    setThreads({});
    setActivity([]);
    setError(null);
    api.imessageContacts(companyId).then(setContacts).catch((err) => setError(String(err)));
    refreshSide();
  }, [companyId, refreshSide]);

  // Poll, so texts from real phones (Photon) and other tabs show up, and the panels stay current.
  useEffect(() => {
    void syncThreads().catch(() => {});
    const timer = setInterval(() => {
      void syncThreads().catch(() => {});
      refreshSide();
    }, 4000);
    return () => clearInterval(timer);
  }, [syncThreads, refreshSide]);

  const threadKey = (chat: ChatType, phone: string) => (chat === "group" ? `group-${companyId}` : `dm-${phone}`);
  const setBusy = (key: string, busy: boolean) => {
    pendingRef.current = { ...pendingRef.current, [key]: busy };
    setPending(pendingRef.current);
  };

  async function send(phone: string, chat: ChatType, text: string) {
    const body = text.trim();
    const contact = contacts.find((c) => c.phone === phone);
    if (!body || !contact) return;
    const key = threadKey(chat, phone);
    const append = (m: Message) => setThreads((t) => ({ ...t, [key]: [...(t[key] ?? []), m] }));
    append({ id: crypto.randomUUID(), from: phone, text: body, at: new Date() });
    setBusy(key, true);
    const started = performance.now();
    try {
      const outcome = await api.imessage({
        conversationId: `${prefix}${key}`,
        messageId: `sim-${crypto.randomUUID()}`,
        sender: phone,
        text: body,
        sentAt: new Date().toISOString(),
        chatType: chat,
      });
      // Several assistants may answer one group text: one bubble each, in order.
      if (outcome.messages?.length) {
        for (const m of outcome.messages) append({ id: crypto.randomUUID(), from: ASSISTANT, name: m.speaker, text: m.text, at: new Date() });
      } else if (outcome.reply !== null) {
        append({ id: crypto.randomUUID(), from: ASSISTANT, text: outcome.reply, at: new Date() });
      }
      setActivity((a) => [{
        id: crypto.randomUUID(), at: new Date(), who: fullName(contact.actor), text: body, chat, outcome,
        ms: Math.round(performance.now() - started),
      }, ...a]);
      onOutcome(body, outcome);
    } catch (err) {
      setActivity((a) => [{
        id: crypto.randomUUID(), at: new Date(), who: fullName(contact.actor), text: body, chat, error: String(err),
        ms: Math.round(performance.now() - started),
      }, ...a]);
    } finally {
      setBusy(key, false);
      void syncThreads().catch(() => {});
      refreshSide();
      // The memory job runs a moment after each text; pick up what it learned.
      setTimeout(refreshSide, 2500);
    }
  }

  function clearConversations() {
    const fresh = crypto.randomUUID().slice(0, 8);
    try { localStorage.setItem(runKey(companyId), fresh); } catch { /* private mode */ }
    setThreads({});
    setActivity([]);
    setRun(fresh);
  }

  const staffDefault = contacts.find((c) => c.actor.role === "employee")?.phone ?? contacts[0]?.phone ?? "";
  const managerDefault = contacts.find((c) => c.actor.role === "manager")?.phone ?? contacts[1]?.phone ?? "";
  // Two phones to start; add up to four to try the group with several people and their assistants.
  const [extraPhones, setExtraPhones] = useState<string[]>([]);
  useEffect(() => setExtraPhones([]), [companyId]);
  const usedPhones = [staffDefault, managerDefault, ...extraPhones];
  const nextPhone = contacts.find((c) => !usedPhones.includes(c.phone))?.phone;

  return (
    <div className="studio">
      <div className="studio-intro">
        <div>
          <h2>iMessage</h2>
          <p className="muted">
            Each phone is one person at {companyName || "this company"}. Text the assistant as them, by direct message or in
            the staff group chat. The texts go through the same endpoint a real iPhone uses through Photon. Conversations
            are saved, so they're still here after a reload, and the assistant remembers what people said.
          </p>
        </div>
        <div className="studio-actions">
          {nextPhone && 2 + extraPhones.length < MAX_PHONES && (
            <button className="ghost" onClick={() => setExtraPhones((p) => [...p, nextPhone])} title="Add another person's phone">Add phone</button>
          )}
          {extraPhones.length > 0 && (
            <button className="ghost" onClick={() => setExtraPhones((p) => p.slice(0, -1))}>Remove phone</button>
          )}
          <button className="ghost" onClick={clearConversations} title="Start new conversations. Saved ones stay in memory.">New conversations</button>
        </div>
      </div>
      {error && <div className="error-box">{error}</div>}

      <div className="studio-grid">
        {contacts.length > 0 && (
          <div className={`studio-phones phones-${2 + extraPhones.length}`}>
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
            {extraPhones.map((phone, i) => (
              <Phone
                key={`x${i}-${companyId}`}
                contacts={contacts}
                initialPhone={phone}
                threads={threads}
                pending={pending}
                threadKey={threadKey}
                onSend={send}
                initialChat="group"
              />
            ))}
          </div>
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

          {coverage?.enabled && (coverage.coverage.length > 0 || coverage.members.length > 0) && (
            <section className="result-section">
              <div className="section-head">
                <strong>Group assistants</strong>
                <span className="count">{coverage.members.filter((m) => m.botEnabled).length} on</span>
              </div>
              <p className="small muted">
                In the group: {coverage.members.map((m) => `${fullName({ displayName: m.displayName } as Actor)}${m.botEnabled ? "" : " (assistant off)"}`).join(", ") || "nobody yet"}
              </p>
              {coverage.coverage.length === 0 ? (
                <p className="empty small">No coverage requests yet. In the group, text “can't make Friday, can someone cover?”.</p>
              ) : (
                <ul className="inbox">
                  {[...coverage.coverage].reverse().slice(0, 6).map((c) => (
                    <li key={c.id}>
                      <strong>#{c.id} {c.shift.date} {c.shift.start}–{c.shift.end}</strong>{" "}
                      <span className={`badge ${c.status === "applied" ? "good" : ["rejected", "declined_all", "expired"].includes(c.status) ? "bad" : "neutral"}`}>{c.status.replace("_", " ")}</span>
                      <div className="muted small">
                        for {c.requesterEmployeeId}{c.candidateEmployeeId ? ` · asked ${c.candidateEmployeeId}` : ""}
                        {coverage.prompts.some((p) => p.coverageId === c.id) ? " · waiting on a reply" : ""}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          <section className="result-section">
            <div className="section-head">
              <strong>Tasks</strong>
              <span className="count">{tasks.filter((t) => t.status !== "done").length} open</span>
            </div>
            {tasks.length === 0 ? (
              <p className="empty small">No tasks yet. Text “the dishwasher is leaking” from any phone, or in the group.</p>
            ) : (
              <ul className="inbox">
                {[...tasks].sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || b.id - a.id).slice(0, 8).map((t) => (
                  <li key={t.id} className={t.status === "done" ? "done" : ""}>
                    <strong>#{t.id} {t.title}</strong>{" "}
                    <span className={`badge ${t.status === "done" ? "good" : "neutral"}`}>{t.status.replace("_", " ")}</span>
                    <div className="muted small">{t.assignee}{t.dueDate ? ` · due ${t.dueDate}` : ""}</div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="result-section">
            <div className="section-head">
              <strong>Latest schedule draft</strong>
              {draft && <span className="count">#{draft.id}</span>}
            </div>
            {draft ? (
              <p className="small">
                Week of {draft.weekStart ?? draft.result.weekStart ?? "?"} · {draft.result.assignments.length} shifts assigned ·{" "}
                {draft.result.draftStatus ?? draft.result.status} · made {new Date(draft.createdAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}{" "}
                <button className="link" onClick={openPlanner}>Open in Schedule Planner</button>
              </p>
            ) : (
              <p className="empty small">No draft yet. On the manager's phone: “make next week's schedule from the staff texts”.</p>
            )}
          </section>

          <section className="result-section">
            <div className="section-head">
              <strong>What the assistant remembers</strong>
              <span className="count">{memory.reduce((n, r) => n + r.facts.filter((f) => f.status === "current").length, 0)}</span>
            </div>
            {memory.length === 0 ? (
              <p className="empty small">Nothing yet. Facts from texts (availability, preferences, decisions, broken equipment) show up here a moment after they're sent.</p>
            ) : (
              <ul className="inbox memory">
                {memory.slice(0, 8).map((r) => (
                  <li key={r.id}>
                    <strong>{r.title}</strong>
                    <ul>
                      {[...r.facts].reverse().slice(0, 4).map((f) => (
                        <li key={f.id} className={f.status}>
                          {f.text} <span className="muted small">· {f.statedOn}{f.status !== "current" ? ` · ${f.status}` : ""}</span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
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
  initialChat = "dm",
}: {
  contacts: Contact[];
  initialPhone: string;
  initialChat?: ChatType;
  threads: Record<string, Message[]>;
  pending: Record<string, boolean>;
  threadKey: (chat: ChatType, phone: string) => string;
  onSend: (phone: string, chat: ChatType, text: string) => Promise<void>;
}) {
  const [phone, setPhone] = useState(initialPhone);
  const [chat, setChat] = useState<ChatType>(initialChat);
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
          <div className="phone-sub">{chat === "group" ? "everyone + their assistants" : "team assistant"}</div>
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
                : "Everyone's texts show up here, and everyone has their own assistant. Try “can't make Friday, can someone cover?”, or start with “Along,” to ask the team assistant."}
            </div>
          )}
          {messages.map((m, i) => {
            const mine = m.from === me.phone;
            const prev = messages[i - 1];
            const showName = chat === "group" && !mine && (prev?.from !== m.from || prev?.name !== m.name);
            // A personal assistant's line starts with its name; the bubble label already shows it.
            const body = m.name && m.text.startsWith(`${m.name}: `) ? m.text.slice(m.name.length + 2) : m.text;
            return (
              <div key={m.id} className={`bubble-row ${mine ? "mine" : "theirs"}`}>
                {showName && <div className="bubble-name">{m.from === ASSISTANT ? m.name ?? "Along" : nameOf(m.from)}</div>}
                <div className={`bubble ${mine ? "mine" : m.from === ASSISTANT ? (m.name && m.name !== "Along" ? "bot persona" : "bot") : "theirs"}`}>{body}</div>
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
