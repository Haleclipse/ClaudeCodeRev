import { getInitialSettings } from '../settings/settings.js'
import {
  isBashToolEnabled,
  isPowerShellToolEnabled,
} from './shellToolUtils.js'

/**
 * Resolve the default shell for input-box `!` commands.
 *
 * Resolution order (docs/design/ps-shell-selection.md §4.2):
 *   settings.defaultShell → 'bash' when the Bash tool is available, otherwise
 *   'powershell'
 *
 * A configured shell whose tool is unavailable falls back to the other one.
 */
export function resolveDefaultShell(): 'bash' | 'powershell' {
  const defaultShell = getInitialSettings().defaultShell
  if (defaultShell === 'bash' && !isBashToolEnabled()) return 'powershell'
  if (defaultShell === 'powershell' && !isPowerShellToolEnabled()) {
    return 'bash'
  }
  return defaultShell ?? (isBashToolEnabled() ? 'bash' : 'powershell')
}
