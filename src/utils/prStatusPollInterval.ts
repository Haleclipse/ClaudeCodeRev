/**
 * The least time between two batched PR status fetches: longer the longer the
 * user has been idle, and longer while the terminal is unfocused.
 */
export function getPrStatusPollIntervalMs(
  terminalFocused: boolean,
  idleMs: number,
): number {
  if (terminalFocused) {
    if (idleMs < 30_000) return 15_000
    if (idleMs < 300_000) return 60_000
    return 180_000
  }
  if (idleMs < 30_000) return 60_000
  if (idleMs < 600_000) return 300_000
  if (idleMs < 3_600_000) return 900_000
  return 1_800_000
}
