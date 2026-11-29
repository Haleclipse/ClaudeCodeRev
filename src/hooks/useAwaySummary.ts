import { feature } from 'bun:bundle'
import { useEffect, useRef } from 'react'
import {
  getTerminalFocusState,
  subscribeTerminalFocus,
} from '../ink/terminal-focus-state.js'
// Side-effect import; no visible usage in this build.
import '../services/sessionState/record.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { generateAwaySummary } from '../services/awaySummary.js'
import type { Message } from '../types/message.js'
// Side-effect import; no visible usage in this build.
import '../utils/concurrentSessions.js'
import { createAwaySummaryMessage } from '../utils/messages.js'

const BLUR_DELAY_MS = 5 * 60_000
// Real user turns required before the first summary, and between summaries.
const MIN_REAL_USER_TURNS = 3
const MIN_REAL_USER_TURNS_SINCE_SUMMARY = 2

type SetMessages = (updater: (prev: Message[]) => Message[]) => void

function isRealUserTurn(m: Message): boolean {
  return (
    m.type === 'user' && !m.isMeta && !m.isCompactSummary && !m.isVirtual
  )
}

// True when the latest message (ignoring api_metrics) is already an away_summary.
function hasSummarySinceLastUserTurn(messages: readonly Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.type === 'system' && m.subtype === 'api_metrics') continue
    return m.type === 'system' && m.subtype === 'away_summary'
  }
  return false
}

function hasEnoughUserTurnsForSummary(messages: readonly Message[]): boolean {
  let userTurns = 0
  let lastSummaryIndex = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (isRealUserTurn(m)) userTurns++
    if (m.type === 'system' && m.subtype === 'away_summary') {
      lastSummaryIndex = i
    }
  }
  if (userTurns < MIN_REAL_USER_TURNS) return false
  if (lastSummaryIndex === -1) return true
  let userTurnsSinceSummary = 0
  for (let i = lastSummaryIndex + 1; i < messages.length; i++) {
    if (isRealUserTurn(messages[i]!)) userTurnsSinceSummary++
  }
  return userTurnsSinceSummary >= MIN_REAL_USER_TURNS_SINCE_SUMMARY
}

/**
 * Appends a "while you were away" summary message after the terminal has been
 * blurred for 5 minutes. Fires only when (a) 5min since blur, (b) no turn in
 * progress, (c) the session has at least MIN_REAL_USER_TURNS real user turns
 * and, after a previous away_summary, at least MIN_REAL_USER_TURNS_SINCE_SUMMARY
 * more (skipped with { force: true }), and (d) the latest message is not
 * already an away_summary.
 *
 * Focus state 'unknown' (terminal doesn't support DECSET 1004) is a no-op.
 */
export function useAwaySummary(
  messages: readonly Message[],
  setMessages: SetMessages,
  isLoading: boolean,
): void {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const messagesRef = useRef(messages)
  const isLoadingRef = useRef(isLoading)
  const pendingRef = useRef(false)
  const generateRef = useRef<
    ((opts?: { force?: boolean }) => Promise<void>) | null
  >(null)

  messagesRef.current = messages
  isLoadingRef.current = isLoading

  // 3P default: false
  const gbEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_sedge_lantern',
    false,
  )

  useEffect(() => {
    if (!feature('AWAY_SUMMARY')) return
    if (!gbEnabled) return

    function clearTimer(): void {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    function abortInFlight(): void {
      abortRef.current?.abort()
      abortRef.current = null
    }

    async function generate(opts?: { force?: boolean }): Promise<void> {
      pendingRef.current = false
      if (!opts?.force && !hasEnoughUserTurnsForSummary(messagesRef.current)) {
        return
      }
      if (hasSummarySinceLastUserTurn(messagesRef.current)) return
      abortInFlight()
      const controller = new AbortController()
      abortRef.current = controller
      const text = await generateAwaySummary(controller.signal)
      if (controller.signal.aborted || text === null) return
      setMessages(prev => {
        const summary = createAwaySummaryMessage(text)
        const last = prev.at(-1)
        // Keep a trailing api_metrics message last
        if (last?.type === 'system' && last.subtype === 'api_metrics') {
          return [...prev.slice(0, -1), summary, last]
        }
        return [...prev, summary]
      })
    }

    function onBlurTimerFire(): void {
      timerRef.current = null
      if (isLoadingRef.current) {
        pendingRef.current = true
        return
      }
      void generate()
    }

    function onFocusChange(): void {
      const state = getTerminalFocusState()
      if (state === 'blurred') {
        clearTimer()
        timerRef.current = setTimeout(onBlurTimerFire, BLUR_DELAY_MS)
      } else if (state === 'focused') {
        clearTimer()
        abortInFlight()
        pendingRef.current = false
      }
      // 'unknown' → no-op
    }

    const unsubscribe = subscribeTerminalFocus(onFocusChange)
    // Handle the case where we're already blurred when the effect mounts
    onFocusChange()
    generateRef.current = generate

    return () => {
      unsubscribe()
      clearTimer()
      abortInFlight()
      generateRef.current = null
    }
  }, [gbEnabled, setMessages])

  // Timer fired mid-turn → fire when turn ends (if still blurred)
  useEffect(() => {
    if (isLoading) return
    if (!pendingRef.current) return
    if (getTerminalFocusState() !== 'blurred') return
    void generateRef.current?.()
  }, [isLoading])

  useEffect(() => {}, [gbEnabled])
}
