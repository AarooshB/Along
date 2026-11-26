import type { TraceEvent } from "../api";
import { Json } from "./Json";

export interface TraceTurn {
  id: string;
  source: "chat" | "direct";
  userId: string;
  label: string;
  who: string;
  events: TraceEvent[];
  at: Date;
  durationMs?: number;
}

export function TracePanel({ turns }: { turns: TraceTurn[] }) {
  if (turns.length === 0) {
    return (
      <div className="scroll">
        <div className="empty">
          Each chat turn or direct tool call appears here, in execution order: the trusted context (company, identity,
          allowed tools), which tool the model picked, the validated arguments, permission denials, errors, the tool's
          output, and timing.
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
            <span className="muted small">{turnSummary(turn)}</span>
            <span className="muted small who">{turn.who}</span>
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

function turnSummary(turn: TraceTurn): string {
  const events = turn.events;
  const calls = events.filter((e) => e.type === "tool_call").length;
  const denied = events.filter((e) => e.type === "tool_error" && e.errorType === "permission_denied").length;
  const errors = events.filter((e) => (e.type === "tool_error" && e.errorType !== "permission_denied") || e.type === "error").length;
  const llm = events.filter((e) => e.type === "llm_request").length;
  return [
    llm && `${llm} LLM call${llm > 1 ? "s" : ""}`,
    `${calls} tool call${calls === 1 ? "" : "s"}`,
    denied && `${denied} denied`,
    errors && `${errors} error${errors > 1 ? "s" : ""}`,
    events.some((e) => e.type === "reply_guard") && "guard fired",
    turn.durationMs !== undefined && `${(turn.durationMs / 1000).toFixed(2)}s`,
  ]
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
    case "context":
      return (
        <li className="ev context">
          <Tag kind="ctx">context</Tag>
          <b>{String(e.info.businessName ?? e.actor.companyId)}</b> <span className="mono small">({e.actor.companyId})</span> ·{" "}
          {e.actor.displayName} <span className={`badge role ${e.actor.role}`}>{e.actor.role}</span>
          <div className="small">
            profile: <b className={e.info.profileStatus === "loaded" ? "" : "bad-text"}>{String(e.info.profileStatus)}</b>
            {Array.isArray(e.info.missingProfileFields) && e.info.missingProfileFields.length > 0 && (
              <span className="muted"> (missing: {(e.info.missingProfileFields as string[]).join(", ")})</span>
            )}{" "}
            · mode {String(e.info.profileMode)} · {e.historyMessages} history msgs · prompt {e.systemPromptChars.toLocaleString()} chars ·{" "}
            today {String(e.info.today)} {String(e.info.timezone)}
          </div>
          <div className="small">
            tools offered: <span className="mono">{e.allowedTools.join(", ")}</span>
            {e.deniedTools.length > 0 && (
              <>
                {" "}
                · <span className="bad-text">withheld for {e.actor.role}:</span>{" "}
                <span className="mono">{e.deniedTools.join(", ")}</span>
              </>
            )}
          </div>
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
    case "llm_retry":
      return (
        <li className="ev warn">
          <Tag kind="warn">retry</Tag> LLM attempt {e.attempt} failed: {e.message}
        </li>
      );
    case "tool_call":
      return (
        <li className="ev">
          <Tag kind="tool">call</Tag> <b className="mono">{e.tool}</b>
          <Json label="raw arguments from model" value={e.arguments} />
        </li>
      );
    case "tool_http": {
      const exchange = e.exchange;
      const solver = (exchange.response as { stats?: { durationMs?: number } } | null)?.stats?.durationMs;
      return (
        <li className={`ev ${exchange.error ? "error" : ""}`}>
          <Tag kind={exchange.error ? "err" : "tool"}>API</Tag>
          <b className="mono">{exchange.method} {exchange.path}</b>
          <span className="muted small"> · {exchange.status ?? "no response"} · {exchange.durationMs} ms</span>
          {solver !== undefined && <span className="muted small"> · solver {solver} ms</span>}
          {exchange.error && <div className="small">{exchange.error}</div>}
          <Json label="API request" value={exchange.request} />
          {exchange.response !== undefined && <Json label="API response" value={exchange.response} />}
        </li>
      );
    }
    case "tool_result":
      return (
        <li className="ev">
          <Tag kind="ok">result</Tag> <b className="mono">{e.tool}</b> <span className="muted small">ok · {e.durationMs}ms</span>
          {e.ignoredArguments && e.ignoredArguments.length > 0 && (
            <div className="small warn-text">
              ignored trusted fields from the model: <span className="mono">{e.ignoredArguments.join(", ")}</span>
            </div>
          )}
          {e.resultKind === "schedule_intake" && <IntakeSummary output={e.output} />}
          <Json label="validated arguments" value={e.input} open />
          <Json label="output" value={e.output} />
        </li>
      );
    case "tool_error":
      return (
        <li className={`ev error ${e.errorType === "permission_denied" ? "denied" : ""}`}>
          <Tag kind={e.errorType === "permission_denied" ? "deny" : "err"}>
            {e.errorType === "permission_denied" ? "denied" : e.errorType.replace("_", " ")}
          </Tag>{" "}
          <b className="mono">{e.tool}</b> <span className="muted small">{e.durationMs}ms</span>
          <div className="small">{e.message}</div>
          {e.input !== undefined && <Json label="validated arguments" value={e.input} />}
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
    case "reply_guard":
      return (
        <li className="ev warn">
          <Tag kind="warn">guard</Tag> reply corrected: {e.reason}
          <div className="small muted">original: “{e.originalReply}”</div>
        </li>
      );
    case "pre_route":
      return (
        <li className="ev muted">
          <Tag kind="ok">route</Tag> ran in code before the model: {e.tools.join(", ")}
        </li>
      );
    case "loop_guard":
      return (
        <li className="ev warn">
          <Tag kind="warn">loop guard</Tag> {e.reason}{e.tool ? ` (${e.tool})` : ""}
        </li>
      );
    case "citation_guard":
      return (
        <li className="ev warn">
          <Tag kind="warn">citations</Tag> {e.reason}
          {e.removedUrls.length > 0 && <div className="small muted">removed: {e.removedUrls.join(", ")}</div>}
        </li>
      );
    case "turn_replayed":
      return (
        <li className="ev muted">
          <Tag kind="warn">replay</Tag> duplicate message {e.messageId}: returned the stored result
        </li>
      );
    case "final_response":
      return (
        <li className="ev">
          <Tag kind="ok">reply</Tag> {e.content} <span className="muted small">· total {e.totalDurationMs}ms</span>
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

/** One-line summary of a schedule_from_messages result: { intake, schedule }. */
function IntakeSummary({ output }: { output: unknown }) {
  const o = output as {
    intake?: { constraints?: { status?: string }[]; questions?: unknown[]; model?: { used?: boolean; error?: string } };
    schedule?: { status?: string; feasible?: boolean; draftId?: number | null };
  } | null;
  const constraints = o?.intake?.constraints;
  if (!Array.isArray(constraints)) return null;
  const n = (status: string) => constraints.filter((c) => c?.status === status).length;
  return (
    <div className="small">
      constraints: <b>{n("apply")}</b> applied · <b>{n("needs_confirmation")}</b> need confirmation · <b>{n("rejected")}</b> rejected
      {Array.isArray(o?.intake?.questions) && o.intake.questions.length > 0 && <> · {o.intake.questions.length} question(s)</>}
      {o?.intake?.model?.used && <> · model used</>}
      {o?.intake?.model?.error && <span className="warn-text"> · model error</span>}
      {o?.schedule?.status && (
        <> · schedule <span className={o.schedule.feasible ? "" : "bad-text"}>{o.schedule.status}</span>
          {o.schedule.draftId != null && <> (draft #{o.schedule.draftId})</>}</>
      )}
    </div>
  );
}
