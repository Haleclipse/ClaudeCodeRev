/**
 * Tracks commands recently denied by the auto mode classifier.
 * Populated from useCanUseTool.ts, read from RecentDenialsTab.tsx in /permissions.
 */

import React, { createContext, useContext, useMemo, useRef } from 'react'

export type AutoModeDenial = {
  toolName: string
  /** Human-readable description of the denied command (e.g. bash command string) */
  display: string
  /** Identifies the denied input (see denialInputKey in useCanUseTool) */
  inputKey: string
  reason: string
  timestamp: number
}

type AutoModeDenials = {
  getDenials: () => readonly AutoModeDenial[]
  recordDenial: (denial: AutoModeDenial) => void
  removeDenial: (denial: AutoModeDenial) => void
}

const AutoModeDenialsContext = createContext<AutoModeDenials>({
  getDenials: () => [],
  recordDenial: () => {},
  removeDenial: () => {},
})

const MAX_DENIALS = 20

export function AutoModeDenialsProvider({
  children,
}: {
  children: React.ReactNode
}): React.ReactNode {
  const denials = useRef<readonly AutoModeDenial[]>([])
  const value = useMemo<AutoModeDenials>(
    () => ({
      getDenials: () => denials.current,
      recordDenial: denial => {
        denials.current = [denial, ...denials.current.slice(0, MAX_DENIALS - 1)]
      },
      removeDenial: denial => {
        denials.current = denials.current.filter(d => d !== denial)
      },
    }),
    [],
  )
  return (
    <AutoModeDenialsContext.Provider value={value}>
      {children}
    </AutoModeDenialsContext.Provider>
  )
}

export function useAutoModeDenials(): AutoModeDenials {
  return useContext(AutoModeDenialsContext)
}
