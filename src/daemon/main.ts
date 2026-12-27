// `claude daemon [subcommand]`.

/* eslint-disable custom-rules/no-process-exit */

import { spawn } from 'child_process'
import { type FileHandle, open } from 'fs/promises'
import {
  ensureFleetGateHydrated,
  fleetGateRejected,
  isDaemonCliEnabled,
  isDaemonServiceInstallEnabled,
  isDaemonWorkerRegistryEnabled,
} from '../cli/fleetGate.js'
import { isBackgroundAgentsDisabled } from '../cli/fleetOptOut.js'
import {
  shutdownDatadog,
  trackDatadogEvent,
} from '../services/analytics/datadog.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import {
  initialize1PEventLogging,
  logEventTo1PAwaitable,
  shutdown1PEventLogging,
} from '../services/analytics/firstPartyEventLogger.js'
import { errorMessage, getErrnoCode } from '../utils/errors.js'
import { safeParseJSON } from '../utils/json.js'
import { logError } from '../utils/log.js'
import { lockCurrentVersion } from '../utils/nativeInstaller/index.js'
import { getPlatform } from '../utils/platform.js'
import { runFastPathPolicyHelper } from '../utils/settings/fastPathPolicy.js'
import { sleep } from '../utils/sleep.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { plural } from '../utils/stringUtils.js'
import { sendControlRequest } from './link.js'
import { waitForPing } from './onDemand.js'
import { DAEMON_PROTOCOL_VERSION, type LeaseClient } from './protocol.js'
import { reapBackgroundSessions } from './reap.js'
import { spawnDaemon } from './spawnDaemon.js'
import {
  type DaemonLock,
  readLiveDaemonLock,
  stopLiveDaemon,
} from './daemonLock.js'
import { getDaemonConfigPath, getDaemonLogPath } from './files.js'
import {
  installService,
  isServiceExecutableMissing,
  isServiceInstalled,
  isServiceInstallSupported,
  restartService,
  startService,
  stopService,
  uninstallService,
} from './launchd.js'
import { type DaemonOrigin, runSupervisor } from './supervisor.js'

/** Exit code of a service after an upgrade, for launchd to start it again. */
const EXIT_CODE_SERVICE_RESTART = 70

const USAGE_LIFECYCLE = `Usage: claude daemon [subcommand] [options]

Service lifecycle:
  run [json-path]   Run the supervisor in the foreground (default when piped)
  status            Show daemon pid, version, uptime
  logs              Tail the daemon log (Ctrl-C to stop)
  uninstall         Remove the background service (launchctl/systemd)
  stop              Shut down the supervisor and terminate background sessions
                      --any           also stop a transient (non-service) daemon
                      --keep-workers  leave detached sessions running
`

const USAGE_SERVICE = `  install           Install as a launchctl/systemd service (persists across reboot)
  start             Start the installed service
  restart           Restart the installed service
`

const USAGE_INSTALL_DISABLED = `
  Service install is disabled in this version — the daemon runs on demand
  and exits when the last client disconnects.
`

/** Where the listing and mutation section goes; it is not shown. */
const USAGE_LISTING = ''

const USAGE_OPTIONS = `
Options:
  --json-path <p>   Config file (default: ~/.claude/daemon.json)
  --log-file <p>    Log file (default: ~/.claude/daemon.log)
  --help, -h        Show this help
`

/** Subcommands that need the worker registry. */
const REGISTRY_SUBCOMMANDS = new Set([
  'list',
  'scheduled',
  'assistant',
  'remote-control',
  'hub',
])

/** Subcommands that work while background sessions are gated off. */
const UNGATED_SUBCOMMANDS = new Set(['run', 'status', 'stop', 'uninstall'])

/** The help text: lifecycle, install, options. */
function getDaemonUsage(): string {
  return (
    USAGE_LIFECYCLE +
    (isDaemonServiceInstallEnabled() ? USAGE_SERVICE : USAGE_INSTALL_DISABLED) +
    USAGE_LISTING +
    USAGE_OPTIONS
  )
}

export function parseArgs(args: string[]) {
  let jsonPath = getDaemonConfigPath()
  let explicitJsonPath = false
  let logPath = getDaemonLogPath()
  let origin: DaemonOrigin | undefined
  let spawnedBy: LeaseClient | undefined
  const consumed = new Set<number>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--json-path' && args[i + 1]) {
      consumed.add(i)
      consumed.add(++i)
      jsonPath = args[i]!
      explicitJsonPath = true
    } else if (arg.startsWith('--json-path=')) {
      consumed.add(i)
      jsonPath = arg.slice(12)
      explicitJsonPath = true
    } else if (arg === '--log-file' && args[i + 1]) {
      consumed.add(i)
      consumed.add(++i)
      logPath = args[i]!
    } else if (arg.startsWith('--log-file=')) {
      consumed.add(i)
      logPath = arg.slice(11)
    } else if (arg === '--origin' && args[i + 1]) {
      consumed.add(i)
      consumed.add(++i)
      origin = parseOrigin(args[i]!)
    } else if (arg.startsWith('--origin=')) {
      consumed.add(i)
      origin = parseOrigin(arg.slice(9))
    } else if (arg === '--spawned-by' && args[i + 1]) {
      consumed.add(i)
      consumed.add(++i)
      spawnedBy = parseSpawnedBy(args[i]!)
    }
  }
  const remaining: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (!consumed.has(i)) remaining.push(args[i]!)
  }
  const subcommands = new Set([
    'run',
    'install',
    'uninstall',
    'start',
    'stop',
    'restart',
    'status',
    'logs',
    'log',
    'list',
    'scheduled',
    'assistant',
    'remote-control',
    'hub',
  ])
  const defaultSub = process.stdin.isTTY ? 'hub' : 'run'
  let index = -1
  for (let i = 0; i < remaining.length; i++) {
    if (!remaining[i]!.startsWith('-')) {
      index = i
      break
    }
  }
  if (index === -1) {
    return {
      sub: defaultSub,
      jsonPath,
      logPath,
      origin,
      spawnedBy,
      rest: remaining,
    }
  }
  const word = remaining[index]!
  if (!subcommands.has(word)) {
    // Not a path: an unknown subcommand
    if (!/[./\\~]/.test(word)) {
      return {
        sub: word,
        jsonPath,
        logPath,
        origin,
        spawnedBy,
        rest: [] as string[],
      }
    }
    // A path is the config: `daemon <json-path>` runs it
    return {
      sub: 'run',
      jsonPath: explicitJsonPath ? jsonPath : word,
      logPath,
      origin,
      spawnedBy,
      rest: [] as string[],
    }
  }
  const rest = [...remaining.slice(0, index), ...remaining.slice(index + 1)]
  const sub: string = word
  if (sub === 'run' && !explicitJsonPath) {
    const path = rest.find(arg => !arg.startsWith('-'))
    if (path) jsonPath = path
  }
  return { sub, jsonPath, logPath, origin, spawnedBy, rest }
}

function parseOrigin(value: string): DaemonOrigin | undefined {
  if (value === 'service' || value === 'transient' || value === 'foreground') {
    return value
  }
  if (value === 'auto') return 'transient'
  return
}

/** The origin line of `status`. */
function describeOrigin(lock: DaemonLock): string {
  const origin = lock.origin ?? 'unknown'
  if (origin !== 'transient' && origin !== 'auto') return origin
  const spawnedBy = lock.spawnedBy
  if (!spawnedBy) return 'transient — started on-demand by a client'
  return `transient — started on-demand by \`${spawnedBy.label}\` (pid ${spawnedBy.pid}) in ${spawnedBy.cwd}`
}

/** The `--spawned-by` JSON, when all its fields are there. */
function parseSpawnedBy(value: string): LeaseClient | undefined {
  const parsed = safeParseJSON(value, false)
  if (parsed === null || typeof parsed !== 'object') return
  const spawnedBy = parsed as Record<string, unknown>
  if (
    typeof spawnedBy.label === 'string' &&
    typeof spawnedBy.cwd === 'string' &&
    typeof spawnedBy.pid === 'number'
  ) {
    return {
      label: spawnedBy.label,
      cwd: spawnedBy.cwd,
      pid: spawnedBy.pid,
    }
  }
  return
}

function writeOut(line: string): void {
  process.stdout.write(line + '\n')
}

function writeError(line: string): void {
  process.stderr.write(line + '\n')
}

/**
 * Warn about arguments the subcommand does not take; debug switches (and the
 * value of `--debug-file`) are ignored silently.
 */
function warnExtraArgs(args: string[], allowed: string[]): void {
  const extra: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (allowed.includes(arg)) continue
    if (
      arg === '--debug' ||
      arg === '-d' ||
      arg === '--debug-to-stderr' ||
      arg === '-d2e' ||
      arg.startsWith('--debug=') ||
      arg.startsWith('--debug-file=')
    ) {
      continue
    }
    if (arg === '--debug-file' && i + 1 < args.length) {
      i++
      continue
    }
    extra.push(arg)
  }
  if (extra.length > 0) {
    writeError(`warning: extra arguments ignored: ${extra.join(' ')}`)
  }
}

/** Give the pending analytics events up to 500ms, then exit. */
async function flushAndExit(code: number): Promise<never> {
  await Promise.race([
    Promise.all([shutdown1PEventLogging(), shutdownDatadog()]),
    sleep(500, undefined, { unref: true }),
  ]).catch(() => {})
  process.exit(code)
}

export async function daemonMain(args: string[]): Promise<void> {
  await ensureFleetGateHydrated()
  if (args.includes('--help') || args.includes('-h')) {
    if (!isDaemonCliEnabled()) return fleetGateRejected('daemon')
    writeOut(getDaemonUsage())
    return
  }
  const parsed = parseArgs(args)
  const { jsonPath, logPath, origin, spawnedBy, rest } = parsed
  // Without the worker registry the hub shows the status instead
  const sub =
    parsed.sub === 'hub' && !isDaemonWorkerRegistryEnabled()
      ? 'status'
      : parsed.sub
  // The helper runs first: the gate below reads settings
  if (!UNGATED_SUBCOMMANDS.has(sub)) {
    const policyError = await runFastPathPolicyHelper()
    if (policyError) {
      process.stderr.write(`${policyError}\n`)
      process.exit(1)
    }
    if (!isDaemonCliEnabled()) return fleetGateRejected('daemon')
  }
  if (REGISTRY_SUBCOMMANDS.has(sub) && !isDaemonWorkerRegistryEnabled()) {
    return fleetGateRejected(`daemon ${sub}`)
  }
  initialize1PEventLogging()
  switch (sub) {
    case 'list': {
      warnExtraArgs(rest, ['--json'])
      const { handleListAllKinds } = await import('./manage.js')
      await handleListAllKinds(rest.includes('--json'), jsonPath)
      return
    }
    case 'scheduled':
    case 'assistant':
    case 'remote-control': {
      const { handleCliKind } = await import('./manage.js')
      await handleCliKind(sub, rest, jsonPath)
      return
    }
    case 'hub': {
      warnExtraArgs(rest, [])
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        writeOut('Interactive hub requires a TTY. See `claude daemon --help`.')
        return
      }
      const { renderDaemonHubStandalone } = await import(
        '../commands/daemon/daemon.js'
      )
      await renderDaemonHubStandalone()
      return process.exit(0)
    }
    case 'run': {
      if (isBackgroundAgentsDisabled()) {
        writeError('claude daemon: background agents disabled (3P/opt-out)')
        return process.exit(0)
      }
      process.title = 'claude daemon'
      // Keeps cleanup from deleting the version binary the daemon runs
      void lockCurrentVersion()
      const controller = new AbortController()
      let stopping = false
      const stop = () => {
        if (stopping) {
          writeError('forced shutdown')
          process.exit(1)
        }
        stopping = true
        controller.abort()
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
      const runOrigin = origin ?? 'foreground'
      let upgradeDetected: boolean
      let exitCode: number
      try {
        ;({ upgradeDetected, exitCode } = await runSupervisor({
          jsonPath,
          logPath,
          origin: runOrigin,
          spawnedBy,
          signal: controller.signal,
        }))
      } catch (error) {
        logError(error)
        logFeatureBad('daemon_start', 'daemon_start_crash')
        await Promise.all([
          logEventTo1PAwaitable('tengu_daemon_startup_crash', {}),
          trackDatadogEvent('tengu_daemon_startup_crash', {}),
        ])
        return flushAndExit(1)
      }
      if (upgradeDetected) {
        // launchd starts a service again; anything else restarts itself
        if (runOrigin === 'service') {
          return flushAndExit(EXIT_CODE_SERVICE_RESTART)
        }
        await restartIntoNewBinary(jsonPath, logPath, runOrigin, spawnedBy)
      }
      return flushAndExit(exitCode)
    }
    case 'install': {
      warnExtraArgs(rest, [])
      if (!isDaemonServiceInstallEnabled()) {
        writeError(
          `\`claude daemon ${sub}\` is disabled in this version — the daemon runs on demand and exits when the last client disconnects.`,
        )
        await logEventTo1PAwaitable('tengu_daemon_install', {
          ok: false,
          disabled: true,
        })
        return flushAndExit(1)
      }
      if (!isServiceInstallSupported()) {
        writeError(
          `Service install isn't available on ${process.platform} — the daemon still runs on demand when a client connects.`,
        )
        logFeatureBad(
          'daemon_service_install',
          'daemon_service_install_unsupported',
        )
        return flushAndExit(1)
      }
      if (process.env.CLAUDE_CONFIG_DIR) {
        writeError(
          'service install only supports the default config dir — the launchd/systemd unit is a per-user singleton',
        )
        logFeatureBad(
          'daemon_service_install',
          'daemon_service_install_config_dir',
        )
        return flushAndExit(1)
      }
      // Stop a detached daemon first: it holds the lock
      const stoppedPid = await stopLiveDaemon()
      if (stoppedPid !== null) {
        writeOut(`stopped detached daemon (pid ${stoppedPid})`)
      }
      const result = await installService({ jsonPath, logPath })
      if (!result.ok) {
        await logEventTo1PAwaitable('tengu_daemon_install', { ok: false })
        logFeatureBad('daemon_service_install', 'daemon_service_install_failed')
        writeError(`install failed: ${result.error}`)
        writeError(`  (service file was written to ${result.servicePath})`)
        return flushAndExit(1)
      }
      logFeatureOk('daemon_service_install')
      writeOut(`installed: ${result.servicePath}`)
      const reachable = await waitForPing(5000)
      await logEventTo1PAwaitable('tengu_daemon_install', {
        ok: true,
        reachable,
      })
      if (reachable) {
        const running = await readLiveDaemonLock().catch(() => null)
        writeOut(
          `running: pid=${running?.pid ?? '?'} origin=${running?.origin ?? '?'} (managed by ${getPlatform() === 'macos' ? 'launchd' : 'systemd'})`,
        )
      } else {
        writeError(
          'warning: service installed but daemon not reachable within 5s — check `claude daemon logs`',
        )
      }
      return flushAndExit(0)
    }
    case 'start':
    case 'restart': {
      warnExtraArgs(rest, [])
      if (!isDaemonServiceInstallEnabled()) {
        writeError(
          `\`claude daemon ${sub}\` is disabled in this version — the daemon runs on demand and exits when the last client disconnects.`,
        )
        await logEventTo1PAwaitable('tengu_daemon_install', {
          ok: false,
          disabled: true,
        })
        return flushAndExit(1)
      }
      if (!isServiceInstallSupported()) {
        writeError(
          `\`claude daemon ${sub}\` isn't available on ${process.platform} (no launchd/systemd) — the daemon runs on demand instead.`,
        )
        process.exit(1)
      }
      if (process.env.CLAUDE_CONFIG_DIR) {
        writeError(
          'the launchd/systemd unit is a per-user singleton for the default config dir',
        )
        process.exit(1)
      }
      if (!(await isServiceInstalled())) {
        writeError('service not installed — run `claude daemon install` first')
        process.exit(1)
      }
      // A service file that names a removed binary is written again
      if (await isServiceExecutableMissing()) {
        writeOut('service binary missing — regenerating service file')
        const stoppedPid = await stopLiveDaemon()
        if (stoppedPid !== null) {
          writeOut(`stopped detached daemon (pid ${stoppedPid})`)
        }
        const result = await installService({ jsonPath, logPath })
        await logEventTo1PAwaitable('tengu_daemon_control', {
          op_start: sub === 'start',
          op_restart: sub === 'restart',
          ok: result.ok,
          regenerated: true,
        })
        if (result.ok) {
          writeOut(sub === 'start' ? 'started' : 'restarted')
        } else {
          writeError(`regenerate failed: ${result.error}`)
        }
        return flushAndExit(result.ok ? 0 : 1)
      }
      const result = await (sub === 'start'
        ? startService()
        : restartService())
      await logEventTo1PAwaitable('tengu_daemon_control', {
        op_start: sub === 'start',
        op_restart: sub === 'restart',
        ok: result.ok,
      })
      if (result.ok) {
        writeOut(sub === 'start' ? 'started' : 'restarted')
      } else {
        writeError(`${sub} failed: ${result.error}`)
      }
      return flushAndExit(result.ok ? 0 : 1)
    }
    case 'uninstall': {
      warnExtraArgs(rest, [])
      const result = await uninstallService()
      await logEventTo1PAwaitable('tengu_daemon_control', {
        op_uninstall: true,
        ok: result.ok,
      })
      if (result.ok) {
        logFeatureOk('daemon_service_uninstall')
        writeOut('uninstalled')
      } else {
        logFeatureBad(
          'daemon_service_uninstall',
          'daemon_service_uninstall_failed',
        )
        writeError(`uninstall failed: ${result.error}`)
      }
      return flushAndExit(result.ok ? 0 : 1)
    }
    case 'stop': {
      const keepWorkers = rest.includes('--keep-workers')
      warnExtraArgs(rest, ['--keep-workers', '--any'])
      const stoppedMessage = (terminated: number) =>
        keepWorkers || terminated === 0
          ? 'stopped'
          : `stopped (terminated ${terminated} ${plural(terminated, 'background session')})`
      const finish = async (ok: boolean, reaped: number) => {
        if (ok) {
          logFeatureOk('daemon_stop')
        } else {
          logFeatureBad('daemon_stop', 'daemon_stop_failed')
        }
        await logEventTo1PAwaitable('tengu_daemon_control', {
          op_stop: true,
          ok,
          reaped,
        })
        return flushAndExit(ok ? 0 : 1)
      }
      const installed = await isServiceInstalled()
      const running = await readLiveDaemonLock()
      if (!installed && running && !rest.includes('--any')) {
        writeError(
          `no background service is installed, but a daemon is running (pid=${running.pid}, origin=${running.origin ?? 'unknown'}). Run \`claude daemon stop --any\` to stop it.`,
        )
        return flushAndExit(1)
      }
      const response = await sendControlRequest({
        proto: DAEMON_PROTOCOL_VERSION,
        op: 'shutdown',
        reapWorkers: !keepWorkers,
      })
      if (response.ok && response.op === 'shutdown') {
        // Also the PTY hosts the supervisor had no worker for
        const swept = keepWorkers
          ? 0
          : (await reapBackgroundSessions()).reaped
        const terminated = Math.max(response.reaped, swept)
        if (installed) {
          const result = await stopService()
          if (!result.ok) {
            writeError(`stop failed: ${result.error}`)
            return finish(false, terminated)
          }
        }
        writeOut(stoppedMessage(terminated))
        if (!installed) {
          writeOut(
            'note: the next `claude agents` or `claude --bg` will start a new one',
          )
        }
        return finish(true, terminated)
      }
      // No answer on the control socket: stop the service, or signal the holder
      // of the lock
      let signalled = false
      if (installed) {
        const result = await stopService()
        if (!result.ok) {
          writeError(`stop failed: ${result.error}`)
          return finish(false, 0)
        }
        signalled = true
      } else if (running && getPlatform() !== 'windows') {
        try {
          process.kill(running.pid, 'SIGTERM')
          signalled = true
        } catch (error) {
          if (getErrnoCode(error) === 'ESRCH') {
            signalled = true
          } else {
            const hint =
              getErrnoCode(error) === 'EPERM'
                ? ' (running as another user — try with elevated privileges)'
                : ''
            writeError(
              `could not stop daemon (pid=${running.pid}): ${errorMessage(error)}${hint}`,
            )
            return finish(false, 0)
          }
        }
      }
      const reaped = keepWorkers ? 0 : (await reapBackgroundSessions()).reaped
      if (running && !signalled && getPlatform() === 'windows') {
        writeError(
          (reaped > 0 ? `terminated ${reaped} background session(s); ` : '') +
            `supervisor (pid=${running.pid}) is still running — stop it with ` +
            `\`taskkill /PID ${running.pid}\` or close the terminal it was started in.`,
        )
        return finish(false, reaped)
      }
      if (!signalled && !running && reaped === 0) {
        writeOut('no daemon running')
      } else {
        writeOut(stoppedMessage(reaped))
        if (!installed && running) {
          writeOut(
            'note: the next `claude agents` or `claude --bg` will start a new one',
          )
        }
      }
      return finish(true, reaped)
    }
    case 'status': {
      warnExtraArgs(rest, [])
      const lock = await readLiveDaemonLock()
      if (!lock) {
        writeOut('not running')
        const { getBgDaemonStatus, formatBgDaemonStatus } = await import(
          './status.js'
        )
        writeOut(formatBgDaemonStatus(await getBgDaemonStatus()))
        process.exit(1)
      }
      const uptime = Math.floor((Date.now() - lock.startedAt!) / 1000)
      writeOut(`pid:     ${lock.pid}`)
      writeOut(`version: ${lock.version}`)
      writeOut(`uptime:  ${uptime}s`)
      writeOut(`origin:  ${describeOrigin(lock)}`)
      writeOut(`config:  ${lock.jsonPath}`)
      writeOut(`log:     ${lock.logPath}`)
      const { getBgDaemonStatus, formatBgDaemonStatus } = await import(
        './status.js'
      )
      const bgStatus = await getBgDaemonStatus()
      writeOut(formatBgDaemonStatus(bgStatus))
      const lockOrigin = lock.origin
      if (lockOrigin === 'transient' || lockOrigin === 'auto') {
        writeOut('')
        const liveWorkers = bgStatus.workersLive ?? 0
        const clients = bgStatus.leaseClients
        if (liveWorkers > 0 || clients.length > 0) {
          writeOut('holding this daemon open:')
          if (liveWorkers > 0) {
            writeOut(
              `  ${liveWorkers} ${plural(liveWorkers, 'bg worker')} running (daemon waits for them to settle)`,
            )
          }
          for (const client of clients) {
            writeOut(
              `  \`${client.label}\` (pid ${client.pid}) in ${client.cwd}`,
            )
          }
          writeOut('')
          writeOut(
            'to let it idle-exit: wait for (or cancel) bg workers and close any `claude agents`',
          )
        } else if (bgStatus.workersLive === 0) {
          writeOut('nothing holding this daemon open — will idle-exit shortly')
        }
      }
      if (lock.version !== MACRO.VERSION) {
        writeOut('')
        writeOut(
          `warning: running daemon is ${lock.version}, but this claude is ${MACRO.VERSION}`,
        )
        const command = (await isServiceInstalled())
          ? 'claude daemon stop'
          : 'claude daemon stop --any'
        writeOut(`  run \`${command}\` to pick up the new version`)
      }
      return process.exit(0)
    }
    case 'logs':
    case 'log': {
      warnExtraArgs(rest, [])
      await tailLog(logPath)
      return
    }
    default:
      writeError(`unknown subcommand: ${sub}`)
      writeError('')
      writeError(getDaemonUsage())
      process.exit(1)
  }
}

/** Start the new binary detached with the same config, log and origin. */
async function restartIntoNewBinary(
  jsonPath: string,
  logPath: string,
  origin: DaemonOrigin,
  spawnedBy: LeaseClient | undefined,
): Promise<void> {
  const error = await spawnDaemon([
    'daemon',
    'run',
    '--json-path',
    jsonPath,
    '--log-file',
    logPath,
    '--origin',
    origin,
    ...(spawnedBy ? ['--spawned-by', jsonStringify(spawnedBy)] : []),
  ])
  if (error) {
    logError(`daemon: upgrade self-respawn failed: ${errorMessage(error)}`)
    await logEventTo1PAwaitable('tengu_bg_daemon_spawn_failed', {
      respawn: true,
      errno_enoent: getErrnoCode(error) === 'ENOENT',
      errno_eacces: getErrnoCode(error) === 'EACCES',
    })
  }
}

/** Follow the daemon log until interrupted. */
export async function tailLog(logPath: string): Promise<void> {
  {
    const tail = spawn('tail', ['-f', logPath], { stdio: 'inherit' })
    await new Promise<void>(resolve => {
      tail.on('exit', code => {
        if (code) process.exitCode = code
        resolve()
      })
      tail.on('error', error => {
        writeError(`tail failed: ${error.message}`)
        process.exit(1)
      })
    })
    return
  }
  // Not reached: polls the file itself instead of running tail
  let handle: FileHandle
  try {
    handle = await open(logPath, 'r')
  } catch (error) {
    writeError(`cannot open ${logPath}: ${errorMessage(error)}`)
    process.exit(1)
  }
  let offset = (await handle.stat()).size
  const buffer = Buffer.alloc(65536)
  let stopped = false
  process.on('SIGINT', () => {
    stopped = true
  })
  while (!stopped) {
    // Start over when the log was rotated
    const size = (await handle.stat()).size
    if (size < offset) offset = 0
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    if (bytesRead > 0) {
      process.stdout.write(buffer.subarray(0, bytesRead))
      offset += bytesRead
    } else {
      await sleep(500)
    }
  }
  await handle.close()
}
