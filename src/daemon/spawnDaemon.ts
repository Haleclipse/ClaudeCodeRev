// biome-ignore-all assist/source/organizeImports: import order follows module init order
// Starting `claude daemon run` as a process of its own. On Windows it is
// created through WMI; if that fails it is spawned directly, and the log notes
// that it will then not survive SSH or terminal close.

import { spawn } from 'child_process'
import { logEvent } from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, getErrnoCode } from '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'
import { getSecureStorage } from '../utils/secureStorage/index.js'
import { getRelaunchCommand } from '../utils/relaunchCommand.js'

type WmiSpawnResult = { ok: boolean; reason?: string; rc?: number }

/**
 * Run this CLI detached with `args`. Returns the error of a direct spawn that
 * failed, else null. A direct spawn whose launcher is missing or not
 * executable is retried with the running binary.
 */
export async function spawnDaemon(args: string[]): Promise<unknown> {
  const { cmd, prefixArgs } = getRelaunchCommand()
  const argv = [cmd, ...prefixArgs, ...args]
  const env = daemonSpawnEnv()
  if (getPlatform() === 'windows') {
    const result = await spawnViaWmi(argv, env)
    if (result.ok) return null
    logForDebugging(
      `daemon: WMI spawn failed (${result.reason}); falling back to direct spawn — daemon will not survive SSH/terminal close`,
      { level: 'warn' },
    )
    logEvent('tengu_bg_daemon_wmi_fallback', {
      timeout: result.reason === 'timeout',
      enoent: result.reason === 'enoent',
      rc: result.rc,
    })
  }
  const spawnError = await spawnDirect(argv, env),
    errno = getErrnoCode(spawnError)
  if (errno === 'ENOENT' || errno === 'EACCES') {
    const pinned = getRelaunchCommand({ pinToCurrentBinary: true })
    if (pinned.cmd !== cmd) {
      logEvent('tengu_bg_daemon_spawn_execpath_fallback', {
        errno_enoent: errno === 'ENOENT',
        errno_eacces: errno === 'EACCES',
      })
      return spawnDirect([pinned.cmd, ...pinned.prefixArgs, ...args], env)
    }
  }
  return spawnError
}

async function spawnDirect(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<unknown> {
  let spawnError: unknown = null
  try {
    const child = spawn(argv[0]!, argv.slice(1), {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    })
    child.once('error', error => {
      spawnError = error
    })
    child.unref()
  } catch (error) {
    spawnError = error
  }
  // A launch that fails (ENOENT, EACCES) is reported by the child's 'error'
  // event rather than thrown
  await new Promise(resolve => setImmediate(resolve))
  return spawnError
}

// Create the process with Win32_Process.Create, run from a PowerShell that is
// given up to 5s
function spawnViaWmi(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<WmiSpawnResult> {
  let script: string
  try {
    script = buildWmiSpawnScript(buildWindowsCommandLine(argv))
  } catch (error) {
    return Promise.resolve({ ok: false, reason: errorMessage(error) })
  }
  const encoded = Buffer.from(script, 'utf16le').toString('base64'),
    systemRoot = process.env.SYSTEMROOT || 'C:\\Windows'
  return new Promise(resolve => {
    let settled = false
    const finish = (result: WmiSpawnResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      },
      powershell = spawn(
        `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { stdio: 'ignore', windowsHide: true, env },
      )
    powershell.once('error', error =>
      finish({
        ok: false,
        reason:
          getErrnoCode(error) === 'ENOENT' ? 'enoent' : errorMessage(error),
      }),
    )
    powershell.once('exit', code => {
      if (code === 0) finish({ ok: true })
      else {
        finish({
          ok: false,
          reason: `Win32_Process.Create rc=${code}`,
          rc: code ?? undefined,
        })
      }
    })
    const timer = setTimeout(
      (done: typeof finish, child: typeof powershell) => {
        child.kill()
        done({ ok: false, reason: 'timeout' })
      },
      5000,
      finish,
      powershell,
    )
    timer.unref()
  })
}

// The new process gets the environment of this PowerShell, started with `env`
function buildWmiSpawnScript(commandLine: string): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '$e = [string[]](Get-ChildItem Env: | ForEach-Object { "$($_.Name)=$($_.Value)" })',
    '$s = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ EnvironmentVariables = $e; ShowWindow = [uint16]0; CreateFlags = [uint32]8 }',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${quotePowerShellLiteral(commandLine)}; CurrentDirectory = $env:USERPROFILE; ProcessStartupInformation = $s }`,
    'exit $r.ReturnValue',
  ].join('\n')
}

function buildWindowsCommandLine(argv: string[]): string {
  return argv.map(quoteWindowsArg).join(' ')
}

// Quoting by the rules of the Windows C runtime command line parser
function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg
  let quoted = '"',
    i = 0
  while (i < arg.length) {
    let backslashes = 0
    while (arg[i] === '\\') {
      backslashes++
      i++
    }
    if (i === arg.length) quoted += '\\'.repeat(backslashes * 2)
    else if (arg[i] === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"'
      i++
    } else {
      quoted += '\\'.repeat(backslashes) + arg[i]
      i++
    }
  }
  return quoted + '"'
}

// A single-quoted PowerShell string. Curly single quotes are refused.
function quotePowerShellLiteral(value: string): string {
  if (/[\u2018\u2019\u201A\u201B]/.test(value)) {
    throw new Error('unsupported Unicode single-quote in command line')
  }
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * Environment of a daemon started from here. Outside macOS an OAuth token from
 * the environment is dropped when the stored credentials can be refreshed.
 */
export function daemonSpawnEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, INVOCATION_ID: '' }
  if (getPlatform() !== 'macos' && process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    const hasRefreshToken = !!(
      getSecureStorage().read() as {
        claudeAiOauth?: { refreshToken?: string }
      } | null
    )?.claudeAiOauth?.refreshToken
    if (hasRefreshToken) {
      delete env.CLAUDE_CODE_OAUTH_TOKEN
      delete env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
    }
  }
  return env
}
