// `claude daemon [subcommand]`.

/* eslint-disable custom-rules/no-process-exit */

import { spawn } from 'child_process'
import { type FileHandle, open } from 'fs/promises'
import { fleetGateRejected, isDaemonCliEnabled } from '../cli/fleetGate.js'
import { initialize1PEventLogging } from '../services/analytics/firstPartyEventLogger.js'
import { logEvent } from '../services/analytics/index.js'
import { errorMessage } from '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'
import { getRelaunchCommand } from '../utils/relaunchCommand.js'
import { sleep } from '../utils/sleep.js'
import { readLiveDaemonLock } from './daemonLock.js'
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
  // Any other first word is the config path: `daemon <json-path>` runs it
  if (!subcommands.has(word)) {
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

export async function daemonMain(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    if (!isDaemonCliEnabled()) return fleetGateRejected('daemon')
    writeOut(DAEMON_USAGE)
    return
  }
  const { sub, jsonPath, logPath, origin, rest } = parseArgs(args)
  if (sub !== 'run' && !isDaemonCliEnabled()) {
    return fleetGateRejected('daemon')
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
      const { upgradeDetected } = await runSupervisor({
        jsonPath,
        logPath,
        origin: runOrigin,
        signal: controller.signal,
      })
      // Without a service manager to restart it, start the new binary here
      if (upgradeDetected && !(await serviceRestartsDaemon())) {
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
            runOrigin,
          ],
          {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env, INVOCATION_ID: '' },
          },
        ).unref()
      }
      return process.exit(0)
    }
    case 'install':
    case 'i': {
      if (!isServiceInstallSupported()) {
        writeError(`service install not supported on ${process.platform}`)
        process.exit(1)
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
    case 'uninstall': {
      const result = await uninstallService()
      logEvent('tengu_daemon_control', { op_uninstall: true, ok: result.ok })
      if (result.ok) {
        writeOut('uninstalled')
      } else {
        writeError(`uninstall failed: ${result.error}`)
        process.exit(1)
      }
      return
    }
    case 'start':
    case 'stop':
    case 'restart': {
      const installed = await isServiceInstalled()
      if (!installed) {
        writeError(
          'service not installed — run `claude daemon install` first',
        )
        process.exit(1)
      }
      if (sub !== 'stop' && (await isServiceExecutableMissing())) {
        writeOut('service binary missing — regenerating service file')
        const regenerated = await installService({ jsonPath, logPath })
        if (!regenerated.ok) {
          writeError(`regenerate failed: ${regenerated.error}`)
          process.exit(1)
        }
        writeOut(sub === 'start' ? 'started' : 'restarted')
        return
      }
      const result = await (
        sub === 'start'
          ? startService
          : sub === 'stop'
            ? stopService
            : restartService
      )()
      logEvent('tengu_daemon_control', {
        op_start: sub === 'start',
        op_stop: sub === 'stop',
        op_restart: sub === 'restart',
        ok: result.ok,
      })
      if (result.ok) {
        writeOut(
          sub === 'stop'
            ? 'stopped'
            : sub === 'start'
              ? 'started'
              : 'restarted',
        )
      } else {
        writeError(`${sub} failed: ${result.error}`)
        process.exit(1)
      }
      return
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
      return
    }
    case 'log': {
      await tailLog(logPath)
      return
    }
    default:
      writeError(`unknown subcommand: ${sub}`)
      writeError('')
      writeError(DAEMON_USAGE)
      process.exit(1)
  }
}

/** Whether a service manager starts the daemon again after it exits. */
async function serviceRestartsDaemon(): Promise<boolean> {
  if (process.env.CLAUDE_CONFIG_DIR) return false
  if (!isServiceInstallSupported()) return false
  if (getPlatform() === 'linux') return !!process.env.INVOCATION_ID
  return isServiceInstalled()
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

const DAEMON_USAGE = `Usage: claude daemon [subcommand] [options]

Service lifecycle:
  run [json-path]   Run the supervisor in the foreground (default when piped)
  install, i        Install as a background service (launchctl/systemd)
  uninstall         Remove the background service
  start             Start the installed service
  stop              Stop the installed service
  restart           Restart the installed service
  status            Show daemon pid, version, uptime
  log               Tail the daemon log (Ctrl-C to stop)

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

Options:
  --json-path <p>   Config file (default: ~/.claude/daemon.json)
  --log-file <p>    Log file (default: ~/.claude/daemon.log)
  --help, -h        Show this help
`
