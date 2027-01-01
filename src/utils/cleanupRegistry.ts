/**
 * Global registry for cleanup functions that should run during graceful shutdown.
 * This module is separate from gracefulShutdown.ts to avoid circular dependencies.
 */

type CleanupFunction = () => void | PromiseLike<void>

// A Disposable / AsyncDisposable object is wrapped into a function that calls
// its dispose method.
function toCleanupFunction(
  cleanup: CleanupFunction | AsyncDisposable | Disposable,
): CleanupFunction {
  if (typeof cleanup === 'function') return cleanup
  if (Symbol.asyncDispose in cleanup) {
    return () => cleanup[Symbol.asyncDispose]()
  }
  return () => cleanup[Symbol.dispose]()
}

class CleanupRegistry {
  readonly #cleanups = new Set<CleanupFunction>()

  register(
    cleanup: CleanupFunction | AsyncDisposable | Disposable,
  ): (() => void) & Disposable {
    const cleanupFn = toCleanupFunction(cleanup)
    this.#cleanups.add(cleanupFn)
    const unregister = (): void => {
      this.#cleanups.delete(cleanupFn)
    }
    return Object.assign(unregister, { [Symbol.dispose]: unregister })
  }

  // The set is emptied before the functions run, so a later drain does not run
  // them again
  async drain(): Promise<void> {
    const cleanups = Array.from(this.#cleanups)
    this.#cleanups.clear()
    await Promise.all(cleanups.map(async fn => fn()))
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.drain()
  }

  get sizeForTesting(): number {
    return this.#cleanups.size
  }
}

// Global registry for cleanup functions
const cleanupRegistry = new CleanupRegistry()

/**
 * Register a cleanup function to run during graceful shutdown.
 * @param cleanup - Function to run during cleanup (can be sync or async), or a
 * Disposable / AsyncDisposable object
 * @returns Unregister function that removes the cleanup handler; it is also
 * `Disposable`, so `using` removes the handler at the end of the scope
 */
export function registerCleanup(
  cleanup: CleanupFunction | AsyncDisposable | Disposable,
): (() => void) & Disposable {
  return cleanupRegistry.register(cleanup)
}

/**
 * Run all registered cleanup functions.
 * Used internally by gracefulShutdown.
 */
export async function runCleanupFunctions(): Promise<void> {
  await cleanupRegistry.drain()
}
