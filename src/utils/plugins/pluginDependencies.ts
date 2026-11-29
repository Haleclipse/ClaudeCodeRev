import { readdir } from 'fs/promises'
import { logForDebugging } from '../debug.js'
import { isFsInaccessible } from '../errors.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'

/**
 * Installs a plugin's npm dependencies after it is written to the plugin
 * cache. Runs only when the directory has a package.json and a supported
 * lockfile (bun or npm, both with --ignore-scripts); yarn / pnpm lockfiles
 * are skipped with an error message.
 */

const INSTALL_TIMEOUT_MS = 60000

// Checked in order; the first lockfile present picks the command.
const LOCKFILE_INSTALLERS: Array<{
  lockfile: string
  command: string
  args: string[]
}> = [
  {
    lockfile: 'bun.lock',
    command: 'bun',
    args: ['install', '--frozen-lockfile', '--ignore-scripts'],
  },
  {
    lockfile: 'bun.lockb',
    command: 'bun',
    args: ['install', '--frozen-lockfile', '--ignore-scripts'],
  },
  {
    lockfile: 'npm-shrinkwrap.json',
    command: 'npm',
    args: ['ci', '--ignore-scripts'],
  },
  {
    lockfile: 'package-lock.json',
    command: 'npm',
    args: ['ci', '--ignore-scripts'],
  },
]

export type PluginDependencyInstallResult = {
  ran: boolean
  error?: string
}

export async function installPluginDependencies(
  pluginDir: string,
): Promise<PluginDependencyInstallResult> {
  let entries: string[]
  try {
    entries = await readdir(pluginDir)
  } catch (error) {
    if (isFsInaccessible(error)) return { ran: false }
    throw error
  }
  const files = new Set(entries)
  if (!files.has('package.json')) return { ran: false }

  for (const installer of LOCKFILE_INSTALLERS) {
    if (!files.has(installer.lockfile)) continue
    logForDebugging(
      `Installing plugin dependencies: ${installer.command} ${installer.args.join(' ')} in ${pluginDir}`,
    )
    const result = await execFileNoThrowWithCwd(
      installer.command,
      installer.args,
      { cwd: pluginDir, timeout: INSTALL_TIMEOUT_MS },
    )
    if (result.code !== 0) {
      return {
        ran: true,
        error:
          `Plugin dependency install failed (${installer.command}): ${result.stderr || result.stdout || result.error || 'no output'}`.slice(
            0,
            500,
          ),
      }
    }
    logForDebugging(
      `Plugin dependency install succeeded (${installer.command}) in ${pluginDir}`,
    )
    return { ran: true }
  }

  if (files.has('yarn.lock') || files.has('pnpm-lock.yaml')) {
    return {
      ran: false,
      error:
        'Skipped: yarn/pnpm lockfiles are not supported (resolution-time hooks bypass --ignore-scripts). Use bun or npm.',
    }
  }
  return { ran: false }
}
