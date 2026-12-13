import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";

/** Start the real solver on a private ephemeral port for TypeScript integration tests. */
export default async function setup() {
  const python = process.env.SCHEDULING_PYTHON || resolve(".venv/bin/python");
  const server = spawn(python, ["-m", "uvicorn", "--app-dir", "scheduling", "scheduler.api:app",
    "--host", "127.0.0.1", "--port", "0"], {
    env: { ...process.env, SCHEDULING_API_KEY: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const log: string[] = [];
  try {
    process.env.TEST_SCHEDULING_URL = await new Promise<string>((resolveUrl, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Scheduler startup timed out.\n${log.join("")}`)), 10_000);
      const fail = (err: Error) => { clearTimeout(deadline); reject(err); };
      server.once("error", fail);
      server.once("exit", (code) => fail(new Error(`Scheduler exited (${code}).\n${log.join("")}`)));
      server.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        log.push(chunk);
        const match = log.join("").match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) {
          clearTimeout(deadline);
          resolveUrl(match[1]);
        }
      });
    });
  } catch (err) {
    server.kill();
    throw new Error("Start by installing scheduling/requirements-dev.txt in .venv.", { cause: err });
  }
  return async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const closed = once(server, "exit");
      server.kill();
      await closed;
    }
    delete process.env.TEST_SCHEDULING_URL;
  };
}
