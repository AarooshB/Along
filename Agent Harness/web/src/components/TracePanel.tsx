import type { TraceEvent } from "../api";
import { Json } from "./Json";

export interface TraceTurn {
  id: string;
  source: "chat" | "direct";
  label: string;
  events: TraceEvent[];
  at: Date;
}

export function TracePanel({ turns }: { turns: TraceTurn[] }) {
  if (turns.length === 0) {
    return (
      <div className="scroll">
        <div className="empty">
          Each chat turn or direct tool call appears here: which tool the model picked, the JSON
          arguments, validation errors, and the tool's output.
        </div>
      </div>
    );
  }
  return (
    <div className="scroll trace">
      {turns.map((turn, idx) => (
        <details key={turn.id} className="turn" open={idx === 0}>
          <summary>
            <span className={`source ${turn.source}`}>{turn.source === "chat" ? "chat" : "direct"}</span>
            <span className="turn-label">{turn.label}</span>
            <span className="muted small">{turnSummary(turn.events)}</span>
          </summary>
          <ol className="events">
            {turn.events.map((e) => (
              <TraceRow key={e.seq} e={e} />
            ))}
          </ol>
        </details>
      ))}
    </div>
  );
}

function turnSummary(events: TraceEvent[]): string {
  const calls = events.filter((e) => e.type === "tool_call").length;
  const errors = events.filter((e) => e.type === "tool_error" || e.type === "error").length;
  const llm = events.filter((e) => e.type === "llm_request").length;
  return [llm && `${llm} LLM call${llm > 1 ? "s" : ""}`, `${calls} tool call${calls === 1 ? "" : "s"}`, errors && `${errors} error${errors > 1 ? "s" : ""}`]
    .filter(Boolean)
    .join(" · ");
}

function TraceRow({ e }: { e: TraceEvent }) {
  switch (e.type) {
    case "user_message":
      return (
        <li className="ev">
          <Tag kind="user">user</Tag> {e.content}
        </li>
      );
    case "llm_request":
      return (
        <li className="ev muted">
          <Tag kind="llm">LLM #{e.iteration}</Tag> request · {e.messageCount} messages ·{" "}
          {e.tools.length ? `${e.tools.length} tools offered` : "tools disabled"}
        </li>
      );
    case "llm_response":
      return (
        <li className="ev">
          <Tag kind="llm">LLM #{e.iteration}</Tag>
          {e.toolCalls.length > 0 ? (
            <>
              selected <b>{e.toolCalls.map((c) => c.name).join(", ")}</b>
            </>
          ) : (
            <>answered in text</>
          )}{" "}
          <span className="muted small">
            {e.durationMs}ms
            {typeof e.meta?.promptTokens === "number" && ` · ${e.meta.promptTokens}→${e.meta.outputTokens} tok`}
          </span>
          {e.content && e.toolCalls.length > 0 && <div className="small muted">“{e.content}”</div>}
        </li>
      );
    case "tool_call":
      return (
        <li className="ev">
          <Tag kind="tool">call</Tag> <b className="mono">{e.tool}</b>
          <Json label="arguments" value={e.arguments} open />
        </li>
      );
    case "tool_result":
      return (
        <li className="ev">
          <Tag kind="ok">result</Tag> <b className="mono">{e.tool}</b>{" "}
          <span className="muted small">ok · {e.durationMs}ms</span>
          <Json label="output" value={e.output} />
        </li>
      );
    case "tool_error":
      return (
        <li className="ev error">
          <Tag kind="err">{e.errorType.replace("_", " ")}</Tag> <b className="mono">{e.tool}</b>
          <div className="small">{e.message}</div>
          {e.issues && e.issues.length > 0 && (
            <ul className="issues">
              {e.issues.map((i, k) => (
                <li key={k}>
                  <code>{i.path}</code>: {i.message}
                </li>
              ))}
            </ul>
          )}
        </li>
      );
    case "max_iterations_reached":
      return (
        <li className="ev error">
          <Tag kind="err">limit</Tag> max {e.iterations} tool rounds reached; forcing a final answer
        </li>
      );
    case "final_response":
      return (
        <li className="ev">
          <Tag kind="ok">reply</Tag> {e.content}
        </li>
      );
    case "error":
      return (
        <li className="ev error">
          <Tag kind="err">error</Tag> {e.message}
        </li>
      );
  }
}

function Tag({ kind, children }: { kind: string; children: React.ReactNode }) {
  return <span className={`tag ${kind}`}>{children}</span>;
}
