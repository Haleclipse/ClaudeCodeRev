/**
 * `setInterval` as a `Disposable`: disposing it clears the interval. With
 * `unref`, the timer does not keep the process alive.
 */
export function createDisposableInterval(
  callback: () => void,
  ms: number,
  options: { unref?: boolean } = {},
): Disposable {
  const timer = setInterval(callback, ms)
  if (options.unref) timer.unref?.()
  return { [Symbol.dispose]: () => clearInterval(timer) }
}
