/**
 * Prevents macOS from sleeping while Claude is working.
 *
 * Uses the built-in `caffeinate` command to create a power assertion that
 * prevents idle sleep. This keeps the Mac awake during API requests and
 * tool execution so long-running operations don't get interrupted.
 *
 * The caffeinate process is spawned with a timeout and periodically restarted.
 * This provides self-healing behavior: if the Node process is killed with
 * SIGKILL (which doesn't run cleanup handlers), the orphaned caffeinate will
 * automatically exit after the timeout expires.
 *
 * Only runs on macOS - no-op on other platforms.
 */
import { type ChildProcess, spawn } from 'child_process'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { logForDebugging } from '../utils/debug.js'
// Side-effect import; no visible usage.
import '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'

// Caffeinate timeout in seconds. Process auto-exits after this duration.
// We restart it before expiry to maintain continuous sleep prevention.
const CAFFEINATE_TIMEOUT_SECONDS = 300 // 5 minutes

// Restart interval - restart caffeinate before it expires.
// Use 4 minutes to give plenty of buffer before the 5 minute timeout.
const RESTART_INTERVAL_MS = 4 * 60 * 1000

// Delay between the reference count reaching zero and stopping caffeinate.
const STOP_DELAY_MS = 30_000

let caffeinateProcess: ChildProcess | null = null
let restartInterval: ReturnType<typeof setInterval> | null = null
let stopTimer: ReturnType<typeof setTimeout> | null = null
let refCount = 0
let cleanupRegistered = false

/**
 * Increment the reference count and start preventing sleep if needed.
 * Call this when starting work that should keep the Mac awake.
 */
export function startPreventSleep(): void {
  refCount++

  if (refCount === 1) {
    // Cancel a pending delayed stop
    if (stopTimer !== null) {
      clearTimeout(stopTimer)
      stopTimer = null
    }
    spawnCaffeinate()
    startRestartInterval()
  }
}

/**
 * Decrement the reference count. When no more work is pending, allow sleep
 * after STOP_DELAY_MS (cancelled if work starts again before then).
 * Call this when work completes.
 */
export function stopPreventSleep(): void {
  if (refCount > 0) {
    refCount--
  }

  if (refCount === 0 && stopTimer === null) {
    stopTimer = setTimeout(() => {
      stopTimer = null
      stopRestartInterval()
      killCaffeinate()
    }, STOP_DELAY_MS)
    // Don't let the timer keep the Node process alive
    stopTimer.unref()
  }
}

/**
 * Force stop preventing sleep, regardless of reference count.
 * Use this for cleanup on exit.
 */
export function forceStopPreventSleep(): void {
  refCount = 0
  if (stopTimer !== null) {
    clearTimeout(stopTimer)
    stopTimer = null
  }
  stopRestartInterval()
  killCaffeinate()
}

// Command (and arguments) that keeps the machine from idle sleep, or null
// when the platform has none.
function getSleepInhibitorCommand(): [string, string[]] | null {
  const timeoutSeconds = String(CAFFEINATE_TIMEOUT_SECONDS)
  if (getPlatform() === 'macos') {
    return ['caffeinate', ['-i', '-t', timeoutSeconds]]
  }
  return null
}

function startRestartInterval(): void {
  // Only run where a sleep inhibitor command exists
  if (getSleepInhibitorCommand() === null) {
    return
  }

  // Already running
  if (restartInterval !== null) {
    return
  }

  restartInterval = setInterval(() => {
    // Only restart if we still need sleep prevention (including the delayed
    // stop window)
    if (refCount > 0 || stopTimer !== null) {
      logForDebugging('Restarting sleep inhibitor to maintain prevention')
      killCaffeinate()
      spawnCaffeinate()
    }
  }, RESTART_INTERVAL_MS)

  // Don't let the interval keep the Node process alive
  restartInterval.unref()
}

function stopRestartInterval(): void {
  if (restartInterval !== null) {
    clearInterval(restartInterval)
    restartInterval = null
  }
}

function spawnCaffeinate(): void {
  // Only run where a sleep inhibitor command exists
  const command = getSleepInhibitorCommand()
  if (command === null) {
    return
  }

  // Already running
  if (caffeinateProcess !== null) {
    return
  }

  // Register cleanup on first use to ensure caffeinate is killed on exit
  if (!cleanupRegistered) {
    cleanupRegistered = true
    registerCleanup(async () => {
      forceStopPreventSleep()
    })
  }

  try {
    // -i: Create an assertion to prevent idle sleep
    //     This is the least aggressive option - display can still sleep
    // -t: Timeout in seconds - caffeinate exits automatically after this
    //     This provides self-healing if Node is killed with SIGKILL
    const [cmd, args] = command
    caffeinateProcess = spawn(cmd, args, {
      stdio: 'ignore',
      windowsHide: true,
    })

    // Don't let caffeinate keep the Node process alive
    caffeinateProcess.unref()

    const thisProc = caffeinateProcess
    caffeinateProcess.on('error', err => {
      logForDebugging(`sleep inhibitor spawn error: ${err.message}`)
      if (caffeinateProcess === thisProc) caffeinateProcess = null
    })

    caffeinateProcess.on('exit', () => {
      if (caffeinateProcess === thisProc) caffeinateProcess = null
    })

    logForDebugging(`Started ${cmd} to prevent sleep`)
  } catch {
    // Silently fail - caffeinate not available or spawn failed
    caffeinateProcess = null
  }
}

function killCaffeinate(): void {
  if (caffeinateProcess !== null) {
    const proc = caffeinateProcess
    caffeinateProcess = null
    try {
      // SIGKILL for immediate termination - SIGTERM could be delayed
      proc.kill('SIGKILL')
      logForDebugging('Stopped sleep inhibitor, allowing sleep')
    } catch {
      // Process may have already exited
    }
  }
}
