/**
 * HTTP adapter for the playground. This is the piece the Photon Interaction
 * Engine replaces later: it only needs `runtime.harness.handleMessage(sessionId, text)`.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Runtime } from "./bootstrap";
import { OllamaClient } from "./llm/ollamaClient";

const chatBody = z.object({
  sessionId: z.string().min(1).max(100),
  message: z.string().trim().min(1).max(4000),
});

export function createApp(rt: Runtime) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", async (_req, res) => {
    const llm = rt.llm instanceof OllamaClient ? await rt.llm.health() : { ok: true, message: rt.llm.name };
    res.json({ ok: true, llm: { name: rt.llm.name, ...llm }, tools: rt.registry.names() });
  });

  // ── Agent chat ──
  app.post("/api/chat", async (req, res) => {
    const body = chatBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: "Body must be { sessionId: string, message: string }" });
      return;
    }
    const result = await rt.harness.handleMessage(body.data.sessionId, body.data.message);
    res.status(result.failed ? 502 : 200).json(result);
  });

  app.post("/api/chat/reset", (req, res) => {
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "";
    if (!sessionId) {
      res.status(400).json({ error: "sessionId required" });
      return;
    }
    rt.harness.resetSession(sessionId);
    res.json({ ok: true });
  });

  // ── Direct tool calls (no LLM) ──
  app.get("/api/tools", (_req, res) => {
    res.json(rt.registry.describe());
  });

  app.post("/api/tools/:name", async (req, res) => {
    const result = await rt.registry.execute(req.params.name, req.body ?? {}, {
      sessionId: "direct",
      now: rt.clock(),
    });
    const status = result.ok
      ? 200
      : result.errorType === "unknown_tool"
        ? 404
        : result.errorType === "validation_error"
          ? 400
          : 500;
    res.status(status).json(result);
  });

  // ── Read-only data for the results panel ──
  app.get("/api/tickets", async (_req, res) => {
    res.json(await rt.services.tickets.listTickets({ limit: 100 }));
  });

  app.get("/api/schedules", async (_req, res) => {
    res.json(await rt.services.scheduling.listDrafts(10));
  });

  app.get("/api/company-profile", async (_req, res) => {
    res.json(await rt.services.companyProfile.getCompanyProfile());
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[http] error:", message);
    res.status(500).json({ error: message });
  });

  return app;
}
