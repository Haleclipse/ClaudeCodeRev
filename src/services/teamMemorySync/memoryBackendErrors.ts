/**
 * Errors of the memory store backends behind CLAUDE_MEMORY_STORES. The sync
 * sorts them with `instanceof`.
 */

/** The stored content is not what the write expected (HTTP 409). */
export class ConflictError extends Error {
  constructor(
    readonly path: string,
    readonly expected: string | null | undefined,
    readonly actual: string | undefined,
    // The memory already at the path, when a create collides with one
    readonly existingId?: string,
  ) {
    super(
      `conflict on ${path}: expected ${expected ?? '<none>'}, actual ${actual ?? '<unknown>'}`,
    )
    this.name = 'ConflictError'
  }
}

export class NotFoundError extends Error {
  constructor(readonly path: string) {
    super(`not found: ${path}`)
    this.name = 'NotFoundError'
  }
}

/** A failure that a later attempt may not hit. */
export class UnavailableError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'UnavailableError'
  }
}

/** A failure that repeating the request cannot fix. */
export class PermanentError extends Error {
  constructor(
    readonly reason: string,
    message?: string,
  ) {
    super(message ?? `permanent: ${reason}`)
    this.name = 'PermanentError'
  }
}
