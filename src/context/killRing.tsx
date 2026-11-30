import React, { createContext, useContext, useRef } from 'react'

/**
 * Kill ring for storing killed (cut) text that can be yanked (pasted) with Ctrl+Y.
 * Each store created by createKillRing() holds its own ring and yank state;
 * input fields obtain one from the kill ring context below.
 *
 * Consecutive kills accumulate in the kill ring until the user types some
 * other key. Alt+Y cycles through previous kills after a yank.
 */
const KILL_RING_MAX_SIZE = 10

export type KillRingState = {
  ring: string[]
  mode:
    | { type: 'idle' }
    | { type: 'killing' }
    | { type: 'yanked'; start: number; length: number; index: number }
}

export type KillRingAction =
  | { type: 'kill'; text: string; direction: 'prepend' | 'append' }
  | { type: 'yank'; start: number; length: number }
  | { type: 'yankPop' }
  | { type: 'updateYankLength'; length: number }
  | { type: 'interrupt' }

export type KillRingStore = {
  readonly state: KillRingState
  dispatch(action: KillRingAction): void
}

const INITIAL_STATE: KillRingState = { ring: [], mode: { type: 'idle' } }

export function killRingReducer(
  state: KillRingState,
  action: KillRingAction,
): KillRingState {
  switch (action.type) {
    case 'kill': {
      if (action.text.length === 0) return state
      return {
        ring:
          state.mode.type === 'killing' && state.ring.length > 0
            ? [
                // Accumulate with the most recent kill
                action.direction === 'prepend'
                  ? action.text + state.ring[0]
                  : state.ring[0] + action.text,
                ...state.ring.slice(1),
              ]
            : // Add new entry to front of ring
              [action.text, ...state.ring].slice(0, KILL_RING_MAX_SIZE),
        mode: { type: 'killing' },
      }
    }
    case 'yank':
      return {
        ...state,
        mode: {
          type: 'yanked',
          start: action.start,
          length: action.length,
          index: 0,
        },
      }
    case 'yankPop': {
      if (state.mode.type !== 'yanked' || state.ring.length <= 1) return state
      // Cycle to next item in kill ring
      const index = (state.mode.index + 1) % state.ring.length
      return { ...state, mode: { ...state.mode, index } }
    }
    case 'updateYankLength':
      if (state.mode.type !== 'yanked') return state
      return { ...state, mode: { ...state.mode, length: action.length } }
    case 'interrupt':
      if (state.mode.type === 'idle') return state
      return { ...state, mode: { type: 'idle' } }
  }
}

export function getLastKill(state: KillRingState): string {
  return state.ring[0] ?? ''
}

/** The next yank-pop candidate; does not change the state. */
export function peekYankPop(
  state: KillRingState,
): { text: string; start: number; length: number } | null {
  if (state.mode.type !== 'yanked' || state.ring.length <= 1) return null
  const index = (state.mode.index + 1) % state.ring.length
  const { start, length } = state.mode
  return { text: state.ring[index] ?? '', start, length }
}

export function createKillRing(): KillRingStore {
  let state = INITIAL_STATE
  return {
    get state() {
      return state
    },
    dispatch(action) {
      state = killRingReducer(state, action)
    },
  }
}

// Callers outside any KillRingProvider share this default instance.
const KillRingContext = createContext<KillRingStore>(createKillRing())

export function KillRingProvider({
  children,
}: {
  children: React.ReactNode
}): React.ReactNode {
  const ref = useRef<KillRingStore | null>(null)
  if (ref.current === null) ref.current = createKillRing()
  return (
    <KillRingContext.Provider value={ref.current}>
      {children}
    </KillRingContext.Provider>
  )
}

export function useKillRing(): KillRingStore {
  return useContext(KillRingContext)
}
