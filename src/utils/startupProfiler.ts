/**
 * Startup profiling utility for measuring and reporting time spent in various
 * initialization phases.
 *
 * Two modes:
 * 1. Sampled logging: 100% of ant users, 0.1% of external users - logs phases to Statsig
 * 2. Detailed profiling: CLAUDE_CODE_PROFILE_STARTUP=1 - full report with memory snapshots
 *
 * Uses Node.js built-in performance hooks API for standard timing measurement.
 */

import os from 'os'
import { dirname, join } from 'path'
import { getSessionId } from 'src/bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from './envUtils.js'
import { getFsImplementation } from './fsOperations.js'
import { formatMs, formatTimelineLine, getPerformance } from './profilerBase.js'
import { writeFileSync_DEPRECATED } from './slowOperations.js'

// Module-level state - decided once at module load
// eslint-disable-next-line custom-rules/no-process-env-top-level
const DETAILED_PROFILING = isEnvTruthy(process.env.CLAUDE_CODE_PROFILE_STARTUP)

// Sampling for Statsig logging: 100% ant, 0.5% external
// Decision made once at startup - non-sampled users pay no profiling cost
const STATSIG_SAMPLE_RATE = 0.005
// eslint-disable-next-line custom-rules/no-process-env-top-level
const STATSIG_LOGGING_SAMPLED =
  process.env.USER_TYPE === 'ant' || Math.random() < STATSIG_SAMPLE_RATE

// Enable profiling if either detailed mode OR sampled for Statsig
const SHOULD_PROFILE = DETAILED_PROFILING || STATSIG_LOGGING_SAMPLED

// Track memory snapshots separately (perf_hooks doesn't track memory).
// Only used when DETAILED_PROFILING is enabled.
// Stored as an array that appends in the same order as perf.mark() calls, so
// memorySnapshots[i] corresponds to getEntriesByType('mark')[i]. Using a Map
// keyed by checkpoint name is wrong because some checkpoints fire more than
// once (e.g. loadSettingsFromDisk_start fires during init and again after
// plugins reset the settings cache), and the second call would overwrite the
// first's memory snapshot.
const memorySnapshots: NodeJS.MemoryUsage[] = []

// Phase definitions for Statsig logging: [startCheckpoint, endCheckpoint]
const PHASE_DEFINITIONS = {
  import_time: ['cli_entry', 'main_tsx_imports_loaded'],
  main_imports: ['cli_before_main_import', 'main_tsx_entry'],
  init_time: ['init_function_start', 'init_function_end'],
  settings_time: ['eagerLoadSettings_start', 'eagerLoadSettings_end'],
  tools_loaded: ['init_function_end', 'action_tools_loaded'],
  mcp_configs: ['action_tools_loaded', 'action_mcp_configs_loaded'],
  plugins_init: ['action_mcp_configs_loaded', 'action_after_plugins_init'],
  headless_setup: ['action_after_plugins_init', 'before_validateForceLoginOrg'],
  force_login_org: ['before_validateForceLoginOrg', 'before_connectMcp'],
  mcp_connect: ['before_connectMcp', 'after_connectMcp_claudeai'],
  mcp_connect_user: ['before_mcp_connect_user', 'after_mcp_connect_user'],
  mcp_connect_connector: [
    'before_mcp_connect_connector',
    'after_mcp_connect_connector',
  ],
  growthbook_init: ['before_growthbook_init', 'after_growthbook_init'],
  prewait: ['after_connectMcp_claudeai', 'after_print_import'],
  sandbox_init: ['before_sandbox_init', 'after_sandbox_init'],
  load_initial_messages: [
    'before_loadInitialMessages',
    'after_loadInitialMessages',
  ],
  process_user_input: ['before_processUserInput', 'after_processUserInput'],
  total_time: ['cli_entry', 'main_after_run'],
} as const

// Phases left out of the accounted time that gap_unaccounted_ms takes from
// the total
const UNACCOUNTED_PHASES = new Set([
  'total_time',
  'main_imports',
  'mcp_connect_user',
  'mcp_connect_connector',
  'growthbook_init',
])

// Record initial checkpoint if profiling is enabled
if (SHOULD_PROFILE) {
  // eslint-disable-next-line custom-rules/no-top-level-side-effects
  profileCheckpoint('profiler_initialized')
}

// When this module loaded, for the spawn-to-first-checkpoint time
const moduleLoadedAt = SHOULD_PROFILE ? Date.now() : undefined

// Fields other modules add to the startup perf event
const startupContext: Record<string, number> = {}

/** Adds fields to the startup perf event, when this session is sampled */
export function addStartupContext(context: Record<string, number>): void {
  if (!STATSIG_LOGGING_SAMPLED) return
  Object.assign(startupContext, context)
}

// Checkpoints recorded with `once`
const onceCheckpoints = new Set<string>()

/**
 * Record a checkpoint with the given name, returning whether it was recorded.
 * With `once`, a name is recorded only the first time.
 */
export function profileCheckpoint(
  name: string,
  { once = false }: { once?: boolean } = {},
): boolean {
  if (!SHOULD_PROFILE) return false
  if (once) {
    if (onceCheckpoints.has(name)) return false
    onceCheckpoints.add(name)
  }

  const perf = getPerformance()
  perf.mark(name)

  // Only capture memory when detailed profiling enabled (env var)
  if (DETAILED_PROFILING) {
    memorySnapshots.push(process.memoryUsage())
  }
  return true
}

/**
 * Get a formatted report of all checkpoints
 * Only available when DETAILED_PROFILING is enabled
 */
function getReport(): string {
  if (!DETAILED_PROFILING) {
    return 'Startup profiling not enabled'
  }

  const perf = getPerformance()
  const marks = perf.getEntriesByType('mark')
  if (marks.length === 0) {
    return 'No profiling checkpoints recorded'
  }

  const lines: string[] = []
  lines.push('='.repeat(80))
  lines.push('STARTUP PROFILING REPORT')
  lines.push('='.repeat(80))
  lines.push('')

  let prevTime = 0
  for (const [i, mark] of marks.entries()) {
    lines.push(
      formatTimelineLine(
        mark.startTime,
        mark.startTime - prevTime,
        mark.name,
        memorySnapshots[i],
        8,
        7,
      ),
    )
    prevTime = mark.startTime
  }

  const lastMark = marks.at(-1)
  lines.push('')
  lines.push(`Total startup time: ${formatMs(lastMark?.startTime ?? 0)}ms`)
  lines.push('='.repeat(80))

  return lines.join('\n')
}

let reported = false
let lateReported = false

/**
 * Report startup performance. The first call logs the phases and writes the
 * detailed report; the second logs a late batch of the phases not logged yet
 * and writes the report again; later calls do nothing.
 */
export function profileReport(): void {
  if (reported) {
    if (!lateReported) {
      lateReported = true
      logStartupPerf({ late: true })
      writeStartupReport()
    }
    return
  }
  reported = true

  // Log to Statsig (sampled: 100% ant, 0.1% external)
  logStartupPerf({ late: false })
  writeStartupReport()
}

// Output detailed report if CLAUDE_CODE_PROFILE_STARTUP=1
function writeStartupReport(): void {
  if (!DETAILED_PROFILING) return
  // Write to file
  const path = getStartupPerfLogPath()
  const dir = dirname(path)
  const fs = getFsImplementation()
  fs.mkdirSync(dir)
  writeFileSync_DEPRECATED(path, getReport(), {
    encoding: 'utf8',
    flush: true,
  })

  logForDebugging('Startup profiling report:')
  logForDebugging(getReport())
}

export function isDetailedProfilingEnabled(): boolean {
  return DETAILED_PROFILING
}

export function getStartupPerfLogPath(): string {
  return join(getClaudeConfigHomeDir(), 'startup-perf', `${getSessionId()}.txt`)
}

// Phases already logged
const loggedPhases = new Set<string>()

/**
 * Log startup performance phases to Statsig.
 * Only logs if this session was sampled at startup. A late call logs only the
 * phases not logged before, and nothing when there are none.
 */
export function logStartupPerf(
  { late }: { late: boolean } = { late: false },
): void {
  // Only log if we were sampled (decision made at module load)
  if (!STATSIG_LOGGING_SAMPLED) return

  const perf = getPerformance()
  const marks = perf.getEntriesByType('mark')
  if (marks.length === 0) return

  // Build checkpoint lookup
  const checkpointTimes = new Map<string, number>()
  for (const mark of marks) {
    checkpointTimes.set(mark.name, mark.startTime)
  }

  // Compute phase durations
  const metadata: Record<string, number | boolean | undefined> = {}
  let phaseCount = 0
  let accountedMs = 0

  for (const [phaseName, [startCheckpoint, endCheckpoint]] of Object.entries(
    PHASE_DEFINITIONS,
  )) {
    if (late && loggedPhases.has(phaseName)) continue
    const startTime = checkpointTimes.get(startCheckpoint)
    const endTime = checkpointTimes.get(endCheckpoint)

    if (startTime !== undefined && endTime !== undefined) {
      const duration = Math.round(endTime - startTime)
      metadata[`${phaseName}_ms`] = duration
      phaseCount++
      if (!late) loggedPhases.add(phaseName)
      if (!UNACCOUNTED_PHASES.has(phaseName)) accountedMs += duration
    }
  }

  if (late) {
    if (phaseCount === 0) return
    metadata.late = true
  } else {
    metadata.late = false
  }

  const totalTime = metadata.total_time_ms
  if (typeof totalTime === 'number') {
    metadata.gap_unaccounted_ms = Math.max(0, totalTime - accountedMs)
  }
  metadata.free_mem_mb = Math.round(os.freemem() / 1048576)
  metadata.load_avg_1m = Math.round((os.loadavg()[0] ?? 0) * 100) / 100

  // Add checkpoint count for debugging
  metadata.checkpoint_count = marks.length

  const remoteSessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  if (remoteSessionId) {
    metadata.ccr_session_id =
      remoteSessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  }
  const spawnedAt = Number.parseInt(
    process.env.CCR_SPAWN_TIMESTAMP_MS ?? '',
    10,
  )
  if (Number.isFinite(spawnedAt) && moduleLoadedAt !== undefined) {
    metadata.spawn_to_first_checkpoint_ms = Math.round(
      moduleLoadedAt - spawnedAt,
    )
  }
  Object.assign(metadata, startupContext)

  logEvent(
    'tengu_startup_perf',
    metadata as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  )
}
