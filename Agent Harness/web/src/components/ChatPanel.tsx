import { useEffect, useRef, useState } from "react";

export interface ChatEntry {
  role: "user" | "assistant" | "error";
  content: string;
  tools?: { name: string; ok: boolean }[];
}

const EXAMPLES = [
  "Generate next week's schedule.",
  "Create a task for the manager to order inventory.",
  "What are your opening hours on Saturday?",
  "Create a task for Priya to deep-clean the espresso machine by Friday.",
  "What's our refund policy?",
  "Show me all open tasks.",
  "Create a task.",
];

export function ChatPanel(props: {
  messages: ChatEntry[];
  busy: boolean;
  onSend: (text: string) => void;
  onReset: () => void;
}) {
  const [draft, setDraft] = useState("");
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

      <div className="scroll chat-log">
        {props.messages.length === 0 && (
          <div className="empty">
            <p>Talk to the agent. Try one of these:</p>
            <div className="chips">
              {EXAMPLES.map((e) => (
                <button key={e} className="chip" onClick={() => submit(e)} disabled={props.busy}>
                  {e}
                </button>
              ))}
            </div>
          </div>
        )}
        {props.messages.map((m, i) => (
          <div key={i} className={`msg ${m.role}`}>
            <div className="msg-role">{m.role === "user" ? "You" : m.role === "error" ? "Error" : "Agent"}</div>
            <div className="msg-body">{m.content}</div>
            {m.tools && m.tools.length > 0 && (
              <div className="msg-tools">
                {m.tools.map((t, j) => (
                  <span key={j} className={`tool-pill ${t.ok ? "" : "failed"}`}>
                    {t.ok ? "✓" : "✕"} {t.name}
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
              <span className="muted small"> local models can take 10–60s</span>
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
