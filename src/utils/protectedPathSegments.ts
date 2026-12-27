import { sep } from 'path'

// Path segments that hold git data, hooks or tool configuration
const PROTECTED_PATH_SEGMENTS = new Set([
  '.git',
  'hooks',
  '.husky',
  '.githooks',
  'node_modules',
  'head',
  'config',
  'objects',
  'refs',
  '.claude',
  'skills',
  'commands',
  'agents',
])

/** Case-insensitive substring match of the model against any of the patterns */
export function matchesAnyPattern(model: string, patterns: string[]): boolean {
  const lowerModel = model.toLowerCase()
  for (const pattern of patterns) {
    if (
      typeof pattern === 'string' &&
      pattern.length > 0 &&
      lowerModel.includes(pattern.toLowerCase())
    ) {
      return true
    }
  }
  return false
}

/**
 * Whether `path`, below `root`, has a segment in PROTECTED_PATH_SEGMENTS.
 * Segments are compared lower-cased and without a `:` stream suffix or trailing
 * dots and spaces.
 */
export function hasProtectedPathSegment(path: string, root: string): boolean {
  for (const segment of path.slice(root.length).split(sep)) {
    const lower = segment.toLowerCase()
    const name = lower.replace(/:.*$/, '').replace(/[. ]+$/, '') || lower
    if (PROTECTED_PATH_SEGMENTS.has(name)) return true
  }
  return false
}
