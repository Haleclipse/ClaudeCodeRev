/**
 * The terminal progress (OSC 9;4) state for the current turn. It stays
 * indeterminate for the whole turn, including between tool calls; null leaves
 * the terminal without progress.
 */
export function getTerminalProgressState({
  enabled,
  isLoading,
  hasToolsInProgress,
}: {
  enabled: boolean
  isLoading: boolean
  hasToolsInProgress: boolean
}): 'indeterminate' | 'completed' | null {
  if (!enabled) return null
  if (isLoading || hasToolsInProgress) return 'indeterminate'
  return 'completed'
}
