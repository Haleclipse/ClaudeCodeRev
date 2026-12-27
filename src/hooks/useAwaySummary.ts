import { feature } from 'bun:bundle'
import { unlink } from 'fs/promises'
import { join } from 'path'
import { type RefObject, useEffect, useRef } from 'react'
import { getLastMainThreadCacheTtlMs } from '../bootstrap/state.js'
import { getInputValue } from '../components/PromptInput/promptInputValueStore.js'
import {
  getTerminalFocusState,
  subscribeTerminalFocus,
} from '../ink/terminal-focus-state.js'
import { useClock } from '../ink.js'
import { RECAP_TRIGGER_FILE } from '../jobs/record.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { logEvent } from '../services/analytics/index.js'
import { generateAwaySummary } from '../services/awaySummary.js'
import { currentLimits } from '../services/claudeAiLimits.js'
import { useAppState } from '../state/appStoreContext.js'
import type { Message } from '../types/message.js'
import { isBgSession } from '../utils/concurrentSessions.js'
import { logForDebugging } from '../utils/debug.js'
import { isFullscreenEnvEnabled } from '../utils/fullscreen.js'
import { createAwaySummaryMessage } from '../utils/messages.js'

// Default blur delay; tengu_sedge_lantern_config.delayMs overrides it (min 30s).
const DEFAULT_BLUR_DELAY_MS = 3 * 60_000
// A focus return after at least this long blurred counts as a return to the session.
const RETURN_TO_SESSION_MIN_BLUR_MS = 5 * 60_000
// How often a background session looks for the recap trigger file.
const RECAP_TRIGGER_POLL_MS = 500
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

// Attaching to a background session writes the trigger file into its job
// directory; removing it succeeds once, and then a summary is generated.
async function consumeRecapTrigger(
  triggerPath: string,
  isLoadingRef: RefObject<boolean>,
  generateRef: RefObject<
    ((opts?: { force?: boolean }) => Promise<void>) | null
  >,
): Promise<void> {
  if (isLoadingRef.current) return
  try {
    await unlink(triggerPath)
  } catch {
    return
  }
  void generateRef.current?.({ force: true })
}

/**
 * Appends a "while you were away" summary message after the terminal has been
 * blurred for the recap delay. Fires only when (a) the delay (capped at 0.8×
 * the prompt-cache TTL) has passed since the last turn ended, (b) no turn in
 * progress, (c) the last turn ended no more than 0.9× the TTL ago (the TTL
 * recorded for the last main-thread request), (d) the
 * session has at least MIN_REAL_USER_TURNS real user turns and, after a
 * previous away_summary, at least MIN_REAL_USER_TURNS_SINCE_SUMMARY more
 * (skipped with { force: true }), (e) the latest message is not already
 * an away_summary, (f) the prompt input is empty (also skipped with
 * { force: true }), and (g) the session is not at or near the rate limit (also
 * skipped with { force: true }).
 *
 * Focus state 'unknown' (terminal doesn't support DECSET 1004) is a no-op.
 */
export function useAwaySummary(
  messages: readonly Message[],
  setMessages: SetMessages,
  isLoading: boolean,
  lastScrollAtRef: RefObject<number>,
  isSupported = true,
): void {
  const clock = useClock()
  const abortRef = useRef<AbortController | null>(null)
  const recapCountRef = useRef(0)
  const messagesRef = useRef(messages)
  const isLoadingRef = useRef(isLoading)
  const generateRef = useRef<
    ((opts?: { force?: boolean }) => Promise<void>) | null
  >(null)
  const turnEndedAtRef = useRef<number | null>(null)
  const cacheTtlMsRef = useRef<number | null>(null)
  const delayMsRef = useRef(DEFAULT_BLUR_DELAY_MS)
  const blurredAtRef = useRef<number | null>(null)
  const returnedAtRef = useRef<number | null>(null)
  const blurDurationMsRef = useRef<number | null>(null)
  const pendingReturnRef = useRef(false)
  const hadRecapRef = useRef(false)

  messagesRef.current = messages
  if (isLoadingRef.current && !isLoading) {
    turnEndedAtRef.current = Date.now()
    cacheTtlMsRef.current = getLastMainThreadCacheTtlMs()
  }
  isLoadingRef.current = isLoading

  const awaySummaryEnabled = useAppState(s => s.awaySummaryEnabled)
  const enabled = isSupported && awaySummaryEnabled
  const configuredDelayMs = getFeatureValue_CACHED_MAY_BE_STALE<{
    delayMs?: number
  }>('tengu_sedge_lantern_config', { delayMs: DEFAULT_BLUR_DELAY_MS })?.delayMs
  delayMsRef.current =
    typeof configuredDelayMs === 'number' && Number.isFinite(configuredDelayMs)
      ? Math.max(30_000, configuredDelayMs)
      : DEFAULT_BLUR_DELAY_MS

  useEffect(() => {
    if (!enabled) return

    function abortInFlight(): void {
      abortRef.current?.abort()
      abortRef.current = null
    }

    async function generate(opts?: { force?: boolean }): Promise<void> {
      const turnEndedAt = turnEndedAtRef.current
      const cacheTtlMs = cacheTtlMsRef.current
      if (turnEndedAt === null || cacheTtlMs === null) {
        logForDebugging('[awaySummary] skipped: cache age unknown')
        return
      }
      if (Date.now() - turnEndedAt > cacheTtlMs * 0.9) {
        logForDebugging('[awaySummary] skipped: cache stale')
        return
      }
      if (!opts?.force && !0 && currentLimits.status !== 'allowed') {
        logForDebugging('[awaySummary] skipped: at or near rate limit')
        return
      }
      if (!opts?.force && getInputValue() !== '') {
        logForDebugging('[awaySummary] skipped: draft input present')
        return
      }
      if (
        !opts?.force &&
        !hasEnoughUserTurnsForSummary(messagesRef.current)
      ) {
        return
      }
      if (hasSummarySinceLastUserTurn(messagesRef.current)) return
      abortInFlight()
      const controller = new AbortController()
      abortRef.current = controller
      const result = await generateAwaySummary(controller.signal)
      if (controller.signal.aborted) return
      if (result.kind !== 'ok') {
        logFeatureBad('away_summary_generate', 'generate_failed')
        return
      }
      const text = result.text
      const content =
        recapCountRef.current < 3
          ? `${text} (disable recaps in /config)`
          : text
      recapCountRef.current++
      setMessages(prev => {
        const summary = createAwaySummaryMessage(content)
        const last = prev.at(-1)
        // Keep a trailing api_metrics message last
        if (last?.type === 'system' && last.subtype === 'api_metrics') {
          return [...prev.slice(0, -1), summary, last]
        }
        return [...prev, summary]
      })
      logFeatureOk('away_summary_generate')
    }

    function onFocusChange(): void {
      const state = getTerminalFocusState()
      if (state === 'blurred') {
        blurredAtRef.current = Date.now()
        const turnEndedAt = turnEndedAtRef.current
        const cacheTtlMs = cacheTtlMsRef.current ?? 3_600_000
        if (
          turnEndedAt !== null &&
          Date.now() - turnEndedAt >=
            Math.min(delayMsRef.current, cacheTtlMs * 0.8) &&
          !isLoadingRef.current
        ) {
          void generate()
        }
      } else if (state === 'focused') {
        abortInFlight()
        if (blurredAtRef.current !== null) {
          const now = Date.now()
          const blurDurationMs = now - blurredAtRef.current
          if (blurDurationMs >= RETURN_TO_SESSION_MIN_BLUR_MS) {
            returnedAtRef.current = now
            blurDurationMsRef.current = blurDurationMs
            pendingReturnRef.current = true
            hadRecapRef.current = hasSummarySinceLastUserTurn(
              messagesRef.current,
            )
          }
          blurredAtRef.current = null
        }
      }
      // 'unknown' → no-op
    }

    const unsubscribe = subscribeTerminalFocus(onFocusChange)
    generateRef.current = generate
    // Handle the case where we're already blurred when the effect mounts
    onFocusChange()

    return () => {
      unsubscribe()
      abortInFlight()
      generateRef.current = null
      blurredAtRef.current = null
      returnedAtRef.current = null
      blurDurationMsRef.current = null
      pendingReturnRef.current = false
      hadRecapRef.current = false
    }
  }, [enabled, setMessages])

  // Turn ended → fire once the delay has passed since it ended (if still blurred)
  useEffect(() => {
    if (isLoading) return
    if (!enabled) return
    const turnEndedAt = turnEndedAtRef.current
    if (turnEndedAt === null) return
    const cacheTtlMs = cacheTtlMsRef.current ?? 3_600_000
    const delayMs = Math.min(delayMsRef.current, cacheTtlMs * 0.8)
    const remainingMs = Math.max(0, delayMs - (Date.now() - turnEndedAt))
    return clock.setTimeout(() => {
      if (getTerminalFocusState() === 'blurred' && !isLoadingRef.current) {
        void generateRef.current?.()
      }
    }, remainingMs)
  }, [isLoading, enabled, clock])

  // First real user message after returning → tengu_return_to_session
  useEffect(() => {
    if (!enabled) return
    if (!pendingReturnRef.current) return
    const last = messages.at(-1)
    if (!last || !isRealUserTurn(last)) return
    const returnedAt = returnedAtRef.current
    if (returnedAt === null) return
    logEvent('tengu_return_to_session', {
      msSinceFocus: Date.now() - returnedAt,
      blurDurationMs: blurDurationMsRef.current ?? 0,
      hadRecap: hadRecapRef.current,
      scrolledBeforeSubmit: lastScrollAtRef.current > returnedAt,
      isFullscreen: isFullscreenEnvEnabled(),
    })
    pendingReturnRef.current = false
    returnedAtRef.current = null
    blurredAtRef.current = null
    blurDurationMsRef.current = null
    hadRecapRef.current = false
  }, [messages, enabled])

  // Background sessions: recap when someone attaches
  useEffect(() => {
    if (feature('AWAY_SUMMARY')) {
      if (!enabled) return
      if (!isBgSession()) return
      const jobDir = process.env.CLAUDE_JOB_DIR
      if (!jobDir) return
      const triggerPath = join(jobDir, RECAP_TRIGGER_FILE)
      let cancel = clock.setTimeout(function poll() {
        try {
          consumeRecapTrigger(triggerPath, isLoadingRef, generateRef)
        } finally {
          cancel = clock.setTimeout(poll, RECAP_TRIGGER_POLL_MS)
        }
      }, RECAP_TRIGGER_POLL_MS)
      return () => cancel()
    }
  }, [enabled, clock])
}
