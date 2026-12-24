import { join, sep } from 'path'
import { isInBundledMode } from './bundledMode.js'
import { getUserBinDir, getXDGDataHome } from './xdg.js'

/**
 * Whether this is a bundled executable under the native install's versions
 * directory (<XDG_DATA_HOME>/claude/versions/).
 */
export function isRunningFromVersionsDir(): boolean {
  if (!isInBundledMode()) return false
  const versionsDir = join(getXDGDataHome(), 'claude', 'versions') + sep
  return process.execPath.startsWith(versionsDir)
}

/**
 * Command that re-executes this Claude Code process: the executable alone in
 * bundled mode, otherwise the runtime plus the script path.
 *
 * When the executable lives under the native install's versions directory,
 * relaunch through the launcher at <userBinDir>/claude instead, so the restart
 * runs the version the launcher currently points at. `pinToCurrentBinary`
 * keeps this executable.
 */
export function getRelaunchCommand(
  options: { pinToCurrentBinary?: boolean } = {},
): { cmd: string; prefixArgs: string[] } {
  if (!options.pinToCurrentBinary && isRunningFromVersionsDir()) {
    const launcher = process.platform === 'win32' ? 'claude.exe' : 'claude'
    return { cmd: join(getUserBinDir(), launcher), prefixArgs: [] }
  }
  if (isInBundledMode()) return { cmd: process.execPath, prefixArgs: [] }
  const script = process.argv[1]
  if (!script) return { cmd: process.execPath, prefixArgs: [] }
  return { cmd: process.execPath, prefixArgs: [script] }
}
