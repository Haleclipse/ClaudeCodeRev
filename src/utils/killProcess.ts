// Ends a process with SIGTERM and waits for it to leave.

import { getErrnoCode } from './errors.js'
import { sleep } from './sleep.js'

/**
 * SIGTERM `pid` and poll it every 50ms. 'exited' when it is gone or could not
 * be signalled for another reason than permissions, 'eperm' when the signal is
 * not permitted, 'timed-out' when it is still there after `gracefulMs`.
 */
export async function killProcess(
  pid: number,
  options: { gracefulMs?: number } = {},
): Promise<'exited' | 'eperm' | 'timed-out'> {
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if (getErrnoCode(error) === 'EPERM') return 'eperm'
    return 'exited'
  }
  const deadline = Date.now() + (options.gracefulMs ?? 2000)
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return 'exited'
    }
    await sleep(50)
  }
  return 'timed-out'
}
