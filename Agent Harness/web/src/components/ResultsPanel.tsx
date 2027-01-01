import { useState } from "react";
import type { Actor, CompanyProfile, ProfileResponse, ScheduleResult, Ticket } from "../api";
import { scheduleStatusLabel } from "../api";
import { BusinessArtifacts } from "./BusinessArtifacts";

export function ResultsPanel(props: {
  sessionId: string;
  actor: Actor | null;
  schedule: ScheduleResult | null;
  tickets: Ticket[];
  profile: ProfileResponse | null;
  flash: string | null;
  artifactRevision?: string;
  onRefresh: () => void;
  openPlanner: () => void;
  onSaveProfile: (p: CompanyProfile) => Promise<void>;
}) {
  return (
    <>
      <div className="panel-head">
        <h2>Company data</h2>
        <button className="link" onClick={props.onRefresh}>
          refresh
        </button>
      </div>
      <div className="scroll results">
        {props.actor?.role === "manager" && props.artifactRevision !== undefined && (
          <Section title="Business files" id="artifacts" flash={null}>
            <BusinessArtifacts key={props.actor.userId + props.sessionId} userId={props.actor.userId}
              sessionId={props.sessionId} revision={props.artifactRevision} />
          </Section>
        )}
        <Section title="Company profile" id="profile" flash={props.flash}>
          {props.profile ? (
            <ProfileView r={props.profile} canEdit={props.actor?.role === "manager"} onSave={props.onSaveProfile} />
          ) : (
            <Empty>No profile stored for this company.</Empty>
          )}
        </Section>

        <Section title={`Task tickets (${props.tickets.length})`} id="tickets" flash={props.flash}>
          {props.tickets.length ? <TicketTable tickets={props.tickets} /> : <Empty>No tickets saved for this company.</Empty>}
        </Section>

        <Section title="Latest schedule" id="schedule" flash={props.flash}
          action={<button className="link" onClick={props.openPlanner}>Open planner</button>}>
          {props.schedule ? <ScheduleView s={props.schedule} /> : <Empty>No schedule draft for this company yet.</Empty>}
        </Section>
      </div>
    </>
  );
}

function Section(props: {
  title: string;
  id: string;
  flash: string | null;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      className={`result-section ${props.flash?.startsWith(`${props.id}:`) ? "flash" : ""}`}
      key={props.flash?.startsWith(`${props.id}:`) ? props.flash : props.id}
    >
      <div className="section-head">
        <h3>{props.title}</h3>
        {props.action}
      </div>
      {props.children}
    </section>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => <div className="empty small">{children}</div>;

function ScheduleView({ s }: { s: ScheduleResult }) {
  return (
    <div>
      <div className="row wrap">
        <span className={`badge ${s.feasible ? "good" : "bad"}`}>{scheduleStatusLabel[s.status]}</span>
        {s.draftId != null && <span className="badge neutral">{s.draftStatus === "incomplete" ? "Incomplete draft" : "Draft"} #{s.draftId}</span>}
        {s.weekStart && <span className="muted small">week of {s.weekStart}</span>}
        <span className="muted small">
          {s.totalHours}/{s.requiredHours} h staffed · {s.stats.nodesExplored} search nodes · {s.stats.durationMs} ms
        </span>
      </div>
      <p className="small">{s.message}</p>

      {s.assignments.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Day</th>
              <th>Shift</th>
              <th>Time</th>
              <th>Staff</th>
            </tr>
          </thead>
          <tbody>
            {s.assignments.map((a, i) => {
              const short = a.employeeIds.length < a.requiredEmployees;
              const newDay = i === 0 || s.assignments[i - 1].date !== a.date;
              return (
                <tr key={a.shiftId} className={`${short ? "short" : ""} ${newDay ? "day-start" : ""}`}>
                  <td>
                    {newDay && (
                      <>
                        <b>{a.weekday.slice(0, 3)}</b> <span className="muted">{a.date.slice(5)}</span>
                      </>
                    )}
                  </td>
                  <td>{a.label ?? a.shiftId}</td>
                  <td className="mono nowrap">
                    {a.start}–{a.end}
                  </td>
                  <td>
                    {a.employeeNames.join(", ") || <span className="muted">nobody</span>}
                    {short && (
                      <span className="short-note">
                        {" "}
                        ({a.employeeIds.length}/{a.requiredEmployees})
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {s.hoursByEmployee.length > 0 && (
        <>
          <h4>Hours by employee</h4>
          <table className="table compact">
            <tbody>
              {s.hoursByEmployee.map((h) => (
                <tr key={h.employeeId}>
                  <td>{h.name}</td>
                  <td className="bar-cell">
                    <div className="bar">
                      <div style={{ width: `${Math.min(100, (h.hours / Math.max(h.maxHours, 1)) * 100)}%` }} />
                    </div>
                  </td>
                  <td className="mono nowrap right">
                    {h.hours}/{h.maxHours}h
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {s.unfilledShifts.length > 0 && (
        <>
          <h4>Unfilled shifts</h4>
          <ul className="small unfilled">
            {s.unfilledShifts.map((u) => (
              <li key={u.shiftId}>
                <b>
                  {u.date} {u.start}–{u.end}
                </b>{" "}
                ({u.assigned}/{u.required}): {u.reason}
                {u.missingRoles && u.missingRoles.length > 0 && (
                  <span className="muted"> · missing {u.missingRoles.map((m) => `${m.required - m.assigned} ${m.role}`).join(", ")}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function TicketTable({ tickets }: { tickets: Ticket[] }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>#</th>
          <th>Title</th>
          <th>Assignee</th>
          <th>Due</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {tickets.map((t) => (
          <tr key={t.id}>
            <td className="mono">{t.id}</td>
            <td>
              {t.title}
              {t.description && t.description !== t.title && <div className="muted small">{t.description}</div>}
            </td>
            <td>{t.assignee}</td>
            <td className="mono nowrap">
              {t.dueDate ?? <span className="muted">none</span>}
              {t.dueTime && ` ${t.dueTime}`}
            </td>
            <td>
              <span className={`status ${t.status}`}>{t.status.replace("_", " ")}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const NP = () => <span className="not-provided">not provided</span>;

function ProfileView({ r, canEdit, onSave }: { r: ProfileResponse; canEdit: boolean; onSave: (p: CompanyProfile) => Promise<void> }) {
  const p = r.profile;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (editing) {
    return (
      <div className="runner">
        <p className="small muted">
          Edit the stored profile (JSON). The server validates it; companyId can't be changed. Anything you leave out is
          treated as not provided.
        </p>
        <textarea className="mono" rows={22} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
        {error && <div className="error-box">{error}</div>}
        <div className="row">
          <button
            onClick={async () => {
              try {
                await onSave(JSON.parse(text));
                setEditing(false);
                setError(null);
              } catch (e) {
                setError(String(e));
              }
            }}
          >
            Save profile
          </button>
          <button className="link" onClick={() => setEditing(false)}>
            cancel
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="profile">
      <div className="row wrap">
        <div className="profile-name grow">{p.businessName}</div>
        <span className={`badge ${p.dataClassification === "fictional_demo" ? "neutral" : "good"}`}>
          {p.dataClassification === "fictional_demo" ? "fictional demo data" : "customer supplied"}
        </span>
        {canEdit && (
          <button
            className="link small"
            onClick={() => {
              setText(JSON.stringify(p, null, 2));
              setEditing(true);
            }}
          >
            edit
          </button>
        )}
      </div>
      <div className="muted small">
        {p.businessType ?? <NP />} · <span className="mono">{p.companyId}</span>
      </div>
      {r.missingFields.length > 0 && (
        <div className="missing small">
          Not provided: {r.missingFields.join(", ")}. The agent is told these are missing and must not invent them.
        </div>
      )}
      <dl className="kv small">
        <dt>About</dt>
        <dd>{p.description ?? <NP />}</dd>
        <dt>Timezone</dt>
        <dd>{p.timezone}</dd>
        <dt>Hours</dt>
        <dd>
          {p.operatingHours.length === 0 && <NP />}
          {p.operatingHours.map((h) => (
            <div key={h.day}>
              <span className="day">{h.day.slice(0, 3)}</span>{" "}
              <span className="mono">{h.open && h.close ? `${h.open}–${h.close}` : "closed"}</span>
            </div>
          ))}
        </dd>
        <dt>Locations</dt>
        <dd>
          {p.locations.length === 0 && <NP />}
          {p.locations.map((l) => (
            <div key={l.name}>
              <b>{l.name}</b>: {l.address}
              {l.phone && ` · ${l.phone}`}
            </div>
          ))}
        </dd>
      </dl>
      <h4>Policies</h4>
      {p.companyPolicies.length === 0 && <NP />}
      <ul className="small policies">
        {p.companyPolicies.map((x) => (
          <li key={x.topic}>
            <b>{x.title}</b> <span className="mono muted">[{x.topic}]</span> {x.details}
          </li>
        ))}
      </ul>
      <h4>Business information</h4>
      {p.relevantBusinessInformation.length === 0 && <NP />}
      <ul className="small policies">
        {p.relevantBusinessInformation.map((x) => (
          <li key={x.topic}>
            <span className="mono muted">[{x.topic}]</span> {x.details}
          </li>
        ))}
      </ul>
    </div>
  );
}
