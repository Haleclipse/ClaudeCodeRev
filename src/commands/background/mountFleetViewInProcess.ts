// Replace the REPL's Ink root with the agents view without leaving the process.
import instances from '../../ink/instances.js'
import { listJobs } from '../../jobs/state.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  claimShutdown,
  gracefulShutdown,
  releaseShutdownClaim,
} from '../../utils/gracefulShutdown.js'
import { flushSessionStorage } from '../../utils/sessionStorage.js'
import { withTimeout } from '../../utils/sleep.js'

export function preloadFleetViewModules() {
  return Promise.all([
    import('../../ink.js'),
    import('../../screens/FleetView.js'),
  ])
}

/**
 * Unmount the current root and run the agents view in a new one, with `short`
 * preselected. Exits the process when the view is closed.
 */
export async function mountFleetViewInProcess(
  short: string,
  preload?: ReturnType<typeof preloadFleetViewModules>,
): Promise<never> {
  // Read the job list up front to seed the first frame
  const jobs = listJobs().catch(() => [])
  await withTimeout(flushSessionStorage(), 2000, 'flush timeout').catch(
    () => {},
  )
  const keepAlive = setInterval(() => {}, 2 ** 30)
  // Unmounting must not start a shutdown
  claimShutdown()
  instances.get(process.stdout)?.unmount()
  await new Promise(resolve => setImmediate(resolve))
  releaseShutdownClaim()
  process.env.CLAUDE_AGENTS_SELECT = short
  const [{ createRoot }, { mountFleetView, seedLastJobs }] = await (preload ??
      preloadFleetViewModules()),
    root = await createRoot({ exitOnCtrlC: false })
  clearInterval(keepAlive)
  const seededJobs = await withTimeout(jobs, 50, 'listJobs seed').catch(
    () => null,
  )
  if (seededJobs !== null) seedLastJobs(seededJobs)
  logForDebugging('[PERF:bg-leftarrow-mounted]')
  await mountFleetView(root)
  await gracefulShutdown(0, 'other', { suppressResumeHint: true })
  process.exit(0)
}
