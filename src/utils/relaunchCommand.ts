import { isInBundledMode } from './bundledMode.js'

/**
 * Command that re-executes this Claude Code process: the executable alone in
 * bundled mode, otherwise the runtime plus the script path.
 */
export function getRelaunchCommand(): { cmd: string; prefixArgs: string[] } {
  if (isInBundledMode()) return { cmd: process.execPath, prefixArgs: [] }
  const script = process.argv[1]
  if (!script) return { cmd: process.execPath, prefixArgs: [] }
  return { cmd: process.execPath, prefixArgs: [script] }
}
