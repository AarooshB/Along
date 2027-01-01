import { useState } from "react";
import type { CompanyProfile, ProfileResponse, ScheduleResult } from "../api";
import { scheduleStatusLabel } from "../api";

export function ScheduleView({ s }: { s: ScheduleResult }) {
  return (
    <div>
      <div className="row wrap">
        <span className={`badge ${s.feasible ? "good" : "bad"}`}>{scheduleStatusLabel[s.status]}</span>
        {s.draftId != null && <span className="badge neutral">{s.draftStatus === "incomplete" ? "Incomplete draft" : "Draft"} #{s.draftId}</span>}
        {s.weekStart && <span className="muted small">week of {s.weekStart}</span>}
        <span className="muted small">
          {s.totalHours} of {s.requiredHours} hours staffed
        </span>
      </div>
      <p>{s.message}</p>

      {s.assignments.length > 0 && (
        <div className="work-table-scroll" tabIndex={0} role="region" aria-label="Shift assignments"><table className="table">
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
        </table></div>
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

const NP = () => <span className="not-provided">not provided</span>;

export function ProfileView({ r, canEdit, onSave }: { r: ProfileResponse; canEdit: boolean; onSave: (p: CompanyProfile) => Promise<void> }) {
  const p = r.profile;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (editing) {
    return (
      <div className="runner">
        <p className="small muted">
          Edit the company profile as JSON. Keep the company ID and include any fields you want to save.
        </p>
        <textarea aria-label="Company profile JSON" className="mono" rows={22} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
        {error && <div role="alert" className="error-box">{error}</div>}
        <div className="row">
          <button disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onSave(JSON.parse(text));
                setEditing(false);
                setError(null);
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Saving…" : "Save profile"}
          </button>
          <button className="link" disabled={saving} onClick={() => { setEditing(false); setError(null); }}>
            Cancel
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
            Edit profile
          </button>
        )}
      </div>
      <div className="muted small">
        {p.businessType ?? <NP />} · <span className="mono">{p.companyId}</span>
      </div>
      {r.missingFields.length > 0 && (
        <div className="missing small">
          Not provided: {r.missingFields.join(", ")}.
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
