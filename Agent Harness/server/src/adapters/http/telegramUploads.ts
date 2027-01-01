import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import type { Runtime } from "../../bootstrap";
import { ChannelReceipts } from "../../channels/receipts";
import { isServiceError } from "../../contracts/errors";
import type { ImessageOutcome } from "../../channels/imessageGateway";

function field(req: Request, name: string) {
  try { return decodeURIComponent(req.header(name) ?? ""); } catch { return undefined; }
}

/** Called only after both channel and business credentials have been checked. */
export function telegramUploads(rt: Runtime) {
  const receipts = new ChannelReceipts(rt.db, rt.clock);
  return async (req: Request, res: Response, signal: AbortSignal) => {
    const business = rt.business;
    const reader = rt.harness.fileRequests;
    if (!business || !reader || rt.config.staffChannel !== "telegram") return void res.sendStatus(404);
    const userId = req.header("x-telegram-user-id") ?? "";
    const conversationId = field(req, "x-telegram-conversation-id");
    const messageId = field(req, "x-telegram-message-id");
    const name = field(req, "x-artifact-name");
    const caption = field(req, "x-artifact-caption");
    const peer = /^telegram:[1-9]\d{0,15}:([1-9]\d{0,15})(?::topic:[1-9]\d{0,15})?$/.exec(conversationId ?? "");
    if (!conversationId || !messageId || !peer || peer[1] !== userId ||
        /^([1-9]\d{0,15}):[1-9]\d{0,15}$/.exec(messageId)?.[1] !== userId) return void res.sendStatus(403);
    const handle = "tg:" + userId;
    const actor = await rt.services.identities.resolvePhone?.(handle);
    const sessionId = "imessage:" + conversationId;
    if (!actor || actor.role !== "manager" ||
        !rt.registry.allowsAccess("upload_file", { access: "business_write", effect: "local_write", approval: "never" }, actor) ||
        !rt.registry.isAvailable("file_read") ||
        !rt.registry.allowsWithoutApproval("file_read", actor, sessionId)) return void res.sendStatus(403);
    // The listener checks the current roster before it downloads anything from Telegram.
    // A subsequent POST independently rechecks the same permissions.
    if (req.method === "HEAD") return void res.sendStatus(204);
    if (!name || caption === undefined || caption.length > 400) {
      return void res.status(400).json({ reply: "Send one named document or photo with a caption of up to 400 characters." });
    }
    if (!Buffer.isBuffer(req.body)) return void res.status(415).json({ reply: "The file bytes are missing." });
    const bytes: Buffer = req.body;
    const text = JSON.stringify([name, caption, createHash("sha256").update(bytes).digest("hex")]);
    const envelope = { channel: "telegram", conversationId, messageId, chatType: "dm" as const, text };
    try {
      const saved = await receipts.run(actor, handle, envelope, async key => {
        const prepared = await business.files.prepare(name, bytes, signal);
        const invoice = await reader.uploadSuggestion(actor, prepared, rt.clock());
        signal.throwIfAborted();
        const ref = rt.db.transaction(() => {
          const artifact = business.workspace.put(actor, {
            name: prepared.name, mimeType: prepared.mimeType, bytes, kind: "upload", operationKey: "telegram-upload:" + key,
          });
          business.files.commitIndex(actor, artifact.id, prepared);
          reader.focus(actor, sessionId, artifact.id, rt.clock());
          return artifact;
        }).immediate();
        const notes = [`Saved ${ref.name} in the manager workspace.`];
        const meta = prepared.metadata;
        if (meta.ocrPages?.length) notes.push("Read with OCR. Please check important numbers.");
        if (meta.truncated) notes.push("Only part of the file was readable." +
          (meta.unreadPages?.length ? " Check pages " + meta.unreadPages.join(", ") + "." : ""));
        if (caption.trim()) {
          const answer = await reader.handle(caption.trim(), { actor, sessionId, approvalChannel: "telegram", now: rt.clock(), source: "direct", signal }, ref);
          if (answer) notes.push(answer);
        } else notes.push('Ask about “this file” or say “propose tasks from this file”.');
        if (invoice) notes.push(invoice);
        const outcome: ImessageOutcome = { reply: notes.join("\n"), route: "understood", sender: { known: true, actor, handle } };
        receipts.finish(actor.companyId, key, outcome);
        return outcome;
      });
      res.json({ reply: saved.reply });
    } catch (err) {
      if (isServiceError(err) && err.code === "invalid_input") return void res.status(400).json({ reply: err.message });
      throw err;
    }
  };
}
