/**
 * `fn` with at most `n` calls in flight. Further calls wait their turn and are
 * released in order as calls settle.
 */
export function limit<A extends unknown[], R>(
  n: number,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  let active = 0
  const queue: Array<() => void> = []
  function acquire(): Promise<void> {
    if (active < n) {
      active++
      return Promise.resolve()
    }
    return new Promise(resolve => queue.push(resolve))
  }
  function release(): void {
    const next = queue.shift()
    if (next) next()
    else active--
  }
  return async (...args: A) => {
    await acquire()
    try {
      return await fn(...args)
    } finally {
      release()
    }
  }
}
