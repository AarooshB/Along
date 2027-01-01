import { useEffect, useRef, useState } from "react";
import type { Actor, AgentTurnResult } from "../api";

export interface ChatEntry {
  role: "user" | "assistant" | "error";
  content: string;
  proposals?: NonNullable<AgentTurnResult["fileReview"]>["proposals"];
  durationMs?: number;
  tools?: { name: string; ok: boolean; errorType?: string }[];
}

const EXAMPLES: Record<string, string[]> = {
  manager: [
    "Generate next week's schedule.",
    "What's our refund policy?",
    "What time do we open tomorrow?",
    "Show me all open tasks.",
    "Create a task.",
  ],
  employee: ["What's our refund policy?", "Show me my open tasks.", "Mark ticket 1 as done.", "Generate next week's schedule."],
};

export function ChatPanel(props: {
  messages: ChatEntry[];
  busy: boolean;
  onSend: (text: string) => void;
  onReset: () => void;
  actor: Actor | null;
  companyName: string | null;
}) {
  const [draft, setDraft] = useState("");
  const decisions = new Map<string, string>();
  props.messages.forEach((message, index) => {
    if (message.role !== "user" || props.messages[index + 1]?.role !== "assistant") return;
    const decision = /^(approve|cancel)\s+([a-f0-9]{32})$/i.exec(message.content);
    if (decision) decisions.set(decision[2].toUpperCase(), decision[1].toLowerCase());
  });
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [props.messages, props.busy]);

  const submit = (text: string) => {
    const t = text.trim();
    if (!t || props.busy) return;
    props.onSend(t);
    setDraft("");
  };

  return (
    <>
      <div className="panel-head">
        <h2>Chat</h2>
        <button className="link" onClick={props.onReset} disabled={props.busy}>
          new conversation
        </button>
      </div>
      {props.actor && (
        <div className="context-strip small">
          Chatting as <b>{props.actor.displayName}</b> <span className={`badge role ${props.actor.role}`}>{props.actor.role}</span>{" "}
          at <b>{props.companyName ?? props.actor.companyId}</b>
          <span className="muted"> · testing identity</span>
        </div>
      )}

      <div className="scroll chat-log">
        {props.messages.length === 0 && (
          <div className="empty">
            <p>Talk to the agent. Try one of these:</p>
            <div className="chips">
              {(EXAMPLES[props.actor?.role ?? "manager"] ?? []).map((e) => (
                <button key={e} className="chip" onClick={() => submit(e)} disabled={props.busy}>
                  {e}
                </button>
              ))}
            </div>
          </div>
        )}
        {props.messages.map((m, i) => (
          <div key={i} className={`msg ${m.role}`}>
            <div className="msg-role">
              {m.role === "user" ? "You" : m.role === "error" ? "Error" : "Agent"}
              {m.durationMs !== undefined && <span className="muted"> · {(m.durationMs / 1000).toFixed(1)}s</span>}
            </div>
            {m.proposals ? (
              <>
                <div className="msg-body">{m.proposals.heading}</div>
                {m.proposals.items.map(({ token, summary }) => (
                  <div key={token} className="task-proposal">
                    <div>{summary}</div>
                    {decisions.has(token) ? (
                      <span className="small muted">Decision submitted</span>
                    ) : (
                      <div className="chips">
                        <button disabled={props.busy} onClick={() => props.onSend("APPROVE " + token)}>Approve</button>
                        <button disabled={props.busy} className="chip" onClick={() => props.onSend("CANCEL " + token)}>Cancel</button>
                      </div>
                    )}
                  </div>
                ))}
                <div className="small muted">{m.proposals.note}</div>
              </>
            ) : (
              <div className="msg-body">{m.role === "user" ? m.content.replace(/^(approve|cancel)\s+[a-f0-9]{32}$/i, "$1") : m.content}</div>
            )}
            {m.tools && m.tools.length > 0 && (
              <div className="msg-tools">
                {m.tools.map((t, j) => (
                  <span
                    key={j}
                    className={`tool-pill ${t.ok ? "" : t.errorType === "permission_denied" ? "denied" : "failed"}`}
                    title={t.errorType}
                  >
                    {t.ok ? "✓" : t.errorType === "permission_denied" ? "⛔" : "✕"} {t.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
        {props.busy && (
          <div className="msg assistant pending">
            <div className="msg-role">Agent</div>
            <div className="msg-body">
              <span className="dots">Thinking</span>
              <span className="muted small"> local models can take a few seconds</span>
            </div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit(draft);
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="e.g. Generate next week's schedule"
          disabled={props.busy}
          autoFocus
        />
        <button type="submit" disabled={props.busy || !draft.trim()}>
          Send
        </button>
      </form>
    </>
  );
}
