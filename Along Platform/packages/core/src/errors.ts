export class PermissionError extends Error {
  override readonly name = 'PermissionError';
}

export class InvalidTransitionError extends Error {
  override readonly name = 'InvalidTransitionError';
}

/** The target changed underneath us (compare-and-set lost, prompt expired, etc.). */
export class ConflictError extends Error {
  override readonly name = 'ConflictError';
}

export class NotFoundError extends Error {
  override readonly name = 'NotFoundError';
}
