import type { Response } from "express";
import type { Runtime } from "../../bootstrap";
import { artifactRefSchema, type ArtifactWorkspace } from "../../business/workspace";
import type { Actor } from "../../contracts";
import { isServiceError } from "../../contracts/errors";

export function canReadArtifacts(rt: Runtime, actor: Actor, sessionId: string, tool: "file_list" | "file_read"): boolean {
  return actor.role === "manager" && rt.registry.isAllowed(tool, actor, sessionId);
}

export function sendArtifact(res: Response, workspace: ArtifactWorkspace, actor: Actor, id: string): void {
  const missing = () => { res.status(404).json({ error: "Artifact not found." }); };
  if (!artifactRefSchema.shape.id.safeParse(id).success) return missing();
  try {
    const artifact = workspace.read(actor, id);
    res.set("X-Content-Type-Options", "nosniff");
    res.attachment(artifact.ref.name).type(artifact.ref.mimeType).send(artifact.bytes);
  } catch (error) {
    if (isServiceError(error) && error.code === "not_found") return missing();
    throw error;
  }
}
