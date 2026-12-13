import { useEffect, useRef, useState } from "react";
import { api, type Actor, type ScheduleResult, type ToolExecutionResult } from "../api";
import type { SchedulePlan, ScheduleRequest } from "../../../server/src/contracts";
import type { SolverValidationResult } from "../../../server/src/contracts/schedulingSchemas";
import { ScheduleOutput } from "./ScheduleOutput";
import { TextScheduleIntake } from "./TextScheduleIntake";
import { TracePanel, type TraceTurn } from "./TracePanel";

type Change = { id: string; employee: string; kind: "absence" | "limit"; date: string; start: string; end: string };
type Coverage = { id: string; shiftId: string; requiredEmployees: number };
type Run = (tool: string, args: unknown, status: number, result: ToolExecutionResult) => void;

export function SchedulePlanner({ actor, schedule, turns, onResult, onSchedule }: {
  actor: Actor | null;
  schedule: ScheduleResult | null;
  turns: TraceTurn[];
  onResult: Run;
  /** Called when a schedule is produced outside the tool runner (e.g. from text messages). */
  onSchedule?: (schedule: ScheduleResult) => void;
}) {
  const [mode, setMode] = useState<"planner" | "text">("planner");
  const [start, setStart] = useState(schedule?.weekStart ?? "");
  const [end, setEnd] = useState(schedule?.periodEnd ?? "");
  const [plan, setPlan] = useState<SchedulePlan | null>(null);
  const [planError, setPlanError] = useState("");
  const [error, setError] = useState("");
  const [changes, setChanges] = useState<Change[]>([]);
  const [coverage, setCoverage] = useState<Coverage[]>([]);
  const [running, setRunning] = useState<"generate_schedule" | "validate_schedule" | null>(null);
  const [checked, setChecked] = useState<{ id: number; result: SolverValidationResult } | null>(null);
  const [json, setJson] = useState("{}");
  const retryKey = useRef<{ args: string; key: string } | null>(null);
  const canEdit = actor?.role === "manager";
  const validation = checked && schedule?.draftId === checked.id ? checked.result.validation : schedule?.validation;

  useEffect(() => {
    if (!actor || !canEdit) return;
    let active = true;
    setPlan(null);
    setPlanError("");
    api.scheduleInputs(actor.userId, { weekStart: start || undefined, periodEnd: end || undefined }).then(
      (result) => { if (active) setPlan(result); },
      (err: Error) => { if (active) setPlanError(err.message); },
    );
    return () => { active = false; };
  }, [actor?.userId, canEdit, start, end]);

  function argsFromControls(): ScheduleRequest {
    const limited = changes.filter((change) => change.kind === "limit");
    const absent = changes.filter((change) => change.kind === "absence");
    return {
      weekStart: start || plan?.weekStart,
      periodEnd: end || plan?.periodEnd,
      ...(absent.length ? {
        unavailability: absent.map((a) => ({ employee: a.employee, date: a.date, start: a.start || undefined, end: a.end || undefined })),
      } : {}),
      ...(limited.length ? {
        availabilityLimits: limited.map((a) => ({
          employee: a.employee, date: a.date || undefined, start: a.start || undefined, end: a.end || undefined,
        })),
      } : {}),
      ...(coverage.length ? {
        coverageOverrides: coverage.map(({ shiftId, requiredEmployees }) => ({ shiftId, requiredEmployees })),
      } : {}),
    };
  }

  async function run(tool: NonNullable<typeof running>, args: unknown) {
    if (!actor || running) return;
    setRunning(tool);
    setError("");
    const serialized = JSON.stringify(args);
    if (tool === "generate_schedule" && retryKey.current?.args !== serialized) {
      retryKey.current = { args: serialized, key: crypto.randomUUID() };
    }
    try {
      const { status, body } = await api.callTool(actor.userId, tool, args,
        tool === "generate_schedule" ? retryKey.current?.key : undefined);
      onResult(tool, args, status, body);
      if (!body.ok) {
        setError(body.message);
        return;
      }
      if (tool === "generate_schedule") retryKey.current = null;
      if (tool === "validate_schedule" && schedule?.draftId != null) {
        setChecked({ id: schedule.draftId, result: body.output as SolverValidationResult });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(null);
    }
  }

  function runJson() {
    try {
      void run("generate_schedule", JSON.parse(json) as unknown);
    } catch (err) {
      setError(`Invalid JSON. ${(err as Error).message}`);
    }
  }

  function updateChange(id: string, patch: Partial<Change>) {
    setChanges((items) => items.map((item) => item.id === id ? { ...item, ...patch } : item));
  }

  function updateCoverage(id: string, patch: Partial<Coverage>) {
    setCoverage((items) => items.map((item) => item.id === id ? { ...item, ...patch } : item));
  }

  return (
    <main className="planner">
      <header className="planner-heading">
        <h1>Schedule Planner</h1>
        <span className="muted">{schedule?.timezone ?? plan?.timezone ?? ""}</span>
      </header>
      <nav className="planner-subtabs" aria-label="Planner input">
        <button className={`tab ${mode === "planner" ? "active" : ""}`} aria-current={mode === "planner" ? "page" : undefined}
          onClick={() => setMode("planner")}>Planner controls</button>
        <button className={`tab ${mode === "text" ? "active" : ""}`} aria-current={mode === "text" ? "page" : undefined}
          onClick={() => setMode("text")}>From text messages</button>
      </nav>
      {mode === "text" ? <TextScheduleIntake actor={actor} onSchedule={onSchedule} /> : <>
      {canEdit && (
        <section className="planner-controls" aria-label="Scheduling controls">
          <form className="planner-toolbar" onSubmit={(event) => { event.preventDefault(); void run("generate_schedule", argsFromControls()); }}>
            <label className="field">
              <span>Start date</span>
              <input type="date" value={start || plan?.weekStart || ""} onInput={(event) => setStart(event.currentTarget.value)} />
            </label>
            <label className="field">
              <span>End date</span>
              <input type="date" value={end || plan?.periodEnd || ""} onInput={(event) => setEnd(event.currentTarget.value)} />
            </label>
            <button disabled={!plan || !!running}>
              {running === "generate_schedule" ? "Generating…" : "Generate draft"}
            </button>
            <button
              className="planner-secondary" type="button" disabled={schedule?.draftId == null || !!running}
              onClick={() => void run("validate_schedule", { scheduleId: schedule?.draftId })}
            >
              {running === "validate_schedule" ? "Validating…" : "Validate draft"}
            </button>
          </form>
          <details className="planner-edit">
            <summary>Availability and coverage</summary>
            <p className="small muted">Changes apply to the next draft.</p>
            <div className="planner-changes">
              {changes.map((change) => (
                <div className="planner-change" key={change.id}>
                  <label className="field">
                    <span>Employee</span>
                    <select value={change.employee} onChange={(e) => updateChange(change.id, { employee: e.target.value })}>
                      <option value="">Select employee</option>
                      {plan?.employees.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
                    </select>
                  </label>
                  <label className="field">
                    <span>Availability</span>
                    <select value={change.kind} onChange={(e) => updateChange(change.id, { kind: e.target.value === "absence" ? "absence" : "limit" })}>
                      <option value="absence">Unavailable</option>
                      <option value="limit">Only these hours</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>{change.kind === "absence" ? "Date" : "Date (optional)"}</span>
                    <input type="date" min={plan?.weekStart} max={plan?.periodEnd} value={change.date}
                      onInput={(e) => updateChange(change.id, { date: e.currentTarget.value })} />
                  </label>
                  <label className="field"><span>From</span><input type="time" value={change.start}
                    onInput={(e) => updateChange(change.id, { start: e.currentTarget.value })} /></label>
                  <label className="field"><span>Until</span><input type="time" value={change.end}
                    onInput={(e) => updateChange(change.id, { end: e.currentTarget.value })} /></label>
                  <button className="link" onClick={() => setChanges((items) => items.filter((item) => item.id !== change.id))}>Remove</button>
                </div>
              ))}
              {coverage.map((row) => (
                <div className="planner-change" key={row.id}>
                  <label className="field">
                    <span>Shift</span>
                    <select value={row.shiftId} onChange={(e) => {
                      const shift = plan?.shifts.find((item) => item.id === e.target.value);
                      updateCoverage(row.id, { shiftId: e.target.value, requiredEmployees: shift?.requiredEmployees ?? 1 });
                    }}>
                      <option value="">Select shift</option>
                      {plan?.shifts.map((shift) => (
                        <option key={shift.id} value={shift.id}>{shift.date} {shift.label ?? shift.start} ({shift.requiredEmployees} needed)</option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Staff needed</span>
                    <input type="number" min="1" max="50" value={row.requiredEmployees || ""}
                      onChange={(e) => updateCoverage(row.id, { requiredEmployees: Number(e.target.value) })} />
                  </label>
                  <button className="link" onClick={() => setCoverage((items) => items.filter((item) => item.id !== row.id))}>Remove</button>
                </div>
              ))}
            </div>
            <div className="row wrap">
              <button className="planner-secondary" disabled={!plan} onClick={() => setChanges((items) => [...items, {
                id: crypto.randomUUID(), employee: "", kind: "absence", date: "", start: "", end: "",
              }])}>Add availability change</button>
              <button className="planner-secondary" disabled={!plan} onClick={() => setCoverage((items) => [...items, {
                id: crypto.randomUUID(), shiftId: "", requiredEmployees: 1,
              }])}>Change shift coverage</button>
            </div>
          </details>
          <details className="planner-edit">
            <summary>Run with JSON</summary>
            <p className="small muted">Call the scheduling tool directly without Qwen.</p>
            <label className="field">
              <span>Schedule arguments</span>
              <textarea className="mono" rows={8} spellCheck={false} value={json} onChange={(e) => setJson(e.target.value)} />
            </label>
            <div className="row wrap">
              <button disabled={!!running} onClick={runJson}>Run JSON</button>
              <button className="link" onClick={() => setJson(JSON.stringify(argsFromControls(), null, 2))}>Copy planner inputs</button>
            </div>
          </details>
          {planError && <p className="planner-alert" role="status">{planError}</p>}
          {error && <p className="planner-alert" role="alert">{error}</p>}
        </section>
      )}

      {schedule ? (
        <ScheduleOutput schedule={schedule} validation={validation}
          revalidated={!!checked && checked.id === schedule.draftId} />
      ) : <p className="planner-empty">{canEdit ? "Generate a draft here or ask Qwen in the playground." : "There is no saved schedule for this company."}</p>}
      </>}

      <section className="planner-trace" aria-label="Scheduling execution trace">
        <h2>Execution trace</h2>
        <TracePanel turns={turns} />
      </section>
    </main>
  );
}
