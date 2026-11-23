import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Actor,
  type CompanySummary,
  type Health,
  type ProfileResponse,
  type ScheduleResult,
  type ScheduleDraft,
  type Ticket,
  type ToolExecutionResult,
  type ToolInfo,
  type TraceEvent,
  type ImessageOutcome,
} from "./api";
import { ChatPanel, type ChatEntry } from "./components/ChatPanel";
import { ImessageStudio } from "./components/ImessageStudio";
import { ResultsPanel } from "./components/ResultsPanel";
import { SchedulePlanner } from "./components/SchedulePlanner";
import { ScenarioPanel, type ScenarioRun } from "./components/ScenarioPanel";
import { ToolRunner } from "./components/ToolRunner";
import { TracePanel, type TraceTurn } from "./components/TracePanel";
import type { Scenario } from "./scenarios";

const newSessionId = () => `web-${crypto.randomUUID().slice(0, 8)}`;
const STORAGE_KEY = "harness.identity";

export function App() {
  const [companies, setCompanies] = useState<CompanySummary[]>([]);
  const [identities, setIdentities] = useState<Actor[]>([]);
  const [userId, setUserId] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) ?? "cafe-manager";
    } catch {
      return "cafe-manager";
    }
  });
  const [view, setView] = useState<"playground" | "schedule" | "imessage">("playground");
  const activeUser = useRef(userId);
  activeUser.current = userId;
  const [sessionId, setSessionId] = useState(newSessionId);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [turns, setTurns] = useState<TraceTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [schedule, setSchedule] = useState<ScheduleResult | null>(null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [profile, setProfile] = useState<ProfileResponse | null>(null);
  const [middleTab, setMiddleTab] = useState<"trace" | "runner" | "scenarios">("trace");
  const [flash, setFlash] = useState<string | null>(null);
  const [scenarioRuns, setScenarioRuns] = useState<Record<string, ScenarioRun>>({});

  const actor = identities.find((i) => i.userId === userId) ?? null;
  const company = companies.find((c) => c.companyId === actor?.companyId) ?? null;
  const scopedSchedule = schedule?.companyId === actor?.companyId ? schedule : null;
  const scopedTurns = turns.filter((turn) => turn.userId === userId);
  const companyIdentities = useMemo(
    () => identities.filter((i) => i.companyId === actor?.companyId),
    [identities, actor?.companyId],
  );

  const loadDirectory = useCallback(async () => {
    const [cs, ids] = await Promise.all([api.companies(), api.identities()]);
    setCompanies(cs);
    setIdentities(ids);
    return ids;
  }, []);

  const refreshData = useCallback(async (uid: string) => {
    await Promise.all([
      api.tickets(uid).catch(() => []).then((rows) => { if (activeUser.current === uid) setTickets(rows); }),
      api.profile(uid).catch(() => null).then((row) => { if (activeUser.current === uid) setProfile(row); }),
      api
        .schedules(uid)
        .catch(() => [])
        .then((drafts) => { if (activeUser.current === uid) setSchedule(drafts[0]?.result ?? null); }),
    ]);
  }, []);

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth(null));
    api.tools().then(setTools).catch(() => {});
    loadDirectory()
      .then((ids) => {
        if (!ids.some((i) => i.userId === userId) && ids[0]) setUserId(ids[0].userId);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switching identity (and therefore possibly company) starts a fresh conversation
  // and reloads every panel for that identity's company.
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, userId);
    } catch {
      /* ignore */
    }
    setSessionId(newSessionId());
    setMessages([]);
    setSchedule(null);
    setTickets([]);
    setProfile(null);
    refreshData(userId);
  }, [userId, refreshData]);

  // Texts (iMessage studio or a real phone) change tickets and drafts on the server: reload on every view switch.
  useEffect(() => {
    refreshData(activeUser.current);
  }, [view, refreshData]);

  function switchCompany(companyId: string) {
    const ids = identities.filter((i) => i.companyId === companyId);
    const sameRole = ids.find((i) => i.role === actor?.role) ?? ids[0];
    if (sameRole) setUserId(sameRole.userId);
  }

  const applyToolOutput = useCallback(
    (kind: string | undefined, output: unknown) => {
      if (activeUser.current !== userId) return;
      if (kind === "schedule" || kind === "schedule_draft") {
        setSchedule(kind === "schedule_draft" ? (output as ScheduleDraft).result : output as ScheduleResult);
        setFlash(`schedule:${Date.now()}`);
      } else if (kind === "schedule_intake") {
        // schedule_from_messages returns { intake, schedule }; show the schedule like generate_schedule does.
        const result = (output as { schedule?: ScheduleResult } | null)?.schedule;
        if (result) {
          setSchedule(result);
          setFlash(`schedule:${Date.now()}`);
        }
      } else if (kind === "ticket" || kind === "tickets") {
        api.tickets(userId).then((rows) => { if (activeUser.current === userId) setTickets(rows); }).catch(() => {});
        setFlash(`tickets:${Date.now()}`);
      } else if (kind === "company_profile" || kind === "company_profile_update") {
        api.profile(userId).then((row) => { if (activeUser.current === userId) setProfile(row); }).catch(() => {});
        setFlash(`profile:${Date.now()}`);
      }
    },
    [userId],
  );

  async function send(text: string, asUser = userId, session = sessionId) {
    setMessages((m) => [...m, { role: "user", content: text }]);
    setBusy(true);
    try {
      const result = await api.chat(asUser, session, text);
      if (activeUser.current === asUser) setMessages((m) => [
        ...m,
        {
          role: result.failed ? "error" : "assistant",
          content: result.reply,
          durationMs: result.durationMs,
          tools: result.toolResults.map((t) => ({ name: t.tool, ok: t.ok, errorType: t.errorType })),
        },
      ]);
      setTurns((t) => [
        {
          id: crypto.randomUUID(),
          source: "chat",
          userId: asUser,
          label: text,
          who: `${result.actor.displayName} @ ${company?.businessName ?? result.actor.companyId}`,
          events: result.trace ?? [],
          at: new Date(),
          durationMs: result.durationMs,
        },
        ...t,
      ]);
      for (const r of result.toolResults ?? []) if (r.ok) applyToolOutput(r.resultKind, r.output);
      return result;
    } catch (err) {
      if (activeUser.current === asUser) setMessages((m) => [...m, { role: "error", content: `Request failed: ${String(err)}` }]);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    await api.resetChat(userId, sessionId).catch(() => {});
    setSessionId(newSessionId());
    setMessages([]);
  }

  async function runScenario(s: Scenario) {
    // Each scenario runs in a fresh session as its own identity.
    if (s.userId !== userId) setUserId(s.userId);
    for (const step of s.setup ?? []) await api.callTool(step.userId, step.tool, step.args).catch(() => {});
    const session = newSessionId();
    setSessionId(session);
    setMessages([]);
    setMiddleTab("scenarios");
    const result = await send(s.prompt, s.userId, session);
    if (result) {
      setScenarioRuns((r) => ({
        ...r,
        [s.id]: {
          reply: result.reply,
          tools: result.toolResults.map((t) => `${t.tool}${t.ok ? "" : ` (${t.errorType})`}`),
          durationMs: result.durationMs,
          verdict: null,
        },
      }));
    }
    refreshData(s.userId);
  }

  function onImessage(text: string, outcome: ImessageOutcome) {
    const turn = outcome.turn;
    if (turn) {
      setTurns((t) => [
        {
          id: crypto.randomUUID(),
          source: "chat",
          userId,
          label: `iMessage: ${text}`,
          who: `${turn.actor.displayName} @ ${company?.businessName ?? turn.actor.companyId} (by text)`,
          events: turn.trace ?? [],
          at: new Date(),
          durationMs: turn.durationMs,
        },
        ...t,
      ]);
      for (const r of turn.toolResults ?? []) if (r.ok) applyToolOutput(r.resultKind, r.output);
    }
    refreshData(userId);
  }

  function onDirectResult(tool: string, args: unknown, status: number, result: ToolExecutionResult) {
    const now = new Date().toISOString();
    const events: TraceEvent[] = [
      { seq: 1, timestamp: now, type: "tool_call", iteration: 0, callId: "direct", tool, arguments: args },
      ...(result.httpTrace ?? []).map((exchange, i): TraceEvent => ({
        seq: i + 2, timestamp: now, type: "tool_http", iteration: 0, callId: "direct", tool, exchange,
      })),
      result.ok
        ? {
            seq: (result.httpTrace?.length ?? 0) + 2,
            timestamp: now,
            type: "tool_result",
            iteration: 0,
            callId: "direct",
            tool,
            input: result.input,
            output: result.output,
            resultKind: result.resultKind,
            ignoredArguments: result.ignoredArguments,
            durationMs: result.durationMs,
          }
        : {
            seq: (result.httpTrace?.length ?? 0) + 2,
            timestamp: now,
            type: "tool_error",
            iteration: 0,
            callId: "direct",
            tool,
            errorType: result.errorType,
            message: result.message,
            input: result.input,
            issues: result.issues,
            durationMs: result.durationMs,
          },
    ];
    setTurns((t) => [
      {
        id: crypto.randomUUID(),
        source: "direct",
        userId,
        label: `${tool} → HTTP ${status}`,
        who: `${actor?.displayName ?? userId} @ ${company?.businessName ?? ""}`,
        events,
        at: new Date(),
        durationMs: result.durationMs,
      },
      ...t,
    ]);
    if (result.ok) applyToolOutput(result.resultKind, result.output);
  }

  async function createCompany() {
    const name = prompt("Business name for a new (empty) onboarding company:");
    if (!name) return;
    const tz = prompt("IANA timezone:", "America/Chicago");
    if (!tz) return;
    try {
      const { manager } = await api.createCompany(name, tz);
      await loadDirectory();
      setUserId(manager.userId);
    } catch (err) {
      alert(String(err));
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">◆</span> Agent Harness Playground
        </div>
        <div className="selectors">
          <label className="select-label">
            <span>Company</span>
            <select value={actor?.companyId ?? ""} onChange={(e) => switchCompany(e.target.value)}>
              {companies.map((c) => (
                <option key={c.companyId} value={c.companyId}>
                  {c.businessName}
                  {c.dataClassification === "fictional_demo" ? " (fictional demo)" : " (onboarding)"}
                </option>
              ))}
            </select>
          </label>
          <label className="select-label">
            <span>Testing identity</span>
            <select value={userId} onChange={(e) => setUserId(e.target.value)}>
              {companyIdentities.map((i) => (
                <option key={i.userId} value={i.userId}>
                  {i.displayName} · {i.role}
                </option>
              ))}
            </select>
          </label>
          {actor && <span className={`badge role ${actor.role}`}>{actor.role}</span>}
          <button className="link small" onClick={createCompany} title="Create an empty company to test onboarding">
            + onboarding company
          </button>
        </div>
        <div className="topbar-meta">
          <span className="mono muted small">session {sessionId}</span>
          <HealthBadge health={health} />
        </div>
      </header>

      <nav className="workspace-tabs" aria-label="Workspace">
        <button className={`tab ${view === "playground" ? "active" : ""}`} aria-current={view === "playground" ? "page" : undefined}
          onClick={() => setView("playground")}>Playground</button>
        <button className={`tab ${view === "schedule" ? "active" : ""}`} aria-current={view === "schedule" ? "page" : undefined}
          onClick={() => setView("schedule")}>Schedule Planner</button>
        <button className={`tab ${view === "imessage" ? "active" : ""}`} aria-current={view === "imessage" ? "page" : undefined}
          onClick={() => setView("imessage")}>iMessage</button>
      </nav>

      {view === "imessage" ? (
        <ImessageStudio
          companyId={actor?.companyId}
          companyName={company?.businessName ?? ""}
          identities={identities}
          onOutcome={onImessage}
          openPlanner={() => setView("schedule")}
        />
      ) : view === "schedule" ? (
        <SchedulePlanner key={userId} actor={actor} schedule={scopedSchedule}
          turns={scopedTurns.filter((turn) => turn.events.some((e) =>
            e.type === "tool_call" && ["generate_schedule", "validate_schedule", "get_schedule", "schedule_from_messages", "schedule_from_staff_texts"].includes(e.tool)))}
          onResult={onDirectResult}
          onSchedule={(result) => {
            if (activeUser.current !== userId) return;
            setSchedule(result);
            setFlash(`schedule:${Date.now()}`);
          }} />
      ) : <main className="columns">
        <section className="panel">
          <ChatPanel
            messages={messages}
            busy={busy}
            onSend={(t) => send(t)}
            onReset={reset}
            actor={actor}
            companyName={company?.businessName ?? null}
          />
        </section>

        <section className="panel">
          <div className="panel-head tabs">
            <button className={middleTab === "trace" ? "tab active" : "tab"} onClick={() => setMiddleTab("trace")}>
              Execution inspector {scopedTurns.length > 0 && <span className="count">{scopedTurns.length}</span>}
            </button>
            <button className={middleTab === "runner" ? "tab active" : "tab"} onClick={() => setMiddleTab("runner")}>
              Call tool directly
            </button>
            <button className={middleTab === "scenarios" ? "tab active" : "tab"} onClick={() => setMiddleTab("scenarios")}>
              Test scenarios
            </button>
            {middleTab === "trace" && scopedTurns.length > 0 && (
              <button className="link" onClick={() => setTurns((all) => all.filter((turn) => turn.userId !== userId))}>
                clear
              </button>
            )}
          </div>
          {middleTab === "trace" && <TracePanel turns={scopedTurns} />}
          {middleTab === "runner" && <ToolRunner key={userId} tools={tools} actor={actor} onResult={onDirectResult} />}
          {middleTab === "scenarios" && (
            <ScenarioPanel
              busy={busy}
              runs={scenarioRuns}
              identities={identities}
              companies={companies}
              onRun={runScenario}
              onVerdict={(id, verdict) =>
                setScenarioRuns((r) => (r[id] ? { ...r, [id]: { ...r[id], verdict } } : r))
              }
            />
          )}
        </section>

        <section className="panel">
          <ResultsPanel
            actor={actor}
            schedule={scopedSchedule}
            openPlanner={() => setView("schedule")}
            tickets={tickets}
            profile={profile}
            flash={flash}
            onRefresh={() => refreshData(userId)}
            onSaveProfile={async (p) => {
              const saved = await api.saveProfile(userId, p);
              setProfile(saved);
              loadDirectory();
              setFlash(`profile:${Date.now()}`);
            }}
          />
        </section>
      </main>}
    </div>
  );
}

function HealthBadge({ health }: { health: Health | null }) {
  if (!health) return <span className="badge bad">API offline</span>;
  return (
    <span
      className={`badge ${health.llm.ok ? "good" : "bad"}`}
      title={`${health.llm.message} · profile context: ${health.profileContextMode} · engines: action=${health.adapters.action}, memory=${health.adapters.memory}`}
    >
      {health.llm.name} · {health.llm.ok ? "ready" : health.llm.message}
    </span>
  );
}
