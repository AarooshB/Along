/**
 * Error convention shared by every service implementation (local mocks and
 * HTTP adapters). The tool registry maps `code` to a structured tool error the
 * model and the trace can understand; anything else becomes `execution_error`.
 *
 *   invalid_input      -> validation_error   (HTTP 400/422)  caller can fix the request
 *   permission_denied  -> permission_denied  (HTTP 403)
 *   not_found          -> not_found          (HTTP 404)      includes "exists, but in another company"
 *   conflict           -> conflict           (HTTP 409)
 *   unavailable        -> execution_error    (HTTP 5xx / network / timeout), retryable
 */
const SERVICE_ERROR_CODES = ["invalid_input", "permission_denied", "not_found", "conflict", "unavailable"] as const;
export type ServiceErrorCode = (typeof SERVICE_ERROR_CODES)[number];

export function isServiceErrorCode(code: unknown): code is ServiceErrorCode {
  return SERVICE_ERROR_CODES.some((knownCode) => code === knownCode);
}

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
  return err instanceof Error && isServiceErrorCode((err as Error & { code?: unknown }).code);
}
