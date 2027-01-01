import { useCallback, useEffect, useRef, useState } from "react";
import { redactApprovalCodes } from "../../server/src/harness/approvalText";
import { redactTrace } from "../../server/src/harness/traceRedaction";
import {
  api,
  PlaygroundAccessError,
  PlaygroundRequestError,
  setPlaygroundAccessToken,
  type Actor,
  type AgentTurnResult,
  type ArtifactRef,
  type ChatRequest,
  type CompanySummary,
  type Health,
  type ImessageOutcome,
  type ScheduleDraft,
  type ScheduleResult,
  type ToolExecutionResult,
  type ToolInfo,
  type TraceEvent,
} from "./api";
import { ChatConnectionError, type ChatProgress } from "./chatStream";
import { MAX_UPLOAD_BYTES } from "./components/BusinessArtifacts";
import { ChatPanel, approvalDecisions, approvalExpired, approvalKey, replyEntry, userEntry, type ChatEntry } from "./components/ChatPanel";
import { ImessageStudio } from "./components/ImessageStudio";
import { SchedulePlanner } from "./components/SchedulePlanner";
import { ScenarioPanel, type ScenarioRun } from "./components/ScenarioPanel";
import { ToolRunner } from "./components/ToolRunner";
import { TracePanel, type TraceTurn } from "./components/TracePanel";
import { WorkRail, WorkView, type WorkTab } from "./components/WorkView";
import { AlongMark, WorkspaceIcon } from "./components/WorkspaceIcon";
import type { Scenario } from "./scenarios";
import { errorMessage, useWorkspaceData } from "./workspaceData";

const newSessionId = () => `web-${crypto.randomUUID().slice(0, 8)}`;
const STORAGE_KEY = "harness.identity";
const scheduleTools = ["generate_schedule", "validate_schedule", "get_schedule", "schedule_from_messages", "schedule_from_staff_texts"];
const taskWrites = ["create_ticket", "update_ticket"];
type View = "chat" | "work" | "schedule" | "imessage" | "testing";
type TestingTab = "trace" | "runner" | "scenarios";
type Scope = Pick<ChatRequest, "userId" | "sessionId">;

function initialScope(): Scope {
  let userId = "cafe-manager";
  try {
    userId = localStorage.getItem(STORAGE_KEY) ?? userId;
  } catch {
    // A blocked storage API only affects the remembered testing identity.
  }
  return { userId, sessionId: newSessionId() };
}

const loadSchedule = async (uid: string) => (await api.schedules(uid))[0]?.result ?? null;
const loadProfile = async (uid: string) => {
  try {
    return await api.profile(uid);
  } catch (error) {
    if (error instanceof PlaygroundRequestError && error.status === 404) return null;
    throw error;
  }
};

export function App() {
  const [scope, setScope] = useState(initialScope);
  const activeScope = useRef(scope);
  const { userId, sessionId } = scope;
  const [companies, setCompanies] = useState<CompanySummary[]>([]);
  const [identities, setIdentities] = useState<Actor[]>([]);
  const [view, setView] = useState<View>("chat");
  const [workTab, setWorkTab] = useState<WorkTab>("tasks");
  const [settings, setSettings] = useState(false);
  const [testingTab, setTestingTab] = useState<TestingTab>("trace");
  const [scenarioRuns, setScenarioRuns] = useState<Record<string, ScenarioRun>>({});
  const [turns, setTurns] = useState<TraceTurn[]>([]);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [draft, setDraft] = useState("");
  const [focusRevision, setFocusRevision] = useState(0);
  const [approvalFocusRevision, setApprovalFocusRevision] = useState(0);
  const [health, setHealth] = useState<Health | null>(null);
  const [accessIssue, setAccessIssue] = useState<PlaygroundAccessError | null>(null);
  const [accessRevision, setAccessRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [connectionError, setConnectionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadNotice, setUploadNotice] = useState("");
  const [uploadError, setUploadError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [progress, setProgress] = useState<ChatProgress | null>(null);
  const [, setApprovalClock] = useState(0);
  const [interrupted, setInterrupted] = useState<{ request: ChatRequest; notice: string } | null>(null);
  const requestActive = useRef<AbortController | null>(null);
  const interruptedRequest = useRef<ChatRequest | null>(null);
  const uploadActive = useRef(false);
  const setupActive = useRef(false);
  const [scenarioBusy, setScenarioBusy] = useState(false);

  const actor = identities.find((entry) => entry.userId === userId) ?? null;
  const company = companies.find((entry) => entry.companyId === actor?.companyId) ?? null;
  const companyName = company?.businessName ?? actor?.companyId ?? null;
  const manager = actor?.role === "manager";
  const protectTrace = health?.businessEnabled === true;
  const ready = !!health && !!actor;
  const fileAccess = ready && protectTrace && manager;
  const operationsBlocked = busy || uploadBusy || scenarioBusy || !!interrupted;
  const userScope = ready ? userId : null;

  const tasks = useWorkspaceData(userScope, api.tickets);
  const files = useWorkspaceData(fileAccess ? userId : null, api.artifacts);
  const profile = useWorkspaceData(userScope, loadProfile, view === "work" && workTab === "profile");
  const schedule = useWorkspaceData(userScope, loadSchedule, view === "schedule" || (view === "work" && workTab === "schedule"));
  const tools = useWorkspaceData<ToolInfo[]>(ready ? "playground" : null, api.tools, view === "testing" && testingTab === "runner");
  const scopedTurns = turns.filter((turn) => turn.userId === userId);
  const now = Date.now();
  const decisions = approvalDecisions(messages, interrupted?.request.messageId ?? (busy ? messages.at(-1)?.id : undefined));
  const nextApprovalExpiry = Math.min(Infinity, ...messages.flatMap((entry) => entry.proposals?.items
    .filter((item) => !approvalExpired(item, now) && !decisions.has(approvalKey(item)))
    .map((item) => Date.parse(item.expiresAt)).filter(Number.isFinite) ?? []));
  const pendingApprovals = new Set(messages.flatMap((entry) => entry.proposals?.items
    .filter((item) => !decisions.has(approvalKey(item)) && !approvalExpired(item, now))
    .map(approvalKey) ?? [])).size;

  useEffect(() => {
    if (!Number.isFinite(nextApprovalExpiry)) return;
    const timer = setTimeout(() => setApprovalClock((revision) => revision + 1), Math.max(0, nextApprovalExpiry - Date.now() + 25));
    return () => clearTimeout(timer);
  }, [nextApprovalExpiry]);

  const changeScope = useCallback((next: Scope) => {
    activeScope.current = next;
    setScope(next);
    setDraft("");
    setFocusRevision(0);
    setApprovalFocusRevision(0);
    setMessages([]);
    setInterrupted(null);
    interruptedRequest.current = null;
    setUploadNotice("");
    setUploadError("");
    setDownloadError("");
    try {
      localStorage.setItem(STORAGE_KEY, next.userId);
    } catch {
      // Browsers with storage disabled can still select an identity per tab.
    }
  }, []);

  const loadDirectory = useCallback(async () => {
    const [availableCompanies, availableIdentities] = await Promise.all([api.companies(), api.identities()]);
    return { availableCompanies, availableIdentities };
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(async () => {
      if (!active) return;
      setLoading(true);
      setConnectionError("");
      try {
        const result = await api.health();
        if (!active) return;
        setHealth(result);
        setAccessIssue(null);
        const { availableCompanies, availableIdentities } = await loadDirectory();
        if (!active) return;
        if (!availableIdentities.some((entry) => entry.userId === activeScope.current.userId) && availableIdentities[0]) {
          changeScope({ userId: availableIdentities[0].userId, sessionId: newSessionId() });
        }
        setCompanies(availableCompanies);
        setIdentities(availableIdentities);
        if (!availableIdentities.length) setConnectionError("This workspace has no testing identities.");
      } catch (error) {
        if (!active) return;
        setHealth(null);
        if (error instanceof PlaygroundAccessError) setAccessIssue(error);
        else setConnectionError("Couldn’t connect to the workspace.");
      } finally {
        if (active) setLoading(false);
      }
    });
    return () => { active = false; };
  }, [accessRevision, changeScope, loadDirectory]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    function resize() {
      // On mobile, the keyboard often resizes only the visual viewport.
      if (!viewport) return;
      if (viewport.scale === 1) {
        document.documentElement.style.setProperty("--workspace-height", `${Math.round(viewport.height)}px`);
      } else {
        document.documentElement.style.removeProperty("--workspace-height");
      }
    }
    resize();
    viewport.addEventListener("resize", resize);
    return () => {
      viewport.removeEventListener("resize", resize);
      document.documentElement.style.removeProperty("--workspace-height");
    };
  }, []);

  function switchIdentity(next: string) {
    if (next !== activeScope.current.userId && !operationsBlocked) {
      changeScope({ userId: next, sessionId: newSessionId() });
      if (workTab === "files") setWorkTab("tasks");
    }
  }

  function switchCompany(companyId: string) {
    const ids = identities.filter((entry) => entry.companyId === companyId);
    const next = ids.find((entry) => entry.role === actor?.role) ?? ids[0];
    if (next) switchIdentity(next.userId);
  }

  function openWork(tab: WorkTab) {
    setWorkTab(tab);
    setView("work");
  }

  function ask(text: string) {
    if (!ready || interruptedRequest.current) return;
    setDraft((previous) => previous && previous !== text ? `${previous.trimEnd()}\n\n${text}` : text);
    setView("chat");
    setFocusRevision((old) => old + 1);
  }

  function applyToolOutputs(outputs: Pick<AgentTurnResult["toolResults"][number], "tool" | "resultKind" | "output" | "ok">[]) {
    if (activeScope.current.userId !== userId) return;
    let updateTasks = false;
    let updateProfile = false;
    let updateFiles = false;
    for (const { tool, resultKind, output, ok } of outputs) {
      if (!ok) continue;
      if (resultKind === "schedule") schedule.setValue(output as ScheduleResult);
      else if (resultKind === "schedule_draft") schedule.setValue((output as ScheduleDraft).result);
      else if (resultKind === "schedule_intake") {
        const draft = (output as { schedule?: ScheduleResult } | null)?.schedule;
        if (draft) schedule.setValue(draft);
      }
      updateTasks ||= resultKind === "ticket" || taskWrites.includes(tool);
      updateProfile ||= resultKind === "company_profile_update";
      updateFiles ||= resultKind === "artifact" || resultKind === "spreadsheet_update";
    }
    if (updateTasks) void tasks.refresh();
    if (updateProfile) void profile.refresh();
    if (updateFiles) void files.refresh();
  }
  const currentToolOutput = useRef(applyToolOutputs);
  currentToolOutput.current = applyToolOutputs;

  function addTrace(result: AgentTurnResult, label: string, source = "Request") {
    const turnUser = result.actor.userId;
    setTurns((previous) => [{
      id: result.turnId,
      source: "chat",
      userId: turnUser,
      label: protectTrace ? `${source} ${result.turnId.slice(0, 8)}` : redactApprovalCodes(label),
      who: protectTrace ? result.actor.role : `${result.actor.displayName} @ ${companies.find((entry) => entry.companyId === result.actor.companyId)?.businessName ?? result.actor.companyId}`,
      events: result.trace ?? [],
      at: new Date(),
      durationMs: result.durationMs,
    }, ...previous.filter((turn) => turn.id !== result.turnId)]);
  }

  async function runRequest(request: ChatRequest, retry = false) {
    if (requestActive.current || uploadActive.current || activeScope.current.userId !== request.userId ||
        activeScope.current.sessionId !== request.sessionId) return null;
    const controller = new AbortController();
    requestActive.current = controller;
    setBusy(true);
    setInterrupted(null);
    setProgress(null);
    if (!retry) setMessages((previous) => [...previous, userEntry(request.messageId, request.message, previous)]);

    try {
      const result = await api.chatStream(request, setProgress, controller.signal);
      if (result.actor.userId !== request.userId || result.sessionId !== request.sessionId) {
        throw new ChatConnectionError();
      }
      interruptedRequest.current = null;
      if (activeScope.current.sessionId !== request.sessionId) return null;
      setMessages((previous) => [...previous.filter((message) => message.id !== result.turnId), replyEntry(result, request.messageId)]);
      addTrace(result, request.message);
      currentToolOutput.current(result.toolResults);
      return result;
    } catch (error) {
      if (activeScope.current.sessionId !== request.sessionId) return null;
      if (error instanceof ChatConnectionError ||
          error instanceof PlaygroundAccessError ||
          (error instanceof PlaygroundRequestError && (error.status === 429 || error.status === 503))) {
        interruptedRequest.current = request;
        const notice = controller.signal.aborted
          ? "You stopped waiting. Along may still be working on this request."
          : error instanceof PlaygroundAccessError ? error.message : errorMessage(error);
        setInterrupted({ request, notice });
        if (error instanceof PlaygroundAccessError) setAccessIssue(error);
      } else {
        interruptedRequest.current = null;
        setMessages((previous) => [...previous, { id: `error-${request.messageId}`, role: "error", content: errorMessage(error) }]);
      }
      return null;
    } finally {
      if (requestActive.current === controller) {
        requestActive.current = null;
        setBusy(false);
        setProgress(null);
      }
    }
  }

  function send(message: string) {
    if (!ready || requestActive.current || uploadActive.current || setupActive.current || interruptedRequest.current) return;
    void runRequest({ ...activeScope.current, message, messageId: crypto.randomUUID() });
    setDraft((previous) => previous.trim() === message ? "" : previous);
  }

  function reset() {
    if (operationsBlocked || requestActive.current || uploadActive.current || setupActive.current) return;
    const current = activeScope.current;
    changeScope({ ...current, sessionId: newSessionId() });
    if (ready && messages.length) void api.resetChat(current.userId, current.sessionId).catch(() => {});
  }

  function leaveRequest() {
    const request = interruptedRequest.current;
    if (!request) return;
    interruptedRequest.current = null;
    setInterrupted(null);
    setMessages((previous) => [...previous, {
      id: `left-${request.messageId}`,
      role: "error",
      content: "You left this request. If it was already running, it may still finish.",
    }]);
  }

  async function upload(file: File) {
    if (!fileAccess || uploadActive.current || requestActive.current || setupActive.current || interruptedRequest.current) return;
    setUploadNotice("");
    setUploadError("");
    if (file.size > MAX_UPLOAD_BYTES) {
      setUploadError("This file is larger than 5 MiB. Choose a smaller file.");
      return;
    }
    const current = activeScope.current;
    uploadActive.current = true;
    setUploadBusy(true);
    try {
      const artifact = await api.uploadArtifact(current.userId, file, current.sessionId);
      if (activeScope.current !== current) return;
      const { name, metadata, suggestion } = artifact;
      const notes = [metadata.indexedChunks ? `${name} is ready for questions.` : `Along could save ${name}, but found no searchable text.`];
      if (metadata.ocrPages?.length) notes.push("Read with OCR. Check important names and numbers against the original.");
      if (metadata.unreadPages?.length) notes.push(`Couldn’t read all text on pages ${metadata.unreadPages.join(", ")}.`);
      if (metadata.truncated) notes.push("Only part of the file was indexed.");
      if (suggestion) notes.push(suggestion);
      const notice = notes.join("\n");
      setUploadNotice(notice);
      setMessages((previous) => [...previous, {
        id: `upload-${artifact.id}`,
        role: "upload",
        content: notice,
        files: [artifact],
      }]);
      if (files.data.value) files.setValue((known) => [artifact, ...(known ?? []).filter((entry) => entry.id !== artifact.id)]);
      else void files.refresh();
    } catch (error) {
      if (activeScope.current === current) setUploadError(`Couldn’t upload the file. ${errorMessage(error)}`);
    } finally {
      uploadActive.current = false;
      setUploadBusy(false);
    }
  }

  async function download(artifact: ArtifactRef) {
    if (!fileAccess) return;
    const current = activeScope.current;
    setDownloadError("");
    try {
      const blob = await api.downloadArtifact(current.userId, artifact.id);
      if (activeScope.current !== current) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = artifact.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (error) {
      if (activeScope.current === current) setDownloadError(errorMessage(error));
    }
  }

  async function runScenario(scenario: Scenario) {
    if (operationsBlocked || requestActive.current || uploadActive.current || setupActive.current) return;
    setupActive.current = true;
    setScenarioBusy(true);
    const next = { userId: scenario.userId, sessionId: newSessionId() };
    changeScope(next);
    try {
      for (const step of scenario.setup ?? []) await api.callTool(step.userId, step.tool, step.args);
      const result = await runRequest({ ...next, message: scenario.prompt, messageId: crypto.randomUUID() });
      if (result) setScenarioRuns((previous) => ({
        ...previous,
        [scenario.id]: {
          reply: result.reply,
          tools: result.toolResults.map((tool) => `${tool.tool}${tool.ok ? "" : ` (${tool.errorType})`}`),
          durationMs: result.durationMs,
          verdict: null,
        },
      }));
    } catch (error) {
      setScenarioRuns((previous) => ({
        ...previous,
        [scenario.id]: { reply: errorMessage(error), tools: [], durationMs: 0, verdict: null },
      }));
    } finally {
      setupActive.current = false;
      setScenarioBusy(false);
    }
  }

  function onImessage(text: string, outcome: ImessageOutcome) {
    const turn = outcome.turn;
    if (turn) {
      addTrace(turn, `iMessage: ${text}`, "iMessage request");
      applyToolOutputs(turn.toolResults);
    } else {
      void tasks.refresh();
    }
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
            seq: (result.httpTrace?.length ?? 0) + 2, timestamp: now, type: "tool_result", iteration: 0, callId: "direct", tool,
            input: result.input, output: result.output, resultKind: result.resultKind, ignoredArguments: result.ignoredArguments,
            durationMs: result.durationMs, status: result.status, verification: result.verification, attempts: result.attempts,
            permission: result.permission,
          }
        : {
            seq: (result.httpTrace?.length ?? 0) + 2, timestamp: now, type: "tool_error", iteration: 0, callId: "direct", tool,
            errorType: result.errorType, message: result.message, input: result.input, issues: result.issues,
            durationMs: result.durationMs, status: result.status, verification: result.verification, attempts: result.attempts,
            permission: result.permission,
          },
    ];
    setTurns((previous) => [
      {
        id: crypto.randomUUID(), source: "direct", userId, label: `${tool} · HTTP ${status}`,
        who: protectTrace ? actor?.role ?? "operator" : `${actor?.displayName ?? userId} @ ${companyName ?? ""}`,
        events: protectTrace ? events.map(redactTrace) : events, at: new Date(), durationMs: result.durationMs,
      },
      ...previous,
    ]);
    if (result.ok) applyToolOutputs([{ tool, resultKind: result.resultKind, output: result.output, ok: true }]);
  }

  if (accessIssue) return <PlaygroundAccess issue={accessIssue} loading={loading} attempted={accessRevision > 0} onAccess={(value) => {
    setPlaygroundAccessToken(value);
    setAccessRevision((attempt) => attempt + 1);
  }} />;

  const workProps = {
    tasks: tasks.data, files: files.data, canUseFiles: fileAccess, uploadBusy,
    actionsBlocked: !ready || operationsBlocked, onAsk: ask, onOpen: openWork, onDownload: download,
    onRefresh: (tab: WorkTab) => ({ tasks, files, schedule, profile })[tab].refresh(),
    pendingApprovals, openApprovals: () => {
      setView("chat");
      setApprovalFocusRevision((old) => old + 1);
    },
  };
  const shortRole = actor?.role === "manager" ? "Manager" : "Staff";
  return (
    <div className="app along-app">
      <header className="along-header">
        <button type="button" className="along-brand" onClick={() => setView("chat")} aria-label="Along home">
          <AlongMark /> <span>Along</span>
        </button>
        <nav className="along-nav" aria-label="Workspace">
          <button type="button" aria-current={view === "chat" ? "page" : undefined} onClick={() => setView("chat")}>
            <WorkspaceIcon name="chat" size={19} /> Chat
          </button>
          <button type="button" aria-current={view === "work" ? "page" : undefined} onClick={() => openWork(workTab)}>
            <WorkspaceIcon name="work" size={19} /> Work
          </button>
        </nav>
        <button type="button" className="workspace-picker" onClick={() => setSettings(true)} aria-haspopup="dialog"
          aria-label={`Workspace settings${companyName ? `, ${companyName}` : ""}`}>
          <span className="workspace-avatar">{monogram(companyName ?? "Workspace")}</span>
          <span className="picker-name">
            <strong>{companyName ?? "Workspace"}</strong>
            {actor && <span>{actor.displayName}
              {!/\((?:[^)]*\/)?(?:manager|staff|employee)\)$/i.test(actor.displayName) && <> <span aria-hidden="true">·</span> {shortRole}</>}
            </span>}
          </span>
          <WorkspaceIcon name="down" size={15} />
        </button>
      </header>
      {connectionError && <div className="connection-banner" role="status">
        <WorkspaceIcon name="info" size={17} /> {connectionError}
        <button type="button" className="fade-button" onClick={() => setAccessRevision((attempt) => attempt + 1)}>Retry connection</button>
      </div>}
      {view === "chat" ? (
        <main className="conversation-layout">
          <section className="conversation" aria-label="Chat with Along">
            <header className="conversation-header">
              <div>
                <span className="conversation-title desktop-conversation-title">Conversation</span>
                <span className="conversation-title mobile-conversation-title">{companyName ?? "Conversation"}</span>
                {!!pendingApprovals && <button type="button" className="mobile-approval-count fade-button"
                  onClick={workProps.openApprovals}>{pendingApprovals} to review</button>}
              </div>
              <button type="button" className="quiet-button new-chat" onClick={reset} disabled={operationsBlocked}>
                <WorkspaceIcon name="plus" size={18} /> New chat
              </button>
            </header>
            <ChatPanel key={sessionId} messages={messages} draft={draft} onDraft={setDraft} busy={busy}
              uploadBusy={uploadBusy} uploadError={uploadError || downloadError} progress={progress}
              retryNotice={interrupted?.notice ?? null} ready={ready && !scenarioBusy} loading={loading}
              manager={manager} companyName={companyName} canUpload={fileAccess}
              focusRevision={focusRevision} approvalFocusRevision={approvalFocusRevision}
              onFocusHandled={() => setFocusRevision(0)} onApprovalFocusHandled={() => setApprovalFocusRevision(0)}
              onSend={send} onStop={() => requestActive.current?.abort()}
              onRetry={() => { if (interrupted) void runRequest(interrupted.request, true); }}
              onLeaveRequest={leaveRequest}
              onAsk={ask} onUpload={upload} onDownload={download} decisionStates={decisions} now={now} />
          </section>
          <WorkRail {...workProps} />
        </main>
      ) : view === "work" ? (
        <WorkView {...workProps} tab={workTab} actor={actor} schedule={schedule.data} profile={profile.data}
          onUpload={upload} uploadNotice={uploadNotice} uploadError={uploadError} downloadError={downloadError}
          companyName={companyName}
          openPlanner={() => setView("schedule")}
          onSaveProfile={async (value) => {
            const saved = await api.saveProfile(userId, value);
            if (activeScope.current.userId !== userId) return;
            profile.setValue(saved);
            setCompanies((previous) => previous.map((entry) => entry.companyId === saved.profile.companyId
              ? { ...entry, businessName: saved.profile.businessName, businessType: saved.profile.businessType }
              : entry));
          }} />
      ) : view === "schedule" ? (
        <SchedulePlanner key={userId} actor={actor} schedule={schedule.data.value}
          turns={scopedTurns.filter((turn) => turn.events.some((event) =>
            event.type === "tool_call" && scheduleTools.includes(event.tool)))}
          onResult={onDirectResult} onSchedule={schedule.setValue} />
      ) : view === "imessage" ? (
        <ImessageStudio key={actor?.companyId} companyId={actor?.companyId} companyName={companyName ?? ""} identities={identities}
          onOutcome={onImessage} openPlanner={() => setView("schedule")} />
      ) : (
        <main className="testing-page">
          <header><h1>Testing tools</h1><p>Inspect requests or run tests using the selected identity.</p></header>
          <nav className="work-tabs" aria-label="Testing tools">
            {([
              ["trace", "Execution inspector"], ["runner", "Call tool directly"], ["scenarios", "Test scenarios"],
            ] as const).map(([tab, label]) => <button key={tab} type="button" aria-current={testingTab === tab ? "page" : undefined}
              onClick={() => setTestingTab(tab)}>{label}</button>)}
          </nav>
          {testingTab === "trace" && <>
            {scopedTurns.length > 0 && <button type="button" className="quiet-button clear-traces"
              onClick={() => setTurns((previous) => previous.filter((turn) => turn.userId !== userId))}>
              Clear traces
            </button>}
            <TracePanel turns={scopedTurns} />
          </>}
          {testingTab === "runner" && <>
            {tools.data.status === "error" && <div className="work-data-error" role="status">Couldn’t load tools.
              <button type="button" className="fade-button" onClick={tools.refresh}>Retry</button></div>}
            {tools.data.status === "loading" && !tools.data.value && <p role="status">Loading tools…</p>}
            {tools.data.value && <ToolRunner key={userId} tools={tools.data.value} actor={actor} onResult={onDirectResult} />}
          </>}
          {testingTab === "scenarios" && <>
            {!!interrupted && <div className="work-data-error">There’s a request waiting in chat.
              <button type="button" className="fade-button" onClick={() => setView("chat")}>Open chat</button></div>}
            <ScenarioPanel busy={operationsBlocked} runs={scenarioRuns} identities={identities} companies={companies}
              onRun={runScenario}
              onVerdict={(id, verdict) => setScenarioRuns((previous) => previous[id]
                ? { ...previous, [id]: { ...previous[id], verdict } }
                : previous)} />
          </>}
        </main>
      )}
      {settings && <WorkspaceSettings close={() => setSettings(false)} actor={actor} companies={companies}
        identities={identities.filter((entry) => entry.companyId === actor?.companyId)}
        health={health} loading={loading} actionsBlocked={operationsBlocked} sessionId={sessionId}
        onCompany={switchCompany} onIdentity={switchIdentity}
        onCreate={async (name, timezone) => {
          const { manager: next } = await api.createCompany(name, timezone);
          const directory = await loadDirectory();
          setCompanies(directory.availableCompanies);
          setIdentities(directory.availableIdentities);
          switchIdentity(next.userId);
        }}
        open={(next) => { setView(next); setSettings(false); }} />}
    </div>
  );
}

function monogram(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((word) => [...word][0]).join("").toUpperCase();
}

function PlaygroundAccess({ issue, loading, attempted, onAccess }: {
  issue: PlaygroundAccessError; loading: boolean; attempted: boolean; onAccess: (token: string) => void;
}) {
  const [token, setToken] = useState("");
  return (
    <main className="access-gate along-access">
      <AlongMark className="welcome-mark" />
      <h1>Open Along</h1>
      {issue.code === "business_api_unconfigured" ? <p>{issue.message}</p> : (
        <>
          <p>{attempted && !loading ? "This token didn’t open the workspace. Check it and try again." :
            "Enter your playground access token to open the workspace."}</p>
          <form onSubmit={(event) => {
            event.preventDefault();
            if (token.trim()) onAccess(token);
            setToken("");
          }}>
            <label className="field">
              <span>Playground access token</span>
              <input type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} required />
            </label>
            <button type="submit" disabled={!token.trim() || loading}>{loading ? "Opening…" : "Open workspace"}</button>
          </form>
        </>
      )}
    </main>
  );
}

function WorkspaceSettings(props: {
  close: () => void;
  actor: Actor | null;
  companies: CompanySummary[];
  identities: Actor[];
  health: Health | null;
  loading: boolean;
  actionsBlocked: boolean;
  sessionId: string;
  onCompany: (companyId: string) => void;
  onIdentity: (userId: string) => void;
  onCreate: (name: string, timezone: string) => Promise<void>;
  open: (view: View) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [create, setCreate] = useState(false);
  const [name, setName] = useState("");
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    element.showModal();
    return () => {
      element.close();
      queueMicrotask(() => { if (document.activeElement === document.body) trigger?.focus(); });
    };
  }, []);

  return (
    <dialog ref={dialog} className="workspace-settings" aria-labelledby="settings-title"
      onCancel={(event) => { event.preventDefault(); props.close(); }}
      onClick={(event) => { if (event.target === event.currentTarget) props.close(); }}>
      <div className="settings-content">
        <header>
          <h2 id="settings-title">Workspace settings</h2>
          <button type="button" className="icon-button" aria-label="Close workspace settings" onClick={props.close}>
            <WorkspaceIcon name="close" size={20} />
          </button>
        </header>
        <div className="settings-fields">
          <label className="field"><span>Company</span>
            <select value={props.actor?.companyId ?? ""} disabled={props.actionsBlocked || saving || !props.actor}
              onChange={(event) => props.onCompany(event.target.value)}>
              {!props.actor && <option value="">No company selected</option>}
              {props.companies.map((company) => <option key={company.companyId} value={company.companyId}>
                {company.businessName}{company.dataClassification === "fictional_demo" ? " (fictional demo)" : ""}
              </option>)}
            </select>
          </label>
          <label className="field"><span>Testing identity</span>
            <select value={props.actor?.userId ?? ""} disabled={props.actionsBlocked || saving || !props.actor}
              onChange={(event) => props.onIdentity(event.target.value)}>
              {!props.actor && <option value="">No identity selected</option>}
              {props.identities.map((identity) => <option key={identity.userId} value={identity.userId}>
                {identity.displayName} ({identity.role === "manager" ? "manager" : "staff"})
              </option>)}
            </select>
          </label>
        </div>
        {props.actionsBlocked && <p className="settings-hint">Finish the current request before switching identities.</p>}
        <div className="settings-links">
          <button type="button" onClick={() => props.open("schedule")}><WorkspaceIcon name="calendar" size={18} /> Schedule Planner <WorkspaceIcon name="right" size={17} /></button>
          <button type="button" onClick={() => props.open("imessage")}><WorkspaceIcon name="chat" size={18} /> iMessage Studio <WorkspaceIcon name="right" size={17} /></button>
          <button type="button" onClick={() => props.open("testing")}><WorkspaceIcon name="settings" size={18} /> Testing tools <WorkspaceIcon name="right" size={17} /></button>
        </div>
        {create ? <form className="onboarding-form" onSubmit={async (event) => {
          event.preventDefault();
          if (saving || props.actionsBlocked) return;
          setSaving(true);
          setError("");
          try {
            await props.onCreate(name.trim(), timezone.trim());
            setCreate(false);
          } catch (failure) {
            setError(errorMessage(failure));
          } finally {
            setSaving(false);
          }
        }}>
          <label className="field"><span>Business name</span><input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label>
          <label className="field"><span>Time zone (IANA)</span><input required value={timezone} onChange={(event) => setTimezone(event.target.value)} /></label>
          {error && <p className="error-box" role="alert">{error}</p>}
          <div className="row">
            <button type="submit" disabled={saving || props.actionsBlocked || !name.trim() || !timezone.trim()}>{saving ? "Creating…" : "Create company"}</button>
            <button type="button" className="quiet-button" disabled={saving} onClick={() => setCreate(false)}>Cancel</button>
          </div>
        </form> : <button type="button" className="fade-button create-company" disabled={!props.health || props.actionsBlocked}
          onClick={() => setCreate(true)}>
          <WorkspaceIcon name="plus" size={17} /> Create onboarding company
        </button>}
        <footer className="settings-status">
          <span className={`connection-dot ${props.health?.llm.ok ? "online" : ""}`} />
          <span>{props.loading ? "Connecting…" : props.health?.llm.ok ? "Connected" : props.health ? "Model unavailable" : "Offline"}</span>
          <code title="Conversation session">{props.sessionId}</code>
        </footer>
      </div>
    </dialog>
  );
}
