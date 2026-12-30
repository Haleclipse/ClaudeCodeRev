import type { BetaHeader } from '../constants/betas.js'

/**
 * Beta headers that stay on once sent: `sent` holds the ones sent at least once
 * this session, `rejected` the ones the server turned down, which are not sent
 * again.
 */
export type StickyBetas = {
  sent: Set<BetaHeader>
  rejected: Set<BetaHeader>
}

export function createStickyBetas(): StickyBetas {
  return {
    sent: new Set(),
    rejected: new Set(),
  }
}

export function markStickyBetaSent(betas: StickyBetas, beta: BetaHeader): void {
  if (!betas.rejected.has(beta)) betas.sent.add(beta)
}

export function isStickyBetaActive(
  betas: StickyBetas,
  beta: BetaHeader,
): boolean {
  return betas.sent.has(beta) && !betas.rejected.has(beta)
}

export function rejectStickyBeta(betas: StickyBetas, beta: BetaHeader): void {
  betas.sent.delete(beta)
  betas.rejected.add(beta)
}

export function isStickyBetaRejected(
  betas: StickyBetas,
  beta: BetaHeader,
): boolean {
  return betas.rejected.has(beta)
}
