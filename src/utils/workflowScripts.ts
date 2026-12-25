import { join, sep } from 'path'
import { getSessionId } from '../bootstrap/state.js'
import { getCwd } from './cwd.js'
// Side-effect import; no visible usage.
import './debug.js'
import './errors.js'
import { getProjectDir } from './sessionStoragePortable.js'

/**
 * Returns the workflow scripts directory for the current session with trailing separator.
 * Path format: {projectDir}/{sessionId}/workflows/scripts/
 */
export function getSessionWorkflowScriptsDir(): string {
  return join(getProjectDir(getCwd()), getSessionId(), 'workflows', 'scripts') + sep
}
