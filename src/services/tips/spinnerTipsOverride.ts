/** Whether the user's spinner tips replace the built-in ones. */
export function shouldExcludeDefaultTips(
  override: Readonly<{
    excludeDefault?: boolean
    tips: readonly string[]
  }> | undefined,
): boolean {
  if (!override?.excludeDefault) return false
  return override.tips.length > 0
}
