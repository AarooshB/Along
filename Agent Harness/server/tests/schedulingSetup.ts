import { spawn, type ChildProcessByStdio } from "node:child_process";
import { resolve } from "node:path";
import type { Readable } from "node:stream";

const STARTUP_TIMEOUT_MS = 35_000;
const SHUTDOWN_GRACE_MS = 1_000;
type SolverProcess = ChildProcessByStdio<null, null, Readable>;

function readyUrl(server: SolverProcess): Promise<string> {
  return new Promise((resolveUrl, reject) => {
    let log = "";
    const stderr = server.stderr.setEncoding("utf8");
    const cleanup = () => {
      clearTimeout(deadline);
      server.off("error", onError);
      server.off("close", onClose);
      stderr.off("data", onData);
      stderr.resume();
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onError = (error: Error) => fail(new Error(`Could not start the scheduling solver. ${error.message}`, { cause: error }));
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      const missingDeps = /No module named|ModuleNotFoundError|ImportError:.*(?:ortools|numpy|pydantic)/i.test(log);
      const hint = missingDeps ? " Install scheduling/requirements-dev.txt with the test Python interpreter." : "";
      fail(new Error(`Scheduling solver stopped before it was ready (${signal ?? `exit ${code}`}).${hint}\n${log}`));
    };
    const onData = (chunk: string) => {
      log = (log + chunk).slice(-16_000);
      const match = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/);
      if (!match) return;
      cleanup();
      resolveUrl(match[1]);
    };
    const deadline = setTimeout(() => {
      fail(new Error(`Scheduling solver did not become ready within ${STARTUP_TIMEOUT_MS / 1000} seconds.\n${log}`));
    }, STARTUP_TIMEOUT_MS);
    server.once("error", onError);
    server.once("close", onClose);
    stderr.on("data", onData);
  });
}

/** Start the real solver on a private ephemeral port for TypeScript integration tests. */
export default async function setup() {
  const python = process.env.SCHEDULING_PYTHON || resolve(".venv/bin/python");
  const server = spawn(python, ["-m", "uvicorn", "--app-dir", "scheduling", "scheduler.api:app",
    "--host", "127.0.0.1", "--port", "0", "--no-access-log"], {
    env: { ...process.env, SCHEDULING_API_KEY: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const closed = new Promise<void>((resolveClosed) => server.once("close", () => resolveClosed()));
  const stop = async () => {
    const running = () => server.pid !== undefined && server.exitCode === null && server.signalCode === null;
    if (running()) server.kill("SIGTERM");
    const force = setTimeout(() => {
      if (running()) server.kill("SIGKILL");
      server.stderr.destroy();
    }, SHUTDOWN_GRACE_MS);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  };
  try {
    process.env.TEST_SCHEDULING_URL = await readyUrl(server);
  } catch (err) {
    await stop();
    throw err;
  }
  return async () => {
    try {
      await stop();
    } finally {
      delete process.env.TEST_SCHEDULING_URL;
    }
  };
}
