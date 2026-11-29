import React, { createContext, useContext, useRef } from 'react'
import { createKillRing, type KillRing } from '../utils/Cursor.js'

// Callers outside any KillRingProvider share this default instance.
const KillRingContext = createContext<KillRing>(createKillRing())

export function KillRingProvider({
  children,
}: {
  children: React.ReactNode
}): React.ReactNode {
  const ref = useRef<KillRing | null>(null)
  if (ref.current === null) ref.current = createKillRing()
  return (
    <KillRingContext.Provider value={ref.current}>
      {children}
    </KillRingContext.Provider>
  )
}

export function useKillRing(): KillRing {
  return useContext(KillRingContext)
}
