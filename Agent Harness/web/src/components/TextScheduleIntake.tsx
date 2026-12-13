import { useEffect, useMemo, useState } from "react";
import {
  api,
  type Actor,
  type ExtractedConstraint,
  type IntakeGenerateResponse,
  type IntakeMode,
  type IntakeResult,
  type ScheduleIntakeBody,
  type ScheduleResult,
} from "../api";
import type { Employee } from "../../../server/src/contracts";
import { addDays, nextMonday, weekdayOf } from "../../../server/src/util/dates";
import { Json } from "./Json";
import { ScheduleOutput } from "./ScheduleOutput";

type Row = { id: string; speaker: string; text: string };
type Sample = { label: string; mode: IntakeMode; text: string };

/**
 * Realistic examples per demo company. Each thread mixes the cases the intake has to handle:
 * a hedge ("might"), a swap offer, a preference, a partial-day absence, a cancellation and a
 * speaker who is not on the roster.
 */
const SAMPLES: Record<string, Sample[]> = {
  "harbor-lane-cafe": [
    {
      label: "Weekend group thread",
      mode: "group_thread",
      text: [
        "Maya: Hey team, I'm building next week's schedule tonight. Any conflicts?",
        "Theo: I can't do Saturday, my sister's wedding",
        "Lena: I might not be able to work Friday morning, waiting to hear back from my professor",
        "Jordan: I can cover Theo's Saturday if you need",
        "Priya: I'd prefer afternoons next week if possible",
        "Sam: I can't work Wednesday morning, dentist at 10",
        "Theo: never mind, I can do Saturday after all",
        "Chris: hey is this the Harbor Lane schedule chat? I can pick up shifts",
      ].join("\n"),
    },
    {
      label: "Short weekday thread",
      mode: "group_thread",
      text: [
        "Jordan: Heads up, I can't work Tuesday",
        "Priya: I can only work 07:00-12:00 on Thursday",
        "Sam: I'd rather not work mornings this week",
        "Lena: I can cover Jordan's Tuesday",
      ].join("\n"),
    },
    {
      label: "Manager message",
      mode: "manager_request",
      text:
        "Theo is out Saturday. Lena can only work 07:00-12:00 on Friday. Priya prefers afternoons. " +
        "Sam Okafor can't work Wednesday morning.",
    },
  ],
  "brightpath-tutoring": [
    {
      label: "Tutor group thread",
      mode: "group_thread",
      text: [
        "Dana: Planning next week's sessions. Let me know about conflicts by tonight.",
        "Nora: I can't work Thursday, I have a conference",
        "Sam: I can't do Monday evening",
        "Ivy: I might not make it Wednesday, not sure yet",
        "Elijah: I can cover Nora's Thursday if needed",
        "Sam Ortiz: I'd prefer Saturday mornings",
        "Nora: never mind, the conference moved. I can do Thursday",
        "Jamie: Hi! Is there tutoring on Sunday? My son needs help with algebra",
      ].join("\n"),
    },
    {
      label: "Manager message",
      mode: "manager_request",
      text: "Nora is out Thursday. Sam can't do Monday evening. Ivy can only work 15:00-18:00 on Wednesday.",
    },
  ],
  "maple-main-goods": [
    {
      label: "Store group thread",
      mode: "group_thread",
      text: [
        "Rosa: Next week's schedule goes out Friday. Any conflicts?",
        "Mia: I can't work Saturday",
        "Omar: I can only work 12:00-17:00 on Tuesday",
        "Alex: I might need Sunday off, will confirm",
        "Ben: I can cover Mia's Saturday",
        "Alex: I'd rather not work evenings this week",
        "Mia: never mind, I can do Saturday",
        "Kelly: hi this is Kelly from the temp agency, I'm free all week",
      ].join("\n"),
    },
    {
      label: "Manager message",
      mode: "manager_request",
      text: "Mia is off Saturday. Omar can only work 12:00-17:00 on Tuesday. Alex prefers mornings.",
    },
  ],
};

const STATUS_GROUPS: { status: ExtractedConstraint["status"]; title: string; cls: string }[] = [
  { status: "apply", title: "Will apply", cls: "apply" },
  { status: "needs_confirmation", title: "Needs your confirmation", cls: "confirm" },
  { status: "rejected", title: "Rejected", cls: "rejected" },
];

const KIND_LABEL: Record<ExtractedConstraint["kind"], string> = {
  unavailable: "Unavailable",
  available_only: "Only these hours",
  prefers: "Prefers",
  avoids: "Avoids",
  swap_or_cover: "Swap / cover offer",
};

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const newRow = (): Row => ({ id: crypto.randomUUID(), speaker: "", text: "" });

export function TextScheduleIntake({ actor, onSchedule }: {
  actor: Actor | null;
  onSchedule?: (schedule: ScheduleResult) => void;
}) {
  const isManager = actor?.role === "manager";
  const [mode, setMode] = useState<IntakeMode>("group_thread");
  const [inputStyle, setInputStyle] = useState<"paste" | "structured">("paste");
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>(() => [newRow()]);
  const [weekStart, setWeekStart] = useState(() => nextMonday(localToday()));
  const [periodEnd, setPeriodEnd] = useState("");
  const [useModel, setUseModel] = useState(true);
  const [roster, setRoster] = useState<Pick<Employee, "id" | "name">[]>([]);

  const [extracting, setExtracting] = useState(false);
  const [intake, setIntake] = useState<IntakeResult | null>(null);
  const [confirmed, setConfirmed] = useState<Set<string>>(new Set());
  const [generating, setGenerating] = useState(false);
  const [generated, setGenerated] = useState<IntakeGenerateResponse | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!actor || !isManager) return;
    let active = true;
    api.scheduleInputs(actor.userId, {}).then(
      (plan) => { if (active) setRoster(plan.employees); },
      () => { if (active) setRoster([]); },
    );
    return () => { active = false; };
  }, [actor?.userId, isManager]);

  const samples = SAMPLES[actor?.companyId ?? ""] ?? [];
  const structured = mode === "group_thread" && inputStyle === "structured";
  const filledRows = rows.filter((r) => r.speaker.trim() && r.text.trim());
  const hasInput = structured ? filledRows.length > 0 : text.trim().length > 0;
  const weekStartIsMonday = !weekStart || weekdayOf(weekStart) === "monday";
  const busy = extracting || generating;

  if (!actor) return <p className="planner-empty">Loading identity…</p>;
  if (!isManager) {
    return (
      <section className="planner-empty intake-locked" role="status">
        <b>Managers only.</b> Turning text messages into a schedule is limited to managers. You are signed in as{" "}
        {actor.displayName} ({actor.role}); switch the testing identity to a manager to try it.
      </section>
    );
  }

  function loadSample(sample: Sample) {
    setMode(sample.mode);
    setInputStyle("paste");
    setText(sample.text);
    setIntake(null);
    setGenerated(null);
    setError("");
  }

  async function extract() {
    if (!actor || busy || !hasInput) return;
    const body: ScheduleIntakeBody = {
      mode,
      ...(structured
        ? { messages: filledRows.map((r) => ({ speaker: r.speaker.trim(), text: r.text.trim() })) }
        : { text }),
      ...(weekStart ? { weekStart } : {}),
      ...(periodEnd ? { periodEnd } : {}),
      useModel,
    };
    setExtracting(true);
    setError("");
    setGenerated(null);
    try {
      const result = await api.scheduleIntake(actor.userId, body);
      setIntake(result);
      setConfirmed(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExtracting(false);
    }
  }

  async function generate() {
    if (!actor || !intake || busy) return;
    setGenerating(true);
    setError("");
    try {
      const result = await api.generateFromIntake(actor.userId, { intake, confirmedConstraintIds: [...confirmed] });
      setGenerated(result);
      onSchedule?.(result.schedule);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  }

  function toggle(id: string) {
    setConfirmed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const updateRow = (id: string, patch: Partial<Row>) =>
    setRows((items) => items.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  return (
    <section className="intake" aria-label="Schedule from text messages">
      <p className="small muted intake-intro">
        Paste what people said. Rules extract availability first{useModel ? "; Qwen reads only the messages the rules can't explain" : ""}.
        Every constraint must quote the message it came from and name someone on this company's roster, and you
        confirm anything hedged, second-hand or unclear before it reaches the solver.
      </p>

      <div className="intake-toolbar">
        <div className="segmented" role="radiogroup" aria-label="Input type">
          <button type="button" role="radio" aria-checked={mode === "group_thread"}
            className={mode === "group_thread" ? "on" : ""} onClick={() => setMode("group_thread")}>
            Group text thread
          </button>
          <button type="button" role="radio" aria-checked={mode === "manager_request"}
            className={mode === "manager_request" ? "on" : ""} onClick={() => setMode("manager_request")}>
            Manager message
          </button>
        </div>
        {samples.length > 0 && (
          <div className="row wrap intake-samples">
            <span className="small muted">Examples:</span>
            {samples.map((s) => (
              <button type="button" key={s.label} className="chip" onClick={() => loadSample(s)} disabled={busy}>
                {s.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {mode === "group_thread" && (
        <div className="row wrap intake-style">
          <label className="small"><input type="radio" name="intake-style" checked={inputStyle === "paste"}
            onChange={() => setInputStyle("paste")} /> Paste exported thread</label>
          <label className="small"><input type="radio" name="intake-style" checked={inputStyle === "structured"}
            onChange={() => setInputStyle("structured")} /> Enter messages one by one</label>
        </div>
      )}

      {structured ? (
        <div className="intake-rows">
          <datalist id="intake-roster">
            {roster.map((e) => <option key={e.id} value={e.name} />)}
          </datalist>
          {rows.map((row, i) => (
            <div className="intake-row" key={row.id}>
              <label className="field">
                <span>Speaker</span>
                <input list="intake-roster" placeholder="Roster name or other" value={row.speaker}
                  onChange={(e) => updateRow(row.id, { speaker: e.target.value })} />
              </label>
              <label className="field grow">
                <span>Message {i + 1}</span>
                <input placeholder="I can't do Saturday" value={row.text}
                  onChange={(e) => updateRow(row.id, { text: e.target.value })} />
              </label>
              <button type="button" className="link" disabled={rows.length === 1}
                onClick={() => setRows((items) => items.filter((r) => r.id !== row.id))}>Remove</button>
            </div>
          ))}
          <div>
            <button type="button" className="planner-secondary" onClick={() => setRows((items) => [...items, newRow()])}>
              Add message
            </button>
          </div>
        </div>
      ) : (
        <label className="field">
          <span>{mode === "group_thread" ? "Thread (one message per line, “Name: message”)" : "Your message"}</span>
          <textarea rows={mode === "group_thread" ? 9 : 4} spellCheck={false} value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={mode === "group_thread"
              ? "Maya: I can't do Saturday\nTheo: I might be late Friday morning\nJordan: I can cover Theo's Sunday"
              : "Theo is out Saturday. Lena can only work 07:00-12:00 on Friday."} />
        </label>
      )}

      <form className="planner-toolbar intake-period" onSubmit={(e) => { e.preventDefault(); void extract(); }}>
        <label className="field">
          <span>Week start (Monday)</span>
          <input type="date" value={weekStart} onInput={(e) => setWeekStart(e.currentTarget.value)} />
        </label>
        <label className="field">
          <span>End date (optional)</span>
          <input type="date" value={periodEnd} min={weekStart || undefined}
            placeholder={weekStart ? addDays(weekStart, 6) : ""}
            onInput={(e) => setPeriodEnd(e.currentTarget.value)} />
        </label>
        <label className="intake-check small">
          <input type="checkbox" checked={useModel} onChange={(e) => setUseModel(e.target.checked)} />
          Use Qwen for unclear messages
        </label>
        <button disabled={!hasInput || busy || !weekStartIsMonday}>
          {extracting ? "Extracting…" : "Extract constraints"}
        </button>
      </form>
      {!weekStartIsMonday && <p className="planner-alert" role="status">Week start must be a Monday.</p>}
      {error && <p className="planner-alert" role="alert">{error}</p>}

      {intake && (
        <IntakeReview intake={intake} confirmed={confirmed} onToggle={toggle} usedModel={useModel}
          generating={generating} onGenerate={() => void generate()} />
      )}

      {generated && (
        <section className="intake-result" aria-label="Generated schedule">
          <h2>Generated schedule</h2>
          {generated.dropped.length > 0 && (
            <div className="intake-dropped">
              <b>Not applied ({generated.dropped.length})</b>
              <ul className="small">
                {generated.dropped.map((d) => {
                  const c = intake?.constraints.find((x) => x.id === d.id);
                  return (
                    <li key={d.id}>
                      <span className="mono">{d.id}</span>
                      {c && <> · {c.employeeName ?? c.employeeRef} · “{c.evidence}”</>}: {d.reason}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <Json label="ScheduleRequest sent to the solver" value={generated.request} />
          <ScheduleOutput schedule={generated.schedule} />
        </section>
      )}
    </section>
  );
}

function IntakeReview({ intake, confirmed, onToggle, usedModel, generating, onGenerate }: {
  intake: IntakeResult;
  confirmed: Set<string>;
  onToggle: (id: string) => void;
  usedModel: boolean;
  generating: boolean;
  onGenerate: () => void;
}) {
  const byMessage = useMemo(() => {
    const map = new Map<number, ExtractedConstraint[]>();
    for (const c of intake.constraints) {
      const list = map.get(c.messageIndex) ?? [];
      list.push(c);
      map.set(c.messageIndex, list);
    }
    return map;
  }, [intake]);
  const counts = {
    apply: intake.constraints.filter((c) => c.status === "apply").length,
    confirm: intake.constraints.filter((c) => c.status === "needs_confirmation").length,
  };

  return (
    <div className="intake-review">
      <div className="row wrap intake-summary">
        <span className="badge good">{counts.apply} will apply</span>
        <span className="badge warn">{counts.confirm} need confirmation</span>
        <span className="badge neutral">{intake.constraints.length - counts.apply - counts.confirm} rejected</span>
        <span className="small muted">
          {intake.period.weekStart} → {intake.period.periodEnd} · {intake.messages.length} message{intake.messages.length === 1 ? "" : "s"}
        </span>
        {intake.model.error ? (
          <span className="small warn-text">Qwen could not review the whole thread ({intake.model.error}). Review the constraints before generating.</span>
        ) : intake.model.used ? (
          <span className="small muted"><span className="origin model">model</span> Qwen read {intake.model.messagesSent} unclear message{intake.model.messagesSent === 1 ? "" : "s"}.</span>
        ) : usedModel ? (
          <span className="small muted">Rules covered every message; Qwen was not needed.</span>
        ) : null}
      </div>

      <h2>Messages</h2>
      <ol className="intake-messages">
        {intake.messages.map((m) => {
          const ignored = intake.ignoredMessageIndexes.includes(m.index);
          return (
            <li key={m.index} className={ignored ? "ignored" : ""}>
              <span className="intake-speaker">{m.speaker ?? "Manager"}</span>
              <span className="intake-text">
                <Highlighted text={m.text} constraints={byMessage.get(m.index) ?? []} />
              </span>
              {ignored && <span className="small muted"> · no scheduling content</span>}
            </li>
          );
        })}
      </ol>

      <h2>Constraints</h2>
      {intake.constraints.length === 0 && <p className="small muted">No scheduling constraints found in these messages.</p>}
      {STATUS_GROUPS.map((group) => {
        const rows = intake.constraints.filter((c) => c.status === group.status);
        if (!rows.length) return null;
        return (
          <div className={`intake-group ${group.cls}`} key={group.status}>
            <h3>{group.title} <span className="count">{rows.length}</span></h3>
            <div className="intake-table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    {group.status === "needs_confirmation" && <th aria-label="Confirm">Use</th>}
                    <th>Kind</th>
                    <th>Person</th>
                    <th>Day</th>
                    <th>Window</th>
                    <th>Source</th>
                    <th>Evidence / reason</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c) => {
                    const selectable = c.status === "needs_confirmation" && c.kind !== "swap_or_cover";
                    return (
                      <tr key={c.id}>
                        {group.status === "needs_confirmation" && (
                          <td>
                            {selectable ? (
                              <input type="checkbox" aria-label={`Apply ${c.id}`} checked={confirmed.has(c.id)}
                                onChange={() => onToggle(c.id)} />
                            ) : <span className="small muted" title="Swap and cover offers are informational">n/a</span>}
                          </td>
                        )}
                        <td className="nowrap">{KIND_LABEL[c.kind]}</td>
                        <td>
                          {c.employeeName ?? <span className="bad-text">{c.employeeRef}</span>}
                          {c.speaker && c.employeeName !== c.speaker && <div className="small muted">said by {c.speaker}</div>}
                        </td>
                        <td className="nowrap">
                          {c.date ?? (c.weekday ? <span className="capitalize">{c.weekday}</span> : <span className="muted">every day</span>)}
                          {c.date && c.weekday && <div className="small muted capitalize">{c.weekday}</div>}
                        </td>
                        <td className="mono nowrap">
                          {c.start || c.end ? `${c.start ?? "open"}–${c.end ?? "close"}` : <span className="muted">all day</span>}
                        </td>
                        <td><span className={`origin ${c.origin}`}>{c.origin}</span></td>
                        <td className="small">
                          <q>{c.evidence}</q>
                          {c.reason && <div className="muted">{c.reason}</div>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}

      {intake.questions.length > 0 && (
        <div className="intake-questions">
          <h2>Questions to resolve</h2>
          <ul>
            {intake.questions.map((q, i) => (
              <li key={i}>
                {q.messageIndex != null && <span className="small muted">msg {q.messageIndex + 1} · </span>}
                {q.text}
              </li>
            ))}
          </ul>
        </div>
      )}

      <Json label="Schedule request from applied constraints (before confirmations)" value={intake.request} />

      <div className="row wrap intake-generate">
        <button onClick={onGenerate} disabled={generating}>
          {generating ? "Generating…" : "Generate schedule"}
        </button>
        <span className="small muted">
          Uses {counts.apply} applied constraint{counts.apply === 1 ? "" : "s"}
          {confirmed.size > 0 ? ` + ${confirmed.size} you confirmed` : ""}.
        </span>
      </div>
    </div>
  );
}

/** Marks each constraint's evidence inside its message (first occurrence; overlaps keep the earlier mark). */
function Highlighted({ text, constraints }: { text: string; constraints: ExtractedConstraint[] }) {
  const ranges: { start: number; end: number; c: ExtractedConstraint }[] = [];
  for (const c of constraints) {
    if (!c.evidence) continue;
    const at = text.indexOf(c.evidence);
    if (at >= 0) ranges.push({ start: at, end: at + c.evidence.length, c });
  }
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const r of ranges) {
    if (r.start < cursor) continue;
    if (r.start > cursor) parts.push(text.slice(cursor, r.start));
    const cls = r.c.status === "apply" ? "apply" : r.c.status === "needs_confirmation" ? "confirm" : "rejected";
    parts.push(
      <mark key={r.c.id} className={`evidence ${cls}`} title={`${KIND_LABEL[r.c.kind]} · ${r.c.status.replace("_", " ")}${r.c.reason ? ` · ${r.c.reason}` : ""}`}>
        {text.slice(r.start, r.end)}
      </mark>,
    );
    cursor = r.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}
