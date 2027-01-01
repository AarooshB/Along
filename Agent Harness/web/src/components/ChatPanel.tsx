import { useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import { redactApprovalCodes } from "../../../server/src/harness/approvalText";
import { sourcesFromOutput, type CitedSource } from "../../../server/src/harness/citationGuard";
import type { AgentTurnResult, ApprovalRequest, ArtifactRef } from "../api";
import type { ChatProgress } from "../chatStream";
import { AlongMark, WorkspaceIcon } from "./WorkspaceIcon";
import { FILE_TYPES, fileQuestion } from "./BusinessArtifacts";
import { SheetApprovalPreview } from "./SheetApprovalPreview";

export type Proposal = NonNullable<NonNullable<AgentTurnResult["fileReview"]>["proposals"]>;

export interface ChatEntry {
  id: string;
  role: "user" | "assistant" | "error" | "upload";
  content: string;
  proposals?: Proposal;
  fileSource?: string;
  sources?: CitedSource[];
  files?: ArtifactRef[];
  approvalDecision?: AgentTurnResult["approvalDecision"];
  submittedApprovalId?: string;
  replyTo?: string;
}

const decisionCommand = /^(?:please[ ,]+)?(approve|cancel|deny|reject)\s+([a-f0-9]{32})[.!]*(?:,? please)?[.!]*$/i;
type DecisionState = NonNullable<ChatEntry["approvalDecision"]>["state"] | "sent" | "waiting";

const legacyApprovalIds = new WeakMap<ApprovalRequest, string>();

export function approvalKey(item: ApprovalRequest) {
  if (item.proposalId) return item.proposalId;
  const known = legacyApprovalIds.get(item);
  if (known) return known;
  const id = crypto.randomUUID();
  legacyApprovalIds.set(item, id);
  return id;
}

export function userEntry(id: string, text: string, messages: ChatEntry[]): ChatEntry {
  const command = decisionCommand.exec(text.trim());
  const code = command?.[2].toUpperCase();
  const proposal = code ? messages.flatMap((entry) => entry.proposals?.items ?? [])
    .find((item) => item.token.toUpperCase() === code) : undefined;
  return {
    id,
    role: "user",
    content: command ? command[1].charAt(0).toUpperCase() + command[1].slice(1).toLowerCase() : redactApprovalCodes(text),
    submittedApprovalId: proposal ? approvalKey(proposal) : undefined,
  };
}

export function replyEntry(result: AgentTurnResult, replyTo?: string): ChatEntry {
  const toolApprovals = result.toolResults.flatMap(({ approval }) => approval ? [approval] : []);
  const proposals = result.fileReview?.proposals ?? (toolApprovals.length ? {
    heading: "Waiting for your approval",
    items: [...new Map(toolApprovals.map((item) => [item.token, item])).values()],
    note: "Review each action before you approve it.",
  } : undefined);
  let content = result.reply;
  if (result.fileReview?.proposals) content = "";
  else if (proposals) {
    content = content.split("\n").filter((line) =>
      !/Waiting for your approval\. Reply APPROVE [a-f0-9]{32}/i.test(line) &&
      !proposals.items.some((item) => item.summary === line.trim()),
    ).join("\n").replace(/\b(?:APPROVE|CANCEL)\s+[a-f0-9]{32}\b/gi, "the approval button").trim();
  }
  const fileSource = result.fileReview && /^Source: (.+)$/m.exec(content)?.[1];
  if (fileSource) content = content.replace(/^Source: .+\n?/m, "").trim();
  const sources = new Map<string, CitedSource>();
  const files = new Map<string, ArtifactRef>();
  for (const tool of result.toolResults) {
    if (!tool.ok) continue;
    if (tool.resultKind === "web") {
      for (const source of sourcesFromOutput(tool.output)) {
        if (/^https?:\/\//i.test(source.url)) sources.set(source.url, source);
      }
    } else if (tool.resultKind === "artifact" || tool.resultKind === "spreadsheet_update") {
      const file = tool.resultKind === "artifact"
        ? tool.output as ArtifactRef | undefined
        : (tool.output as { workbook?: ArtifactRef } | undefined)?.workbook;
      if (file?.id && file.name) files.set(file.id, file);
    }
  }
  return {
    id: result.turnId,
    role: result.failed ? "error" : "assistant",
    content: redactApprovalCodes(content),
    proposals,
    fileSource: fileSource || undefined,
    sources: [...sources.values()].slice(0, 6),
    files: [...files.values()],
    approvalDecision: result.approvalDecision,
    replyTo,
  };
}

export function approvalDecisions(messages: ChatEntry[], waitingMessageId?: string) {
  const states = new Map<string, DecisionState>();
  const submitted = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "user" && message.submittedApprovalId) {
      submitted.set(message.id, message.submittedApprovalId);
    }
    const decision = message.approvalDecision;
    if (decision?.proposalIds) {
      for (const id of decision.proposalIds) states.set(id, decision.state);
    } else if (message.role === "assistant" && message.replyTo) {
      // An older server can acknowledge a click on an exact code without a structured receipt.
      const target = submitted.get(message.replyTo);
      if (target && !states.has(target)) states.set(target, decision?.state ?? "sent");
    }
  }
  const waiting = waitingMessageId ? submitted.get(waitingMessageId) : undefined;
  if (waiting && !states.has(waiting)) states.set(waiting, "waiting");
  return states;
}

export function approvalExpired(item: ApprovalRequest, now: number) {
  return Date.parse(item.expiresAt) <= now;
}

type Props = {
  messages: ChatEntry[];
  draft: string;
  onDraft: (draft: string) => void;
  busy: boolean;
  uploadBusy: boolean;
  progress: ChatProgress | null;
  uploadError: string;
  retryNotice: string | null;
  ready: boolean;
  loading: boolean;
  manager: boolean;
  companyName: string | null;
  canUpload: boolean;
  focusRevision: number;
  approvalFocusRevision: number;
  onFocusHandled: () => void;
  onApprovalFocusHandled: () => void;
  onSend: (text: string) => void;
  onStop: () => void;
  onRetry: () => void;
  onLeaveRequest: () => void;
  onAsk: (text: string) => void;
  onUpload: (file: File) => void;
  onDownload: (artifact: ArtifactRef) => void;
  decisionStates: Map<string, DecisionState>;
  now: number;
};

type Prompt = { icon: "task" | "book" | "calendar" | "file"; label: string; text: string };

function starterPrompts(manager: boolean, canUpload: boolean): Prompt[] {
  return [
    { icon: "task", label: "Check open tasks", text: manager ? "Show me all open tasks." : "Show me my open tasks." },
    { icon: "book", label: "Ask about a policy", text: "What’s our refund policy?" },
    { icon: "calendar", label: "Look up shifts", text: manager ? "Who’s working this week?" : "When is my next shift?" },
    canUpload
      ? { icon: "file", label: "Review notes for tasks", text: "Propose tasks from this message:\n" }
      : { icon: "book", label: "Check business hours", text: "What are our business hours tomorrow?" },
  ];
}

function sizeComposer(input: HTMLTextAreaElement) {
  input.style.height = "0px";
  input.style.height = `${input.scrollHeight}px`;
}

export function ChatPanel(props: Props) {
  const form = useRef<HTMLFormElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const keepLatest = useRef(true);
  const [hasNewContent, setHasNewContent] = useState(false);
  const blocked = !props.ready || props.busy || props.uploadBusy || props.retryNotice !== null;

  function scrollToLatest() {
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    keepLatest.current = true;
    setHasNewContent(false);
  }

  useLayoutEffect(() => {
    if (keepLatest.current || props.messages.at(-1)?.role === "user") scrollToLatest();
    else setHasNewContent(true);
  }, [props.messages, props.progress, props.busy, props.retryNotice]);

  useLayoutEffect(() => {
    if (!props.focusRevision || !composer.current) return;
    const input = composer.current;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
    props.onFocusHandled();
  }, [props.focusRevision, props.onFocusHandled]);

  useLayoutEffect(() => {
    if (!props.approvalFocusRevision) return;
    const pending = scroll.current?.querySelectorAll<HTMLElement>('[data-open-approval="true"]');
    const latest = pending?.[pending.length - 1];
    if (latest) {
      latest.scrollIntoView({ block: "center" });
      latest.focus({ preventScroll: true });
    }
    props.onApprovalFocusHandled();
  }, [props.approvalFocusRevision, props.onApprovalFocusHandled]);

  useLayoutEffect(() => {
    if (composer.current) sizeComposer(composer.current);
  }, [props.draft, props.loading]);

  useLayoutEffect(() => {
    const input = composer.current;
    const container = form.current;
    const conversation = scroll.current;
    if (!input || !container || !conversation) return;
    let width = container.clientWidth;
    const observer = new ResizeObserver((entries) => {
      for (const { target } of entries) {
        if (target === container && width !== container.clientWidth) {
          width = container.clientWidth;
          sizeComposer(input);
        }
        if (target === conversation && keepLatest.current) {
          conversation.scrollTop = conversation.scrollHeight;
        }
      }
    });
    observer.observe(container);
    observer.observe(conversation);
    return () => observer.disconnect();
  }, []);

  function submit() {
    if (blocked || !props.draft.trim()) return;
    keepLatest.current = true;
    props.onSend(props.draft.trim());
  }

  function fileChosen(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) props.onUpload(file);
  }

  const canUsePrompts = props.ready && !props.retryNotice;
  return (
    <>
      <div className="conversation-scroller" ref={scroll} onScroll={(event) => {
        const el = event.currentTarget;
        keepLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
        if (keepLatest.current) setHasNewContent(false);
      }}>
        {!props.messages.length ? (
          <div className="conversation-welcome">
            <AlongMark className="welcome-mark" />
            <h1>What needs doing?</h1>
            <p>{props.companyName
              ? (props.manager
                ? `Ask about ${props.companyName}, check what’s open, or plan the week.`
                : `Ask about ${props.companyName}, check your tasks, or look up your next shift.`)
              : "Ask about your business, find a task, or plan the week."}
            </p>
            <ul className="starter-prompts" aria-label="Start a conversation">
              {starterPrompts(props.manager, props.canUpload).map((prompt) => (
                <li key={prompt.label}>
                  <button type="button" disabled={!canUsePrompts} onClick={() => props.onAsk(prompt.text)}>
                    <span className="prompt-icon"><WorkspaceIcon name={prompt.icon} size={18} /></span>
                    <span>{prompt.label}</span>
                    <WorkspaceIcon name="corner" size={14} />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="conversation-log" aria-label="Conversation messages" role="log" aria-live="polite" aria-relevant="additions">
            {props.messages.map((entry) => (
              <Message key={entry.id} entry={entry} decisions={props.decisionStates} now={props.now} blocked={blocked}
                onSend={props.onSend} onAsk={props.onAsk} onDownload={props.onDownload} />
            ))}
          </div>
        )}
        {(props.busy || props.uploadBusy || props.retryNotice) && (
          <div className="conversation-progress">
            {props.retryNotice ? (
              <div className="interrupted">
                <div role="alert">{props.retryNotice}</div>
                <div className="interrupted-actions">
                  <button type="button" className="quiet-button" onClick={props.onRetry} disabled={!props.ready}>
                    <WorkspaceIcon name="refresh" size={16} /> Reconnect to request
                  </button>
                  <button type="button" className="fade-button" onClick={props.onLeaveRequest}>Leave request</button>
                </div>
              </div>
            ) : (
              <div className="progress-row">
                <span className="progress-indicator" aria-hidden="true" />
                <span role="status">
                  {props.uploadBusy ? "Uploading file…" : props.progress?.label ?? "Sending…"}
                </span>
                {props.busy && <button type="button" className="fade-button" onClick={props.onStop}>Stop waiting</button>}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="composer-dock">
        {hasNewContent && <button type="button" className="quiet-button jump-latest" onClick={scrollToLatest}>
          Latest reply <WorkspaceIcon name="down" size={16} />
        </button>}
        {props.uploadError && <div className="composer-error error-box" role="alert">{props.uploadError}</div>}
        <form ref={form} className="workspace-composer" onSubmit={(event) => { event.preventDefault(); submit(); }}>
          {props.canUpload && <>
            <input ref={chooser} type="file" hidden accept={FILE_TYPES} aria-label="Choose a business file" onChange={fileChosen} />
            <button type="button" className="icon-button attach-button" title="Upload a file" aria-label="Upload a file"
              onClick={() => chooser.current?.click()} disabled={blocked}>
              <WorkspaceIcon name="paperclip" size={21} />
            </button>
          </>}
          <textarea ref={composer} aria-label="Message Along" rows={1} value={props.draft}
            placeholder={props.loading ? "Connecting to your workspace…" : "Message Along"}
            onChange={(event) => props.onDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing ||
                  window.matchMedia("(pointer: coarse)").matches) return;
              event.preventDefault();
              submit();
            }} />
          <button type="submit" title="Send message" aria-label="Send message"
            className="send-button icon-button" disabled={blocked || !props.draft.trim()}>
            <WorkspaceIcon name="send" size={21} />
          </button>
        </form>
        <p className="composer-help">Enter to send <span aria-hidden="true">·</span> Shift + Enter for a new line</p>
      </div>
    </>
  );
}

function Message({ entry, decisions, now, blocked, onSend, onAsk, onDownload }: {
  entry: ChatEntry;
  decisions: Map<string, DecisionState>;
  now: number;
  blocked: boolean;
  onSend: (text: string) => void;
  onAsk: (text: string) => void;
  onDownload: (artifact: ArtifactRef) => void;
}) {
  const isUser = entry.role === "user";
  const isUpload = entry.role === "upload";
  const openApproval = entry.proposals?.items.some((item) => !approvalExpired(item, now) && !decisions.has(approvalKey(item)));
  return (
    <article className={`conversation-message conversation-${entry.role}`}
      data-open-approval={openApproval || undefined} tabIndex={openApproval ? -1 : undefined}>
      {!isUser && <div className="speaker">
        {isUpload ? <span className="speaker-file"><WorkspaceIcon name="file" size={17} /></span> : <AlongMark />}
        <span>{isUpload ? "File uploaded" : "Along"}</span>
      </div>}
      {entry.content && <div className="reply-text">{isUser && <span className="visually-hidden">You: </span>}{entry.content}</div>}
      {entry.proposals && <section className="approval-group" aria-label="Actions for your approval">
        <h2>{entry.proposals.heading}</h2>
        <ul>{entry.proposals.items.map((item) => (
          <ApprovalRow key={approvalKey(item)} item={item} state={decisions.get(approvalKey(item))}
            expired={approvalExpired(item, now)} disabled={blocked} onSend={onSend} />
        ))}</ul>
        {entry.proposals.note && <p>{entry.proposals.note}</p>}
      </section>}
      {entry.fileSource && <div className="message-source">
        <WorkspaceIcon name="file" size={16} />
        <div><strong>Source</strong><span>{entry.fileSource}</span></div>
      </div>}
      {!!entry.sources?.length && <details className="message-sources">
        <summary>Sources ({entry.sources.length})</summary>
        <ul>{entry.sources.map((source) => <li key={source.url}>
          <a href={source.url} target="_blank" rel="noreferrer">{source.title} <WorkspaceIcon name="corner" size={13} /></a>
        </li>)}</ul>
      </details>}
      {!!entry.files?.length && <ul className="reply-files">
        {entry.files.map((file) => <li key={file.id}>
          <button type="button" className="quiet-button" onClick={() => onDownload(file)}>
            <WorkspaceIcon name="download" size={16} /> {file.name}
          </button>
          {isUpload && <button type="button" className="quiet-button" disabled={blocked} onClick={() => onAsk(fileQuestion(file))}>
            Ask about this file
          </button>}
        </li>)}
      </ul>}
    </article>
  );
}

function ApprovalRow({ item, state, expired, disabled, onSend }: {
  item: Proposal["items"][number]; state?: DecisionState; expired: boolean; disabled: boolean; onSend: (command: string) => void;
}) {
  const label = state ? {
    completed: "Approved and completed",
    failed: "Check action outcome",
    cancelled: "Canceled",
    missing: "No longer pending",
    sent: "Decision sent",
    waiting: "Waiting for receipt",
  }[state] : expired ? "Approval expired" : "";
  return (
    <li className={`approval-row${item.sheetPreview || item.summary.includes("\n") ? " multiline" : ""}`}>
      {item.sheetPreview ? <SheetApprovalPreview preview={item.sheetPreview} exactText={item.summary} /> :
        <span className="approval-summary">{item.summary}</span>}
      {label ? <span className={`approval-status ${state ?? "expired"}`}>
        {state === "completed" && <WorkspaceIcon name="check" size={15} />} {label}
      </span> : (
        <div className="approval-actions" role="group" aria-label={item.sheetPreview
          ? `Spreadsheet append to ${item.sheetPreview.destination.name}` : item.summary}>
          <button type="button" onClick={() => onSend(`APPROVE ${item.token}`)} disabled={disabled}>Approve</button>
          <button type="button" className="quiet-button" onClick={() => onSend(`CANCEL ${item.token}`)} disabled={disabled}>Cancel</button>
        </div>
      )}
    </li>
  );
}
