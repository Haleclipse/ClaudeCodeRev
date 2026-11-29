// Last content read per skill / command file path.
const contentByPath = new Map<string, string>()

/**
 * Returns the cached string instance when `content` is identical to what was
 * last read from `path`; otherwise caches `content` for `path` and returns it.
 * Repeated loads of an unchanged file thus share one string instance.
 */
export function internSkillContent(path: string, content: string): string {
  const cached = contentByPath.get(path)
  if (cached !== undefined && cached === content) return cached
  contentByPath.set(path, content)
  return content
}
