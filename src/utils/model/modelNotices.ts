import { getGlobalConfig } from '../config.js'
import { getCanonicalName, parseUserSpecifiedModel } from './model.js'

// The usable entries of clientDataCache.model_notices: a non-blank model key
// with a non-empty notice string
function readModelNotices(): Record<string, string> {
  const notices = getGlobalConfig().clientDataCache?.model_notices
  if (
    typeof notices !== 'object' ||
    notices === null ||
    Array.isArray(notices)
  ) {
    return {}
  }
  const usable: Record<string, string> = {}
  for (const [key, notice] of Object.entries(notices)) {
    if (
      key.trim().length > 0 &&
      typeof notice === 'string' &&
      notice.length > 0
    ) {
      usable[key] = notice
    }
  }
  return usable
}

/**
 * The notice for a model: a key matches (ignoring case) the model string, the
 * model it resolves to or that model's canonical name, or is contained in the
 * resolved model.
 */
export function getModelNotice(model: string): string | undefined {
  const notices = readModelNotices()
  if (Object.keys(notices).length === 0) return undefined
  const requested = model.toLowerCase()
  const resolved = parseUserSpecifiedModel(model).toLowerCase()
  const canonical = getCanonicalName(resolved).toLowerCase()
  for (const [key, notice] of Object.entries(notices)) {
    const name = key.toLowerCase()
    if (
      name === requested ||
      name === resolved ||
      name === canonical ||
      resolved.includes(name)
    ) {
      return notice
    }
  }
  return undefined
}
