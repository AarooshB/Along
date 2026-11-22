import { useCallback, useEffect, useState } from "react";
import {
  api,
  type CompanyProfile,
  type Health,
  type ScheduleResult,
  type Ticket,
  type ToolExecutionResult,
  type ToolInfo,
  type TraceEvent,
} from "./api";
import { ChatPanel, type ChatEntry } from "./components/ChatPanel";
import { ResultsPanel } from "./components/ResultsPanel";
import { ToolRunner } from "./components/ToolRunner";
import { TracePanel, type TraceTurn } from "./components/TracePanel";

const newSessionId = () => `web-${crypto.randomUUID().slice(0, 8)}`;

export function App() {
  const [sessionId, setSessionId] = useState(newSessionId);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [turns, setTurns] = useState<TraceTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [schedule, setSchedule] = useState<ScheduleResult | null>(null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [profile, setProfile] = useState<CompanyProfile | null>(null);
  const [middleTab, setMiddleTab] = useState<"trace" | "runner">("trace");
  const [flash, setFlash] = useState<string | null>(null);

  const refreshTickets = useCallback(() => api.tickets().then(setTickets).catch(() => {}), []);

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth(null));
    api.tools().then(setTools).catch(() => {});
    refreshTickets();
    api
      .schedules()
      .then((drafts) => drafts[0] && setSchedule((s) => s ?? drafts[0].result))
      .catch(() => {});
  }, [refreshTickets]);

  /** Route a successful tool output to the right results section. */
  const applyToolOutput = useCallback(
    (tool: string, kind: string | undefined, output: unknown) => {
      if (kind === "schedule" || tool === "generate_schedule") {
        setSchedule(output as ScheduleResult);
        setFlash(`schedule:${Date.now()}`);
      } else if (kind === "ticket" || kind === "tickets") {
        refreshTickets();
        setFlash(`tickets:${Date.now()}`);
      } else if (kind === "company_profile") {
        setProfile(output as CompanyProfile);
        setFlash(`profile:${Date.now()}`);
      }
    },
    [refreshTickets],
  );

  async function send(text: string) {
    setMessages((m) => [...m, { role: "user", content: text }]);
    setBusy(true);
    try {
      const result = await api.chat(sessionId, text);
      setMessages((m) => [
        ...m,
        {
          role: result.failed ? "error" : "assistant",
          content: result.reply,
          tools: result.toolResults.map((t) => ({ name: t.tool, ok: t.ok })),
        },
      ]);
      setTurns((t) => [
        { id: crypto.randomUUID(), source: "chat", label: text, events: result.trace ?? [], at: new Date() },
        ...t,
      ]);
      for (const r of result.toolResults ?? []) if (r.ok) applyToolOutput(r.tool, r.resultKind, r.output);
    } catch (err) {
      setMessages((m) => [...m, { role: "error", content: `Request failed: ${String(err)}` }]);
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    await api.resetChat(sessionId).catch(() => {});
    setSessionId(newSessionId());
    setMessages([]);
  }

  function onDirectResult(tool: string, args: unknown, status: number, result: ToolExecutionResult) {
    const now = new Date().toISOString();
    const events: TraceEvent[] = [
      { seq: 1, timestamp: now, type: "tool_call", iteration: 0, callId: "direct", tool, arguments: args },
      result.ok
        ? {
            seq: 2,
            timestamp: now,
            type: "tool_result",
            iteration: 0,
            callId: "direct",
            tool,
            input: result.input,
            output: result.output,
            resultKind: result.resultKind,
            durationMs: result.durationMs,
          }
        : {
            seq: 2,
            timestamp: now,
            type: "tool_error",
            iteration: 0,
            callId: "direct",
            tool,
            errorType: result.errorType,
            message: result.message,
            issues: result.issues,
            durationMs: result.durationMs,
          },
    ];
    setTurns((t) => [
      { id: crypto.randomUUID(), source: "direct", label: `${tool} → HTTP ${status}`, events, at: new Date() },
      ...t,
    ]);
    if (result.ok) applyToolOutput(tool, result.resultKind, result.output);
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">◆</span> Agent Harness Playground
        </div>
        <div className="topbar-meta">
          <span className="mono muted">session {sessionId}</span>
          <HealthBadge health={health} />
        </div>
      </header>

      <main className="columns">
        <section className="panel">
          <ChatPanel messages={messages} busy={busy} onSend={send} onReset={reset} />
        </section>

        <section className="panel">
          <div className="panel-head tabs">
            <button className={middleTab === "trace" ? "tab active" : "tab"} onClick={() => setMiddleTab("trace")}>
              Execution trace {turns.length > 0 && <span className="count">{turns.length}</span>}
            </button>
            <button className={middleTab === "runner" ? "tab active" : "tab"} onClick={() => setMiddleTab("runner")}>
              Call tool directly
            </button>
            {middleTab === "trace" && turns.length > 0 && (
              <button className="link" onClick={() => setTurns([])}>
                clear
              </button>
            )}
          </div>
          {middleTab === "trace" ? (
            <TracePanel turns={turns} />
          ) : (
            <ToolRunner tools={tools} onResult={onDirectResult} />
          )}
        </section>

        <section className="panel">
          <ResultsPanel
            schedule={schedule}
            tickets={tickets}
            profile={profile}
            flash={flash}
            onRefreshTickets={refreshTickets}
          />
        </section>
      </main>
    </div>
  );
}

function HealthBadge({ health }: { health: Health | null }) {
  if (!health) return <span className="badge bad">API offline</span>;
  return (
    <span className={`badge ${health.llm.ok ? "good" : "bad"}`} title={health.llm.message}>
      {health.llm.name} · {health.llm.ok ? "ready" : health.llm.message}
    </span>
  );
}
