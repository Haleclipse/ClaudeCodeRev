/**
 * React hook for AppState.classifierApprovals.
 * Split from classifierApprovals.ts so pure-state importers (permissions.ts,
 * toolExecution.ts, postCompactCleanup.ts) do not pull React into print.ts.
 */

import { useAppStateMaybeOutsideOfProvider } from '../state/appStoreContext.js'

export function useIsClassifierChecking(toolUseID: string): boolean {
  return (
    useAppStateMaybeOutsideOfProvider(s =>
      s.classifierApprovals.checking.has(toolUseID),
    ) ?? false
  )
}
