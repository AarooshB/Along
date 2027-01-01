import type { Actor, ArtifactRef, CompanyProfile, ProfileResponse, ScheduleResult, Ticket } from "../api";
import type { WorkspaceData } from "../workspaceData";
import { ArtifactList, BusinessUpload } from "./BusinessArtifacts";
import { ProfileView, ScheduleView } from "./ResultsPanel";
import { WorkspaceIcon } from "./WorkspaceIcon";

export type WorkTab = "tasks" | "files" | "schedule" | "profile";

type WorkProps = {
  tasks: WorkspaceData<Ticket[]>;
  files: WorkspaceData<ArtifactRef[]>;
  canUseFiles: boolean;
  uploadBusy: boolean;
  actionsBlocked: boolean;
  onAsk: (question: string) => void;
  onOpen: (tab: WorkTab) => void;
  onRefresh: (tab: WorkTab) => void;
  onDownload: (artifact: ArtifactRef) => void;
  pendingApprovals: number;
  openApprovals: () => void;
};

const tabNames: Record<WorkTab, string> = { tasks: "Tasks", files: "Files", schedule: "Schedule", profile: "Profile" };
const tabIcons = { tasks: "task", files: "file", schedule: "calendar", profile: "book" } as const;
const statusLabel = { open: "Open", in_progress: "In progress", done: "Done" } as const;

function dueLabel(ticket: Ticket) {
  if (!ticket.dueDate) return "";
  const date = new Date(ticket.dueDate + "T00:00:00Z");
  const text = Number.isFinite(date.getTime()) ? date.toLocaleDateString(undefined, {
    month: "short", day: "numeric", timeZone: "UTC",
    ...(date.getUTCFullYear() !== new Date().getUTCFullYear() ? { year: "numeric" } : {}),
  }) : ticket.dueDate;
  const time = ticket.dueTime ? new Date(`1970-01-01T${ticket.dueTime}:00Z`) : null;
  const timeText = time && Number.isFinite(time.getTime()) ? time.toLocaleTimeString(undefined, {
    hour: "numeric", minute: "2-digit", timeZone: "UTC",
  }) : ticket.dueTime;
  return `Due ${text}${timeText ? ` at ${timeText}` : ""}`;
}

export function openTasks(tickets: Ticket[]) {
  return tickets.filter((ticket) => ticket.status !== "done").sort((left, right) => {
    // Date-only tasks share the day with timed tasks and come after them.
    const leftDue = (left.dueDate ?? "9999-99-99") + (left.dueTime ?? "24:00");
    const rightDue = (right.dueDate ?? "9999-99-99") + (right.dueTime ?? "24:00");
    return leftDue.localeCompare(rightDue) || right.id - left.id;
  });
}

function TaskList({ tickets, onAsk, preview = false, disabled }: {
  tickets: Ticket[]; onAsk: WorkProps["onAsk"]; preview?: boolean; disabled: boolean;
}) {
  return (
    <ul className="work-list task-list">
      {tickets.map((ticket) => (
        <li key={ticket.id} className={`task-${ticket.status}`}>
          <button type="button" className="work-item" onClick={() => onAsk(`What’s the status of task #${ticket.id}?`)}
            title={`Ask Along about task #${ticket.id}`} disabled={disabled}>
            <span className="task-indicator" aria-hidden="true">{ticket.status === "done" ? <WorkspaceIcon name="check" size={13} /> : null}</span>
            <span className="work-item-main">
              <strong>{ticket.title}</strong>
              <span className="work-item-meta">
                {!preview && <>#{ticket.id} <span aria-hidden="true">·</span> </>}
                {ticket.assignee}
                {ticket.dueDate && <> <span aria-hidden="true">·</span> {dueLabel(ticket)}</>}
              </span>
              {!preview && ticket.description && ticket.description !== ticket.title &&
                <span className="work-item-description">{ticket.description}</span>}
            </span>
            {!preview && <span className={`status ${ticket.status}`}>{statusLabel[ticket.status]}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

function DataState<T>({ data, label, retry }: { data: WorkspaceData<T>; label: string; retry: () => void }) {
  if (data.status === "error") return (
    <div className="work-data-error" role="status">
      <p>Couldn’t load {label}. {data.value !== null ? "Showing the last loaded data." : ""}</p>
      <button type="button" className="fade-button" onClick={retry}>Retry</button>
    </div>
  );
  if (data.value === null && data.status === "loading") return <p className="work-empty" role="status">Loading {label}…</p>;
  return null;
}

function RailSection({ tab, title, count, children, onOpen }: {
  tab: WorkTab; title: string; count?: number; children: React.ReactNode; onOpen: WorkProps["onOpen"];
}) {
  return (
    <section className="work-rail-section" aria-labelledby={`rail-${tab}`}>
      <div className="work-rail-label">
        <h3 id={`rail-${tab}`}><WorkspaceIcon name={tabIcons[tab]} size={18} /> {title}</h3>
        {count !== undefined && <span className="rail-count">{count}</span>}
      </div>
      {children}
      <button type="button" className="rail-link" onClick={() => onOpen(tab)}>
        {tab === "files" ? "Open files" : "View tasks"} <WorkspaceIcon name="arrow" size={15} />
      </button>
    </section>
  );
}

export function WorkRail(props: WorkProps) {
  const tasks = openTasks(props.tasks.value ?? []);
  const files = props.files.value ?? [];
  return (
    <aside className="work-rail" aria-label="Current work">
      <div className="work-rail-inner">
        <header className="work-rail-header"><h2>Current work</h2></header>
        {props.pendingApprovals > 0 && <button type="button" className="approval-notice" onClick={props.openApprovals}>
          <WorkspaceIcon name="inbox" size={19} />
          <span>{props.pendingApprovals === 1 ? "1 action to review" : `${props.pendingApprovals} actions to review`}</span>
          <WorkspaceIcon name="right" size={16} />
        </button>}
        <RailSection tab="tasks" title="Open tasks" count={props.tasks.status === "ready" ? tasks.length : undefined} onOpen={props.onOpen}>
          <DataState data={props.tasks} label="tasks" retry={() => props.onRefresh("tasks")} />
          {tasks.length ? <TaskList tickets={tasks.slice(0, 3)} onAsk={props.onAsk} preview disabled={props.actionsBlocked} />
            : props.tasks.status === "ready" && <p className="work-empty">Nothing on the open list.</p>}
        </RailSection>
        {props.canUseFiles && <RailSection tab="files" title="Recent files" onOpen={props.onOpen}>
          <DataState data={props.files} label="files" retry={() => props.onRefresh("files")} />
          {files.length ? <ArtifactList files={files.slice(0, 3)} onAsk={props.onAsk} onDownload={props.onDownload} preview disabled={props.actionsBlocked} />
            : props.files.status === "ready" && <p className="work-empty">Upload a file to ask Along about it.</p>}
        </RailSection>}
        <button type="button" className="rail-schedule" onClick={() => props.onOpen("schedule")}>
          <WorkspaceIcon name="calendar" size={18} /> Schedule <WorkspaceIcon name="right" size={16} />
        </button>
        {props.canUseFiles && props.pendingApprovals === 0 && (
          <button type="button" className="rail-schedule" onClick={() => props.onAsk("Show my pending approvals")}
            disabled={props.actionsBlocked}>
            <WorkspaceIcon name="inbox" size={18} /> Approvals <WorkspaceIcon name="right" size={16} />
          </button>
        )}
      </div>
    </aside>
  );
}

export function WorkView(props: WorkProps & {
  tab: WorkTab;
  actor: Actor | null;
  schedule: WorkspaceData<ScheduleResult | null>;
  profile: WorkspaceData<ProfileResponse | null>;
  onUpload: (file: File) => void;
  uploadError: string;
  downloadError: string;
  uploadNotice: string;
  openPlanner: () => void;
  onSaveProfile: (profile: CompanyProfile) => Promise<void>;
  companyName: string | null;
}) {
  const tabs = (Object.keys(tabNames) as WorkTab[]).filter((tab) => props.canUseFiles || tab !== "files");
  const tabsVisible = props.tab !== "files" || props.canUseFiles;
  const tab = tabsVisible ? props.tab : "tasks";
  const all = props.tasks.value ?? [];
  const open = openTasks(all);
  const done = all.filter((ticket) => ticket.status === "done");
  const files = props.files.value ?? [];
  const retry = () => props.onRefresh(tab);
  return (
    <main className="work-page">
      <div className="work-page-inner">
        <header className="work-page-header">
          <h1>Work</h1>
          {props.companyName && <p>{props.companyName}</p>}
        </header>
        <nav className="work-tabs" aria-label="Work sections">
          {tabs.map((key) => <button type="button" key={key} aria-current={tab === key ? "page" : undefined}
            onClick={() => props.onOpen(key)}>
            <WorkspaceIcon name={tabIcons[key]} size={17} /> {tabNames[key]}
          </button>)}
        </nav>
        <section className="work-page-section" aria-labelledby="work-title">
          <div className="work-section-title">
            <h2 id="work-title">{tab === "tasks" ? "Open tasks" : tab === "profile" ? "Company profile" : tab === "schedule" ? "Latest schedule" : "Business files"}</h2>
            <button type="button" className="quiet-button" onClick={retry} disabled={!props.actor} aria-label={`Refresh ${tabNames[tab].toLowerCase()}`}>
              <WorkspaceIcon name="refresh" size={17} /> Refresh
            </button>
          </div>
          {tab === "tasks" && <>
            {props.canUseFiles && <button type="button" className="quiet-button work-approvals"
              disabled={props.actionsBlocked} onClick={() => props.onAsk("Show my pending approvals")}>
              <WorkspaceIcon name="inbox" size={17} /> Review approvals
            </button>}
            <DataState data={props.tasks} label="tasks" retry={retry} />
            {open.length ? <TaskList tickets={open} onAsk={props.onAsk} disabled={props.actionsBlocked} /> : props.tasks.status === "ready" && (
              <EmptyWork icon="task" heading="There are no open tasks">
                <button type="button" className="quiet-button" disabled={props.actionsBlocked} onClick={() => props.onAsk("Create a task to ")}>
                  Start a task in chat <WorkspaceIcon name="arrow" size={17} />
                </button>
              </EmptyWork>
            )}
            {done.length > 0 && <details className="completed-tasks">
              <summary>Completed tasks ({done.length})</summary>
              <TaskList tickets={done} onAsk={props.onAsk} disabled={props.actionsBlocked} />
            </details>}
          </>}
          {tab === "files" && <>
            <BusinessUpload disabled={props.actionsBlocked} busy={props.uploadBusy} onUpload={props.onUpload} />
            {props.uploadNotice && <p className="work-notice" role="status">{props.uploadNotice}</p>}
            {(props.uploadError || props.downloadError) && <div className="error-box" role="alert">{props.uploadError || props.downloadError}</div>}
            <DataState data={props.files} label="files" retry={retry} />
            {files.length ? <ArtifactList files={files} onAsk={props.onAsk} onDownload={props.onDownload} disabled={props.actionsBlocked} /> :
              props.files.status === "ready" && <EmptyWork icon="file" heading="There are no saved files">
                <p>Upload a file to ask about it in chat.</p>
              </EmptyWork>}
          </>}
          {tab === "profile" && <>
            <DataState data={props.profile} label="the company profile" retry={retry} />
            {props.profile.value ? <ProfileView key={props.actor?.userId} r={props.profile.value} canEdit={props.actor?.role === "manager"} onSave={props.onSaveProfile} /> :
              props.profile.status === "ready" && <EmptyWork icon="book" heading="There is no saved company profile" />}
          </>}
          {tab === "schedule" && <>
            <button type="button" className="primary-button open-planner" onClick={props.openPlanner} disabled={!props.actor}>
              <WorkspaceIcon name="calendar" size={18} /> Open Schedule Planner
            </button>
            <DataState data={props.schedule} label="schedule drafts" retry={retry} />
            {props.schedule.value ? <ScheduleView s={props.schedule.value} /> :
              props.schedule.status === "ready" && <EmptyWork icon="calendar" heading="There are no schedule drafts">
                <p>Start in the planner or ask Along to draft a schedule.</p>
              </EmptyWork>}
          </>}
        </section>
      </div>
    </main>
  );
}

function EmptyWork({ icon, heading, children }: {
  icon: "file" | "task" | "book" | "calendar"; heading: string; children?: React.ReactNode;
}) {
  return (
    <div className="empty-work">
      <span className="empty-work-icon"><WorkspaceIcon name={icon} size={24} /></span>
      <h3>{heading}</h3>
      {children}
    </div>
  );
}
