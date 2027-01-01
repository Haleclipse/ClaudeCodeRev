/**
 * Errors of the memory store backends behind CLAUDE_MEMORY_STORES. The sync
 * sorts them with `instanceof`.
 */

/** The stored content is not what the write expected (HTTP 409). */
export class ConflictError extends Error {
  readonly path: string
  readonly expected: string | null | undefined
  readonly actual: string | undefined
  // The memory already at the path, when a create collides with one
  readonly existingId: string | undefined

  constructor(
    path: string,
    expected: string | null | undefined,
    actual: string | undefined,
    existingId?: string,
  ) {
    super(
      `conflict on ${path}: expected ${expected ?? '<none>'}, actual ${actual ?? '<unknown>'}`,
    )
    this.path = path
    this.expected = expected
    this.actual = actual
    this.existingId = existingId
    this.name = 'ConflictError'
  }
}

export class NotFoundError extends Error {
  readonly path: string

  constructor(path: string) {
    super(`not found: ${path}`)
    this.path = path
    this.name = 'NotFoundError'
  }
}

/** A failure that a later attempt may not hit. */
export class UnavailableError extends Error {
  readonly cause: unknown

  constructor(message: string, cause?: unknown) {
    super(message)
    this.cause = cause
    this.name = 'UnavailableError'
  }
}

/** A failure that repeating the request cannot fix. */
export class PermanentError extends Error {
  readonly reason: string

  constructor(reason: string, message?: string) {
    super(message ?? `permanent: ${reason}`)
    this.reason = reason
    this.name = 'PermanentError'
  }
}
