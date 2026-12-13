import type { Actor, CompanySummary } from "../api";
import { SCENARIOS, type Scenario } from "../scenarios";

export interface ScenarioRun {
  reply: string;
  tools: string[];
  durationMs: number;
  verdict: "pass" | "fail" | null;
}

/** Preset prompts with expected outcomes, for side-by-side manual comparison. */
export function ScenarioPanel(props: {
  busy: boolean;
  runs: Record<string, ScenarioRun>;
  identities: Actor[];
  companies: CompanySummary[];
  onRun: (s: Scenario) => void;
  onVerdict: (id: string, verdict: "pass" | "fail") => void;
}) {
  const who = (userId: string) => {
    const a = props.identities.find((i) => i.userId === userId);
    const c = props.companies.find((x) => x.companyId === a?.companyId);
    return a ? `${a.displayName} (${a.role}) @ ${c?.businessName ?? a.companyId}` : userId;
  };
  const verdicts = Object.values(props.runs).filter((r) => r.verdict);
  return (
    <div className="scroll scenarios">
      <p className="small muted">
        Each scenario runs in a fresh conversation as its testing identity. Compare the actual result with the expected
        behavior and mark it. {verdicts.length > 0 && `${verdicts.filter((v) => v.verdict === "pass").length}/${verdicts.length} marked pass.`}
      </p>
      {SCENARIOS.map((s) => {
        const run = props.runs[s.id];
        return (
          <div key={s.id} className={`scenario ${run?.verdict ?? ""}`}>
            <div className="row wrap">
              <b className="grow">“{s.prompt}”</b>
              <button onClick={() => props.onRun(s)} disabled={props.busy}>
                Run
              </button>
            </div>
            <div className="small muted">{who(s.userId)}</div>
            <div className="small">
              <span className="label">Expected</span> {s.expected}
            </div>
            {run && (
              <div className="small actual">
                <span className="label">Actual</span> tools: <span className="mono">{run.tools.join(" → ") || "none"}</span> ·{" "}
                {(run.durationMs / 1000).toFixed(1)}s
                <div className="reply">{run.reply}</div>
                <div className="row">
                  <button className={`chip ${run.verdict === "pass" ? "on" : ""}`} onClick={() => props.onVerdict(s.id, "pass")}>
                    ✓ matches
                  </button>
                  <button className={`chip ${run.verdict === "fail" ? "on bad" : ""}`} onClick={() => props.onVerdict(s.id, "fail")}>
                    ✕ doesn't match
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
