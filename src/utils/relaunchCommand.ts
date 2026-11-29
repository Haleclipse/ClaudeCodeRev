import { join, sep } from 'path'
import { isInBundledMode } from './bundledMode.js'
import { getUserBinDir, getXDGDataHome } from './xdg.js'

/**
 * Command that re-executes this Claude Code process: the executable alone in
 * bundled mode, otherwise the runtime plus the script path.
 *
 * In bundled mode, when the executable lives under the native install's
 * versions directory (<XDG_DATA_HOME>/claude/versions/), relaunch through the
 * launcher at <userBinDir>/claude instead, so the restart runs the version
 * the launcher currently points at.
 */
export function getRelaunchCommand(): { cmd: string; prefixArgs: string[] } {
  if (isInBundledMode()) {
    const versionsDir = join(getXDGDataHome(), 'claude', 'versions') + sep
    if (process.execPath.startsWith(versionsDir)) {
      const launcher = process.platform === 'win32' ? 'claude.exe' : 'claude'
      return { cmd: join(getUserBinDir(), launcher), prefixArgs: [] }
    }
    return { cmd: process.execPath, prefixArgs: [] }
  }
  const script = process.argv[1]
  if (!script) return { cmd: process.execPath, prefixArgs: [] }
  return { cmd: process.execPath, prefixArgs: [script] }
}
