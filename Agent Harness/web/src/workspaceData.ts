import { useCallback, useEffect, useRef, useState } from "react";

export type WorkspaceData<T> =
  | { status: "idle" | "loading"; value: T | null }
  | { status: "ready"; value: T }
  | { status: "error"; value: T | null; error: string };

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useWorkspaceData<T>(scope: string | null, load: (scope: string) => Promise<T>, enabled = true) {
  const idle: WorkspaceData<T> = { status: scope ? "loading" : "idle", value: null };
  const [stored, setStored] = useState<{ scope: string; data: WorkspaceData<T> }>();
  const generation = useRef(0);
  const currentScope = useRef(scope);
  currentScope.current = scope;

  const refresh = useCallback(async () => {
    if (!scope || currentScope.current !== scope) return;
    const id = ++generation.current;
    setStored((previous) => ({
      scope,
      data: { status: "loading", value: previous?.scope === scope ? previous.data.value : null },
    }));
    try {
      const value = await load(scope);
      if (id === generation.current && currentScope.current === scope) {
        setStored({ scope, data: { status: "ready", value } });
      }
    } catch (error) {
      if (id === generation.current && currentScope.current === scope) {
        setStored((previous) => ({ scope, data: {
          status: "error",
          value: previous?.scope === scope ? previous.data.value : null,
          error: errorMessage(error),
        } }));
      }
    }
  }, [scope, load]);

  useEffect(() => {
    // Deferring the initial read avoids a duplicate request during React's
    // development-mode effect verification.
    let active = true;
    queueMicrotask(() => { if (active && enabled) void refresh(); });
    return () => { active = false; ++generation.current; };
  }, [refresh, enabled]);

  function setValue(value: T | ((old: T | null) => T)) {
    if (!scope || currentScope.current !== scope) return;
    ++generation.current;
    setStored((previous) => ({
      scope,
      data: {
        status: "ready",
        value: typeof value === "function"
          ? (value as (old: T | null) => T)(previous?.scope === scope ? previous.data.value : null)
          : value,
      },
    }));
  }

  return { data: stored?.scope === scope ? stored.data : idle, refresh, setValue };
}
