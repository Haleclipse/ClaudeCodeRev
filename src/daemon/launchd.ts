import { access, mkdir, readFile, unlink, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { isInBundledMode } from '../utils/bundledMode.js'
import { errorMessage, isENOENT } from '../utils/errors.js'
import { execFileNoThrow } from '../utils/execFileNoThrow.js'
import { getUserBinDir } from '../utils/xdg.js'
import { escapeXml } from '../utils/xml.js'

export const SERVICE_LABEL = 'com.anthropic.claude-daemon'

export type ServiceInstallResult = {
  ok: boolean
  serviceId: string
  servicePath: string
  error?: string
}

export type ServiceControlResult = { ok: boolean; error?: string }

/** Whether the daemon can be installed as a background service here. */
export function isServiceInstallSupported(): boolean {
  return true
}

/** The executable the service starts. */
export function getServiceExecutablePath(): string {
  if (!isInBundledMode()) return process.argv[1]!
  return join(getUserBinDir(), 'claude')
}

/** A plist string value: newlines become spaces, then XML escaping. */
function escapePlistValue(value: string): string {
  return escapeXml(value.replace(/[\r\n]/g, ' '))
}

export function getServicePlistPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
}

/** The launchd domain of the current user. */
function getLaunchctlDomain(): string {
  return `gui/${process.getuid!()}`
}

/**
 * Write the LaunchAgent that runs `daemon` with the given config and log, then
 * load it. The plist is written even when loading fails.
 */
export async function installService({
  jsonPath,
  logPath,
}: {
  jsonPath: string
  logPath: string
}): Promise<ServiceInstallResult> {
  const executablePath = getServiceExecutablePath()
  const envPath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin'
  if (process.platform === 'darwin') {
    const plistPath = getServicePlistPath()
    try {
      await mkdir(join(homedir(), 'Library', 'LaunchAgents'), {
        recursive: true,
      })
      await writeFile(
        plistPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${escapePlistValue(executablePath)}</string>
    <string>daemon</string>
    <string>--json-path</string>
    <string>${escapePlistValue(jsonPath)}</string>
    <string>--log-file</string>
    <string>${escapePlistValue(logPath)}</string>
    <string>--origin</string>
    <string>service</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${escapePlistValue(envPath)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>1</integer>
  <key>StandardOutPath</key><string>${escapePlistValue(logPath)}</string>
  <key>StandardErrorPath</key><string>${escapePlistValue(logPath)}</string>
</dict></plist>
`,
        'utf8',
      )
    } catch (error) {
      return {
        ok: false,
        error: errorMessage(error),
        serviceId: SERVICE_LABEL,
        servicePath: plistPath,
      }
    }
    await execFileNoThrow('launchctl', ['unload', '-w', plistPath], {
      useCwd: false,
    })
    const { code, stderr, error } = await execFileNoThrow(
      'launchctl',
      ['load', '-w', plistPath],
      { useCwd: false },
    )
    if (code !== 0) {
      return {
        ok: false,
        error: stderr || error || 'launchctl load failed',
        serviceId: SERVICE_LABEL,
        servicePath: plistPath,
      }
    }
    return { ok: true, serviceId: SERVICE_LABEL, servicePath: plistPath }
  }
  return {
    ok: false,
    error: `service install not supported on ${process.platform}`,
    serviceId: SERVICE_LABEL,
    servicePath: '',
  }
}

/** Unload the LaunchAgent and delete its plist. */
export async function uninstallService(): Promise<ServiceControlResult> {
  if (process.platform === 'darwin') {
    const plistPath = getServicePlistPath()
    await execFileNoThrow('launchctl', ['unload', '-w', plistPath], {
      useCwd: false,
    })
    try {
      await unlink(plistPath)
    } catch (error) {
      if (!isENOENT(error)) return { ok: false, error: errorMessage(error) }
    }
    return { ok: true }
  }
  return { ok: false, error: `not supported on ${process.platform}` }
}

export async function startService(): Promise<ServiceControlResult> {
  return controlService('start')
}

export async function stopService(): Promise<ServiceControlResult> {
  return controlService('stop')
}

export async function restartService(): Promise<ServiceControlResult> {
  return controlService('restart')
}

async function controlService(
  action: 'start' | 'stop' | 'restart',
): Promise<ServiceControlResult> {
  if (process.platform === 'darwin') {
    const target = `${getLaunchctlDomain()}/${SERVICE_LABEL}`
    let args: string[]
    switch (action) {
      case 'start':
        args = ['kickstart', target]
        break
      case 'stop':
        args = ['kill', 'SIGTERM', target]
        break
      case 'restart':
        await execFileNoThrow('launchctl', ['kill', 'SIGTERM', target], {
          useCwd: false,
        })
        args = ['kickstart', target]
        break
    }
    const { code, stderr, error } = await execFileNoThrow('launchctl', args!, {
      useCwd: false,
    })
    if (code !== 0) {
      return {
        ok: false,
        error: stderr || error || `launchctl ${args![0]} failed`,
      }
    }
    return { ok: true }
  }
  return { ok: false, error: `not supported on ${process.platform}` }
}

/** Whether the plist names an executable that is no longer there. */
export async function isServiceExecutableMissing(): Promise<boolean> {
  const plistPath = getServicePlistPath()
  if (!plistPath) return false
  let plist: string
  try {
    plist = await readFile(plistPath, 'utf8')
  } catch {
    return false
  }
  const match = plist.match(
    /<key>ProgramArguments<\/key><array>\s*<string>([^<]+)</,
  )
  const executablePath = match?.[1] ?? match?.[2]
  if (!executablePath) return false
  try {
    await access(executablePath)
    return false
  } catch {
    return true
  }
}

/** Whether launchd has the service loaded. */
export async function isServiceInstalled(): Promise<boolean> {
  if (process.platform === 'darwin') {
    const { code } = await execFileNoThrow(
      'launchctl',
      ['print', `${getLaunchctlDomain()}/${SERVICE_LABEL}`],
      { useCwd: false },
    )
    return code === 0
  }
  return false
}
