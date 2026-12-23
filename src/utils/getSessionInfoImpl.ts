/**
 * getSessionInfo for the Agent SDK: metadata of a single session file.
 */

import { parseSessionInfoFromLite } from './listSessionsImpl.js'
import {
  readSessionLite,
  resolveSessionFilePath,
  validateUuid,
} from './sessionStoragePortable.js'

export async function getSessionInfoImpl(
  sessionId: string,
  options: { dir?: string } = {},
) {
  const uuid = validateUuid(sessionId)
  if (!uuid) return undefined
  const resolved = await resolveSessionFilePath(uuid, options.dir)
  if (!resolved) return undefined
  const lite = await readSessionLite(resolved.filePath)
  if (!lite) return undefined
  return (
    parseSessionInfoFromLite(uuid, lite, resolved.projectPath) ?? undefined
  )
}
