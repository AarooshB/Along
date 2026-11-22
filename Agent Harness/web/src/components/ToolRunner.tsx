import { useEffect, useState } from "react";
import { api, type Actor, type ToolExecutionResult, type ToolInfo } from "../api";
import { Json } from "./Json";

/** Call any registered tool with raw JSON: same validation + execution path as the agent, no LLM. */
export function ToolRunner(props: {
  tools: ToolInfo[];
  actor: Actor | null;
  onResult: (tool: string, args: unknown, status: number, result: ToolExecutionResult) => void;
}) {
  const [name, setName] = useState("");
  const [text, setText] = useState("{}");
  const [parseError, setParseError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [last, setLast] = useState<{ status: number; result: ToolExecutionResult } | null>(null);

  const tool = props.tools.find((t) => t.name === name);

  useEffect(() => {
    if (!name && props.tools[0]) selectTool(props.tools[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.tools]);

  function selectTool(t: ToolInfo) {
    setName(t.name);
    setText(JSON.stringify(t.examples[0]?.input ?? {}, null, 2));
    setParseError(null);
    setLast(null);
  }

  async function run() {
    let args: unknown;
    try {
      args = JSON.parse(text || "{}");
      setParseError(null);
    } catch (err) {
      setParseError(`Invalid JSON: ${(err as Error).message}`);
      return;
    }
    setRunning(true);
    try {
      if (!props.actor) throw new Error("Choose a testing identity first");
      const { status, body } = await api.callTool(props.actor.userId, name, args);
      setLast({ status, result: body });
      props.onResult(name, args, status, body);
    } catch (err) {
      setParseError(String(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="scroll runner">
      <label className="field">
        <span>Tool</span>
        <select value={name} onChange={(e) => selectTool(props.tools.find((t) => t.name === e.target.value)!)}>
          {props.tools.map((t) => (
            <option key={t.name} value={t.name}>
              {t.name}
            </option>
          ))}
        </select>
      </label>
      {tool && <p className="small muted">{tool.description}</p>}
      {tool && (
        <p className="small">
          Runs as <b>{props.actor?.displayName ?? "?"}</b> ({props.actor?.role}) in their company. Allowed roles:{" "}
          <span className="mono">{tool.allowedRoles?.join(", ") ?? "everyone"}</span>
          {tool.allowedRoles && props.actor && !tool.allowedRoles.includes(props.actor.role) && (
            <span className="bad-text"> · this identity will be denied</span>
          )}
          {tool.mutating && <span className="muted"> · changes data</span>}
        </p>
      )}

      {tool && tool.examples.length > 0 && (
        <div className="chips">
          {tool.examples.map((ex) => (
            <button
              key={ex.label}
              className="chip"
              onClick={() => {
                setText(JSON.stringify(ex.input, null, 2));
                setParseError(null);
              }}
            >
              {ex.label}
            </button>
          ))}
        </div>
      )}

      <label className="field">
        <span>Arguments (JSON)</span>
        <textarea
          className="mono"
          value={text}
          spellCheck={false}
          rows={Math.min(22, Math.max(6, text.split("\n").length + 1))}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) run();
          }}
        />
      </label>
      {parseError && <div className="error-box">{parseError}</div>}
      <div className="row">
        <button onClick={run} disabled={!name || running}>
          {running ? "Running…" : "Run tool"}
        </button>
        <span className="muted small">⌘/Ctrl + Enter · POST /api/tools/{name}</span>
      </div>

      {last && (
        <div className={`runner-result ${last.result.ok ? "ok" : "bad"}`}>
          <div>
            <b>HTTP {last.status}</b> ·{" "}
            {last.result.ok ? "ok" : `${last.result.errorType}: ${last.result.message}`}
          </div>
          {last.result.ok && <Json label="output" value={last.result.output} open />}
          {!last.result.ok && last.result.issues && <Json label="issues" value={last.result.issues} open />}
        </div>
      )}

      {tool && <Json label="JSON schema sent to the model" value={tool.agentParameters ?? tool.parameters} />}
      {tool?.agentParameters && <Json label="JSON schema for direct calls (wider)" value={tool.parameters} />}
    </div>
  );
}
