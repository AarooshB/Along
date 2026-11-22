import { useState } from "react";
import { scheduleStatusLabel, type ScheduleResult } from "../api";
import type { ShiftAssignment } from "../../../server/src/contracts";
import { addDays, weekdayOf, WEEKDAYS } from "../../../server/src/util/dates";

/** Calendar + solver diagnostics for one schedule result. Shared by the planner and the text intake. */
export function ScheduleOutput({ schedule, validation, revalidated = false }: {
  schedule: ScheduleResult;
  /** Defaults to the schedule's own assignment check. */
  validation?: ScheduleResult["validation"];
  /** True when `validation` comes from an explicit re-validation run. */
  revalidated?: boolean;
}) {
  const check = validation ?? schedule.validation;
  return (
    <>
      <Calendar key={`${schedule.weekStart}/${schedule.periodEnd}`} schedule={schedule} />
      <section className="planner-diagnostics" aria-label="Solver diagnostics">
        <div>
          <h2>Solver diagnostics</h2>
          <p>{schedule.message}</p>
          <dl className="planner-metrics">
            <div><dt>Staff hours</dt><dd>{hours(schedule.totalHours)} of {hours(schedule.requiredHours)}</dd></div>
            <div><dt>Unfilled positions</dt><dd>{schedule.unfilledShifts.reduce((sum, shift) => sum + shift.required - shift.assigned, 0)}</dd></div>
            <div><dt>Solver time</dt><dd>{schedule.stats.durationMs} ms</dd></div>
          </dl>
          {check && schedule.draftStatus !== "none" && <p className="small" role="status">
            {revalidated ? "Revalidation" : "Assignment check"}{" · "}
            {check.complete ? "Complete and valid" : check.valid ? "Valid assignments, incomplete coverage" : "Constraint conflicts"}
          </p>}
          {check?.constraintViolations.map((issue, i) => <p className="planner-alert" key={i}>{issue.message}</p>)}
          {schedule.diagnostics?.filter((issue) => !issue.shiftId).map((issue, i) => <p className="small muted" key={i}>{issue.message}</p>)}
          {schedule.unfilledShifts.length > 0 && (
            <ul className="planner-gaps">
              {schedule.unfilledShifts.map((shift) => (
                <li key={shift.shiftId}>
                  <b>{shift.date} · {shift.label ?? shift.start}</b> {shift.assigned}/{shift.required} staffed
                  {shift.missingRoles?.map((role) => (
                    <div className="bad-text" key={role.role}>{role.required - role.assigned} missing · {role.role}</div>
                  ))}
                  <div className="muted">{shift.reason}</div>
                </li>
              ))}
            </ul>
          )}
          {schedule.optimization && (
            <details className="planner-edit">
              <summary>Optimization score {schedule.optimization.score} · {schedule.optimization.optimal ? "optimal" : "best found"}</summary>
              <dl className="planner-costs">
                <dt>Fairness deviation</dt><dd>{schedule.optimization.components.fairness}</dd>
                <dt>Preferred-hour shortfall (min)</dt><dd>{schedule.optimization.components.preferredHours}</dd>
                <dt>Outside shift preferences</dt><dd>{schedule.optimization.components.shiftPreferences}</dd>
                <dt>Undesired shifts</dt><dd>{schedule.optimization.components.undesirableShifts}</dd>
                <dt>Extra shifts per day</dt><dd>{schedule.optimization.components.fragmentation}</dd>
              </dl>
            </details>
          )}
        </div>
        <div>
          <h2>Hours by employee</h2>
          <ul className="planner-hours">
            {schedule.hoursByEmployee.map((employee) => (
              <li key={employee.employeeId}>
                <div className="row"><b>{employee.name}</b><span>{hours(employee.hours)} h</span></div>
                <div className="muted small">Weekly cap {hours(employee.maxHours)} h</div>
                {check?.minutesByEmployee.find((item) => item.employeeId === employee.employeeId)?.weeks.map((week) => (
                  <div className="small muted" key={week.weekStart}>{week.weekStart} · {hours(week.minutes / 60)} h</div>
                ))}
              </li>
            ))}
          </ul>
        </div>
      </section>
    </>
  );
}

function hours(value: number) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
}

function Calendar({ schedule }: { schedule: ScheduleResult }) {
  const [page, setPage] = useState(0);
  const first = schedule.weekStart ?? schedule.assignments[0]?.date;
  if (!first) return null;
  const firstMonday = addDays(first, -WEEKDAYS.indexOf(weekdayOf(first)));
  const last = schedule.periodEnd ?? addDays(first, 6);
  const week = addDays(firstMonday, page * 7);
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  const labelDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  const label = (date: string) => labelDate.format(new Date(`${date}T00:00:00Z`));
  const byDate = new Map<string, ShiftAssignment[]>();
  for (const assignment of schedule.assignments) {
    const day = byDate.get(assignment.date) ?? [];
    day.push(assignment);
    byDate.set(assignment.date, day);
  }
  return (
    <section className="planner-calendar" aria-label="Weekly schedule">
      <header className="calendar-header">
        <div>
          <h2>{label(week)}–{label(days[6])}</h2>
          <div className="row wrap">
            <span className={`badge ${schedule.feasible ? "good" : "bad"}`}>{scheduleStatusLabel[schedule.status]}</span>
            {schedule.draftId != null && <span className="small">
              {schedule.draftStatus === "incomplete" ? "Incomplete draft" : "Draft"} #{schedule.draftId}
            </span>}
            {schedule.draftId == null && schedule.draftStatus !== "none" && <span className="small">Unsaved preview</span>}
          </div>
        </div>
        <div className="row">
          <button className="planner-secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous week</button>
          <button className="planner-secondary" disabled={addDays(week, 7) > last} onClick={() => setPage(page + 1)}>Next week</button>
        </div>
      </header>
      <div className="calendar-viewport" tabIndex={0} aria-label="Seven days of scheduled shifts">
        <div className="calendar-grid">
          {days.map((day, index) => (
            <div className={`calendar-day ${day < first || day > last ? "outside" : ""}`} key={day}>
              <h3>{WEEKDAYS[index].slice(0, 3)} <span>{label(day)}</span></h3>
              {byDate.get(day)?.map((shift) => {
                const missing = shift.requiredEmployees - shift.employeeIds.length;
                return (
                  <article className={`calendar-shift ${missing ? "unfilled" : ""}`} key={shift.shiftId}>
                    <time className="mono">{shift.start}–{shift.end}{shift.end < shift.start ? " +1 day" : ""}</time>
                    <b>{shift.label ?? "Shift"}</b>
                    <ul>{shift.employeeNames.map((name, i) => <li key={shift.employeeIds[i]}>{name}</li>)}</ul>
                    {missing > 0 && <span className="calendar-shortage">{missing} unfilled</span>}
                  </article>
                );
              }) ?? (day >= first && day <= last ? <p className="small muted calendar-no-shifts">No shifts</p> : null)}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
