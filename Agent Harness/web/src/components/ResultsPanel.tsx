import type { CompanyProfile, ScheduleResult, Ticket } from "../api";

export function ResultsPanel(props: {
  schedule: ScheduleResult | null;
  tickets: Ticket[];
  profile: CompanyProfile | null;
  flash: string | null;
  onRefreshTickets: () => void;
}) {
  return (
    <>
      <div className="panel-head">
        <h2>Results</h2>
      </div>
      <div className="scroll results">
        <Section title="Schedule" id="schedule" flash={props.flash}>
          {props.schedule ? <ScheduleView s={props.schedule} /> : <Empty>No schedule generated yet.</Empty>}
        </Section>

        <Section
          title={`Task tickets (${props.tickets.length})`}
          id="tickets"
          flash={props.flash}
          action={
            <button className="link" onClick={props.onRefreshTickets}>
              refresh
            </button>
          }
        >
          {props.tickets.length ? <TicketTable tickets={props.tickets} /> : <Empty>No tickets saved yet.</Empty>}
        </Section>

        <Section title="Company profile" id="profile" flash={props.flash}>
          {props.profile ? (
            <ProfileView p={props.profile} />
          ) : (
            <Empty>Shown when the agent calls get_company_profile.</Empty>
          )}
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

const STATUS_LABEL: Record<ScheduleResult["status"], string> = {
  feasible: "Feasible",
  infeasible: "Infeasible",
  search_limit_reached: "Search limit reached",
  too_large: "Too large",
};

function ScheduleView({ s }: { s: ScheduleResult }) {
  return (
    <div>
      <div className="row wrap">
        <span className={`badge ${s.feasible ? "good" : "bad"}`}>{STATUS_LABEL[s.status]}</span>
        {s.draftId != null && <span className="badge neutral">Draft #{s.draftId}</span>}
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
            <td className="mono nowrap">{t.dueDate ?? <span className="muted">none</span>}</td>
            <td>
              <span className={`status ${t.status}`}>{t.status.replace("_", " ")}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ProfileView({ p }: { p: CompanyProfile }) {
  return (
    <div className="profile">
      <div className="profile-name">{p.name}</div>
      <div className="muted small">{p.businessType}</div>
      <dl className="kv small">
        {p.address && (
          <>
            <dt>Address</dt>
            <dd>{p.address}</dd>
          </>
        )}
        {p.phone && (
          <>
            <dt>Phone</dt>
            <dd>{p.phone}</dd>
          </>
        )}
        <dt>Timezone</dt>
        <dd>{p.timezone}</dd>
        <dt>Hours</dt>
        <dd>
          {p.openingHours.map((h) => (
            <div key={h.day}>
              <span className="day">{h.day.slice(0, 3)}</span>{" "}
              <span className="mono">{h.open && h.close ? `${h.open}–${h.close}` : "closed"}</span>
            </div>
          ))}
        </dd>
      </dl>
      <h4>Policies</h4>
      <ul className="small policies">
        {p.policies.map((x) => (
          <li key={x.title}>
            <b>{x.title}.</b> {x.details}
          </li>
        ))}
      </ul>
    </div>
  );
}
