/**
 * Global registry for cleanup functions that should run during graceful shutdown.
 * This module is separate from gracefulShutdown.ts to avoid circular dependencies.
 */

type CleanupFunction = () => void | PromiseLike<void>

// Global registry for cleanup functions
const cleanupFunctions = new Set<CleanupFunction>()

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
  const cleanupFn = toCleanupFunction(cleanup)
  cleanupFunctions.add(cleanupFn)
  const unregister = (): void => {
    cleanupFunctions.delete(cleanupFn)
  }
  return Object.assign(unregister, { [Symbol.dispose]: unregister })
}

/**
 * Run all registered cleanup functions.
 * Used internally by gracefulShutdown.
 */
export async function runCleanupFunctions(): Promise<void> {
  await Promise.all(Array.from(cleanupFunctions).map(async fn => fn()))
}
