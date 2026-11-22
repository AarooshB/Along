/**
 * Error convention shared by every service implementation (local mocks and
 * HTTP adapters). The tool registry maps `code` to a structured tool error the
 * model and the trace can understand; anything else becomes `execution_error`.
 *
 *   invalid_input      -> validation_error   (HTTP 400/422)  caller can fix the request
 *   permission_denied  -> permission_denied  (HTTP 403)
 *   not_found          -> not_found          (HTTP 404)      includes "exists, but in another company"
 *   conflict           -> validation_error   (HTTP 409)
 *   unavailable        -> execution_error    (HTTP 5xx / network / timeout), retryable
 */
export type ServiceErrorCode = "invalid_input" | "permission_denied" | "not_found" | "conflict" | "unavailable";

export class ServiceError extends Error {
  constructor(
    readonly code: ServiceErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

export function isServiceError(err: unknown): err is ServiceError {
  return (
    err instanceof Error &&
    typeof (err as { code?: unknown }).code === "string" &&
    ["invalid_input", "permission_denied", "not_found", "conflict", "unavailable"].includes(
      (err as { code: string }).code,
    )
  );
}
