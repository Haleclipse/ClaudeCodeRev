// `claude daemon [subcommand]`.

/* eslint-disable custom-rules/no-process-exit */

import { spawn } from 'child_process'
import { type FileHandle, open, readFile } from 'fs/promises'
import {
  fleetGateRejected,
  isDaemonCliEnabled,
  isDaemonServiceInstallEnabled,
  isDaemonWorkerRegistryEnabled,
} from '../cli/fleetGate.js'
import {
  initialize1PEventLogging,
  logEventTo1PAwaitable,
  shutdown1PEventLogging,
} from '../services/analytics/firstPartyEventLogger.js'
import { logEvent } from '../services/analytics/index.js'
import { errorMessage, getErrnoCode } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { getPlatform } from '../utils/platform.js'
import { getRelaunchCommand } from '../utils/relaunchCommand.js'
import { sleep } from '../utils/sleep.js'
import { daemonSpawnEnv } from './onDemand.js'
import { readLiveDaemonLock } from './daemonLock.js'
import { getDaemonConfigPath, getDaemonLogPath } from './files.js'
import {
  getServiceFilePath,
  installService,
  isServiceInstalled,
  isServiceInstallSupported,
  SERVICE_MARKER,
  stopService,
  uninstallService,
} from './launchd.js'
import { type DaemonOrigin, runSupervisor } from './supervisor.js'

const USAGE_LIFECYCLE = `Usage: claude daemon [subcommand] [options]

Service lifecycle:
  run [json-path]   Run the supervisor in the foreground (default when piped)
  status            Show daemon pid, version, uptime
  log               Tail the daemon log (Ctrl-C to stop)
  uninstall         Remove the background service (launchctl/systemd)
  stop [--any]      Stop the background service (--any: also stop a transient daemon)
`

const USAGE_INSTALL = `  install, i        Install as a launchctl/systemd service (persists across reboot)
`

const USAGE_INSTALL_DISABLED = `
  Service install is disabled in this version — the daemon runs on demand
  and exits when the last client disconnects.
`

const USAGE_LISTING = `
Listing:
  list [--json]                             Flat list across all kinds
  scheduled [--json]                        List scheduled tasks
  assistant [--json]                        List assistants
  remote-control [--json]                   List remote-control servers

Mutation (require the service to be installed):
  scheduled -a --cron "<expr>" --prompt "<text>" [--dir <path>]
            [--permission-mode <mode>] [--model <id>] [--id <task-id>]
  scheduled -r <task-id>
  assistant -a [--dir <path>] [--name <n>] [--model <id>]
            [--permission-mode <mode>]
  assistant -r <name-or-dir>
  remote-control -a [--dir <path>] [--name <n>]
                 [--spawn-mode same-dir|worktree]
  remote-control -r <name-or-dir>
`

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

/** The help text: lifecycle, install, listing and mutation, options. */
function getDaemonUsage(): string {
  return (
    USAGE_LIFECYCLE +
    (isDaemonServiceInstallEnabled() ? USAGE_INSTALL : USAGE_INSTALL_DISABLED) +
    (isDaemonWorkerRegistryEnabled() ? USAGE_LISTING : '') +
    USAGE_OPTIONS
  )
}

export function parseArgs(args: string[]) {
  let jsonPath = getDaemonConfigPath()
  let explicitJsonPath = false
  let logPath = getDaemonLogPath()
  let origin: DaemonOrigin | undefined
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
    }
  }
  const remaining: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (!consumed.has(i)) remaining.push(args[i]!)
  }
  const subcommands = new Set([
    'run',
    'install',
    'i',
    'uninstall',
    'start',
    'stop',
    'restart',
    'status',
    'log',
    'logs',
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
    return { sub: defaultSub, jsonPath, logPath, origin, rest: remaining }
  }
  const word = remaining[index]!
  if (!subcommands.has(word)) {
    // Not a path: an unknown subcommand
    if (!/[./\\~]/.test(word)) {
      return { sub: word, jsonPath, logPath, origin, rest: [] as string[] }
    }
    // A path is the config: `daemon <json-path>` runs it
    return {
      sub: 'run',
      jsonPath: explicitJsonPath ? jsonPath : word,
      logPath,
      origin,
      rest: [] as string[],
    }
  }
  const rest = [...remaining.slice(0, index), ...remaining.slice(index + 1)]
  const sub: string = word
  if (sub === 'run' && !explicitJsonPath) {
    const path = rest.find(arg => !arg.startsWith('-'))
    if (path) jsonPath = path
  }
  return { sub, jsonPath, logPath, origin, rest }
}

function parseOrigin(value: string): DaemonOrigin | undefined {
  return value === 'service' ||
    value === 'cli' ||
    value === 'auto' ||
    value === 'foreground'
    ? value
    : undefined
}

function writeOut(line: string): void {
  process.stdout.write(line + '\n')
}

function writeError(line: string): void {
  process.stderr.write(line + '\n')
}

/** Give the pending analytics events up to 500ms, then exit. */
async function flushAndExit(code: number): Promise<never> {
  await Promise.race([
    shutdown1PEventLogging(),
    sleep(500, undefined, { unref: true }),
  ]).catch(() => {})
  process.exit(code)
}

export async function daemonMain(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    if (!isDaemonCliEnabled()) return fleetGateRejected('daemon')
    writeOut(getDaemonUsage())
    return
  }
  const parsed = parseArgs(args)
  const { jsonPath, logPath, origin, rest } = parsed
  // Without the worker registry the hub shows the status instead
  const sub =
    parsed.sub === 'hub' && !isDaemonWorkerRegistryEnabled()
      ? 'status'
      : parsed.sub
  if (sub !== 'run' && !isDaemonCliEnabled()) {
    return fleetGateRejected('daemon')
  }
  if (REGISTRY_SUBCOMMANDS.has(sub) && !isDaemonWorkerRegistryEnabled()) {
    return fleetGateRejected(`daemon ${sub}`)
  }
  initialize1PEventLogging()
  switch (sub) {
    case 'list': {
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
      process.title = 'claude daemon'
      await uninstallUnmarkedService()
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
      try {
        ;({ upgradeDetected } = await runSupervisor({
          jsonPath,
          logPath,
          origin: runOrigin,
          signal: controller.signal,
        }))
      } catch (error) {
        logError(error)
        await logEventTo1PAwaitable('tengu_daemon_startup_crash', {})
        return flushAndExit(1)
      }
      // Without a service manager to restart it, start the new binary here
      if (upgradeDetected && !(await serviceRestartsDaemon())) {
        restartIntoNewBinary(jsonPath, logPath, runOrigin)
      }
      return process.exit(0)
    }
    case 'install':
    case 'i': {
      if (!isDaemonServiceInstallEnabled()) {
        writeError(
          `\`claude daemon ${sub}\` is disabled in this version — the daemon runs on demand and exits when the last client disconnects.`,
        )
        logEvent('tengu_daemon_install', { ok: false, disabled: true })
        process.exit(1)
      }
      if (!isServiceInstallSupported()) {
        writeError(`service install not supported on ${process.platform}`)
        process.exit(1)
      }
      if (process.env.CLAUDE_CONFIG_DIR) {
        writeError(
          'service install only supports the default config dir — the launchd/systemd unit is a per-user singleton',
        )
        process.exit(1)
      }
      // Stop a detached daemon first: it holds the lock
      const detached = await readLiveDaemonLock().catch(() => null)
      if (detached) {
        writeOut(`stopping detached daemon (pid ${detached.pid})`)
        try {
          process.kill(detached.pid, 'SIGTERM')
        } catch {}
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
          try {
            process.kill(detached.pid, 0)
          } catch {
            break
          }
          await sleep(50)
        }
      }
      const result = await installService({ jsonPath, logPath })
      logEvent('tengu_daemon_install', { ok: result.ok })
      if (result.ok) {
        writeOut(`installed: ${result.servicePath}`)
      } else {
        writeError(`install failed: ${result.error}`)
        writeError(`  (service file was written to ${result.servicePath})`)
        process.exit(1)
      }
      return
    }
    case 'start':
    case 'restart':
      writeError(
        `\`claude daemon ${sub}\` is disabled in this version — the daemon runs on demand and exits when the last client disconnects.`,
      )
      await logEventTo1PAwaitable('tengu_daemon_install', {
        ok: false,
        disabled: true,
      })
      return flushAndExit(1)
    case 'uninstall': {
      const result = await uninstallService()
      await logEventTo1PAwaitable('tengu_daemon_control', {
        op_uninstall: true,
        ok: result.ok,
      })
      if (result.ok) {
        writeOut('uninstalled')
      } else {
        writeError(`uninstall failed: ${result.error}`)
      }
      return flushAndExit(result.ok ? 0 : 1)
    }
    case 'stop': {
      if (!(await isServiceInstalled())) {
        const running = await readLiveDaemonLock()
        if (!running) {
          writeOut('no daemon running')
          return
        }
        if (!rest.includes('--any')) {
          writeError(
            `no background service is installed, but a daemon is running (pid=${running.pid}, origin=${running.origin ?? 'unknown'}). Run \`claude daemon stop --any\` to stop it.`,
          )
          process.exit(1)
        }
        if (getPlatform() === 'windows') {
          writeError(
            `daemon running (pid=${running.pid}) but Windows has no graceful ` +
              `signal — stop it with \`taskkill /PID ${running.pid}\` or close the terminal it was started in.`,
          )
          process.exit(1)
        }
        try {
          process.kill(running.pid, 'SIGTERM')
        } catch (error) {
          if (getErrnoCode(error) !== 'ESRCH') {
            const hint =
              getErrnoCode(error) === 'EPERM'
                ? ' (running as another user — try with elevated privileges)'
                : ''
            writeError(
              `could not stop daemon (pid=${running.pid}): ${errorMessage(error)}${hint}`,
            )
            process.exit(1)
          }
        }
        writeOut(`stopped (pid=${running.pid})`)
        writeOut(
          'note: the next `claude agents` or `claude --bg` will start a new one',
        )
        await logEventTo1PAwaitable('tengu_daemon_control', {
          op_start: false,
          op_stop: true,
          op_restart: false,
          ok: true,
        })
        return flushAndExit(0)
      }
      const result = await stopService()
      await logEventTo1PAwaitable('tengu_daemon_control', {
        op_stop: true,
        ok: result.ok,
      })
      if (result.ok) {
        writeOut('stopped')
      } else {
        writeError(`stop failed: ${result.error}`)
      }
      return flushAndExit(result.ok ? 0 : 1)
    }
    case 'status': {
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
      writeOut(`origin:  ${lock.origin ?? 'unknown'}`)
      writeOut(`config:  ${lock.jsonPath}`)
      writeOut(`log:     ${lock.logPath}`)
      const { getBgDaemonStatus, formatBgDaemonStatus } = await import(
        './status.js'
      )
      writeOut(formatBgDaemonStatus(await getBgDaemonStatus()))
      if (lock.version !== MACRO.VERSION) {
        writeOut('')
        writeOut(
          `warning: running daemon is ${lock.version}, but this claude is ${MACRO.VERSION}`,
        )
        writeOut('  run `claude daemon restart` to pick up the new version')
      }
      return process.exit(0)
    }
    case 'log':
    case 'logs': {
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
function restartIntoNewBinary(
  jsonPath: string,
  logPath: string,
  origin: DaemonOrigin,
): void {
  const { cmd, prefixArgs } = getRelaunchCommand()
  spawn(
    cmd,
    [
      ...prefixArgs,
      'daemon',
      'run',
      '--json-path',
      jsonPath,
      '--log-file',
      logPath,
      '--origin',
      origin,
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: daemonSpawnEnv(),
    },
  ).unref()
}

/** Whether a service manager starts the daemon again after it exits. */
async function serviceRestartsDaemon(): Promise<boolean> {
  if (process.env.CLAUDE_CONFIG_DIR) return false
  if (!isServiceInstallSupported()) return false
  if (getPlatform() === 'linux') return !!process.env.INVOCATION_ID
  return isServiceInstalled()
}

/** Uninstall a loaded service whose file does not carry the marker. */
async function uninstallUnmarkedService(): Promise<void> {
  if (process.env.CLAUDE_CONFIG_DIR || !isServiceInstallSupported()) return
  try {
    if (!(await isServiceInstalled())) return
    const serviceFile = await readFile(getServiceFilePath(), 'utf8').catch(
      () => '',
    )
    if (serviceFile.includes(SERVICE_MARKER)) return
    const result = await uninstallService()
    logEvent('tengu_daemon_auto_uninstall', { ok: result.ok })
  } catch (error) {
    logError(error)
    logEvent('tengu_daemon_auto_uninstall', { ok: false, threw: true })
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
