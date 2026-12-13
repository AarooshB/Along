import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ServiceError } from "../contracts/errors";
import type { HarnessActor } from "../harness/types";
import type { DB } from "../local/db";

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
const MAX_COMPANY_BYTES = 256 * 1024 * 1024;
const MAX_COMPANY_ARTIFACTS = 512;

export const artifactRefSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f\d]{64}$/),
  kind: z.enum(["document", "spreadsheet", "upload", "chart"]),
  createdAt: z.iso.datetime(),
  revision: z.number().int().positive(),
});

export type ArtifactRef = z.infer<typeof artifactRefSchema>;
type ArtifactInput = Pick<ArtifactRef, "name" | "mimeType" | "kind"> & { bytes: Buffer; operationKey?: string };
type StoredArtifact = ArtifactRef & { bytes: Buffer };
const columns = "id, name, mime_type AS mimeType, size, sha256, kind, created_at AS createdAt, revision";
const checksum = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Company-owned artifacts. SQLite stores both metadata and bytes in the same atomic transaction. */
export class ArtifactWorkspace {
  constructor(private readonly db: DB, private readonly clock: () => Date = () => new Date()) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS business_artifacts (
        company_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, mime_type TEXT NOT NULL,
        size INTEGER NOT NULL, sha256 TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL,
        revision INTEGER NOT NULL, bytes BLOB NOT NULL, operation_key TEXT,
        PRIMARY KEY (company_id, id), UNIQUE (company_id, operation_key)
      );
      CREATE INDEX IF NOT EXISTS business_artifacts_list ON business_artifacts (company_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS business_artifact_operations (
        company_id TEXT NOT NULL, operation_key TEXT NOT NULL, artifact_id TEXT NOT NULL,
        revision INTEGER NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
        PRIMARY KEY (company_id, operation_key)
      );
    `);
  }

  put(actor: HarnessActor, input: ArtifactInput): ArtifactRef {
    this.authorize(actor);
    const name = input.name.normalize("NFC").trim();
    if (!name || name.length > 180 || name === "." || name === ".." || /[\p{Cc}\p{Cf}\\/:]/u.test(name)) {
      throw new ServiceError("invalid_input", "Use a file name without paths or control characters.");
    }
    if (!/^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(input.mimeType)) {
      throw new ServiceError("invalid_input", "The file type is invalid.");
    }
    this.validateBytes(input.bytes);
    const ref: ArtifactRef = {
      id: randomUUID(), name, mimeType: input.mimeType, kind: input.kind,
      createdAt: this.clock().toISOString(), revision: 1, size: input.bytes.length, sha256: checksum(input.bytes),
    };
    return this.db.transaction(() => {
      if (input.operationKey) {
        const prior = this.findOperation(actor, input.operationKey);
        if (prior) {
          if (prior.revision !== 1 || prior.name !== ref.name || prior.kind !== ref.kind || prior.mimeType !== ref.mimeType || prior.sha256 !== ref.sha256) {
            throw new ServiceError("conflict", "The operation key belongs to a different file or content.");
          }
          return prior;
        }
      }
      this.requireCapacity(actor.companyId, ref.size, true);
      this.db.prepare(`INSERT INTO business_artifacts
        (company_id, id, name, mime_type, size, sha256, kind, created_at, revision, bytes, operation_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(actor.companyId, ref.id, name, ref.mimeType, ref.size, ref.sha256, ref.kind, ref.createdAt, ref.revision, input.bytes, input.operationKey ?? null);
      if (input.operationKey) this.recordOperation(actor, input.operationKey, ref);
      return ref;
    }).immediate();
  }

  read(actor: HarnessActor, id: string): { ref: ArtifactRef; bytes: Buffer } {
    this.authorize(actor);
    const stored = this.db.prepare(`SELECT ${columns}, bytes FROM business_artifacts WHERE company_id = ? AND id = ?`)
      .get(actor.companyId, id) as StoredArtifact | undefined;
    if (!stored) throw new ServiceError("not_found", "The file is unavailable in this workspace.");
    const { bytes, ...ref } = stored;
    if (bytes.length !== ref.size || checksum(bytes) !== ref.sha256) {
      throw new ServiceError("unavailable", "The stored file did not pass its integrity check.");
    }
    return { ref, bytes };
  }

  list(actor: HarnessActor, kind?: ArtifactRef["kind"]): ArtifactRef[] {
    this.authorize(actor);
    return this.db.prepare(`SELECT ${columns} FROM business_artifacts WHERE company_id = ? AND (? IS NULL OR kind = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ${MAX_COMPANY_ARTIFACTS}`)
      .all(actor.companyId, kind ?? null, kind ?? null) as ArtifactRef[];
  }

  replace(actor: HarnessActor, id: string, expectedRevision: number, bytes: Buffer, operationKey?: string): ArtifactRef {
    this.authorize(actor);
    this.validateBytes(bytes);
    const sha256 = checksum(bytes);
    return this.db.transaction(() => {
      if (operationKey) {
        const prior = this.findOperation(actor, operationKey);
        if (prior) {
          if (prior.id !== id || prior.revision !== expectedRevision + 1 || prior.sha256 !== sha256) {
            throw new ServiceError("conflict", "The operation key belongs to a different spreadsheet edit.");
          }
          return prior;
        }
      }
      const { ref } = this.read(actor, id);
      if (ref.kind !== "spreadsheet") throw new ServiceError("permission_denied", "Create an editable copy of the imported file first.");
      if (ref.revision !== expectedRevision) throw new ServiceError("conflict", "The spreadsheet changed. Read its current revision before editing it.");
      this.requireCapacity(actor.companyId, bytes.length - ref.size, false);
      const next = { ...ref, sha256, size: bytes.length, revision: ref.revision + 1 };
      this.db.prepare("UPDATE business_artifacts SET bytes = ?, size = ?, sha256 = ?, revision = ? WHERE company_id = ? AND id = ?")
        .run(bytes, next.size, next.sha256, next.revision, actor.companyId, id);
      if (operationKey) this.recordOperation(actor, operationKey, next);
      return next;
    }).immediate();
  }

  findOperation(actor: HarnessActor, operationKey: string): ArtifactRef | undefined {
    this.authorize(actor);
    const original = this.db.prepare(`
      SELECT a.id, a.name, a.mime_type AS mimeType, a.kind, a.created_at AS createdAt, o.revision, o.size, o.sha256
      FROM business_artifact_operations o JOIN business_artifacts a ON a.company_id = o.company_id AND a.id = o.artifact_id
      WHERE o.company_id = ? AND o.operation_key = ?
    `).get(actor.companyId, operationKey) as ArtifactRef | undefined;
    if (original) return original;
    return this.db.prepare(`SELECT ${columns} FROM business_artifacts WHERE company_id = ? AND operation_key = ?`)
      .get(actor.companyId, operationKey) as ArtifactRef | undefined;
  }

  private recordOperation(actor: HarnessActor, key: string, ref: ArtifactRef): void {
    this.db.prepare(`INSERT INTO business_artifact_operations (company_id, operation_key, artifact_id, revision, size, sha256)
      VALUES (?, ?, ?, ?, ?, ?)`).run(actor.companyId, key, ref.id, ref.revision, ref.size, ref.sha256);
  }

  private authorize(actor: HarnessActor): void {
    if (actor.role !== "manager") throw new ServiceError("permission_denied", "This workspace is available to company managers.");
  }

  private validateBytes(bytes: Buffer): void {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_ARTIFACT_BYTES) {
      throw new ServiceError("invalid_input", "File size must be between one byte and 5 MiB.");
    }
  }

  private requireCapacity(companyId: string, addedBytes: number, newFile: boolean): void {
    const { size, count } = this.db.prepare("SELECT COALESCE(SUM(size), 0) AS size, COUNT(*) AS count FROM business_artifacts WHERE company_id = ?")
      .get(companyId) as { size: number; count: number };
    if (size + addedBytes > MAX_COMPANY_BYTES || (newFile && count >= MAX_COMPANY_ARTIFACTS)) {
      throw new ServiceError("conflict", "The company workspace has reached its storage limit.");
    }
  }
}
