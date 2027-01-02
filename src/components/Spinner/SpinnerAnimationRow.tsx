import figures from 'figures'
import * as React from 'react'
import { useMemo, useRef } from 'react'
import { stringWidth } from '../../ink/stringWidth.js'
import {
  Box,
  Text,
  useAnimationFrame,
  useResolvedTheme,
} from '../../ink.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import type { InProcessTeammateTaskState } from '../../tasks/InProcessTeammateTask/types.js'
import { formatDuration, formatNumber } from '../../utils/format.js'
import { toInkColor } from '../../utils/ink.js'
import type { Theme } from '../../utils/theme.js'
import { Byline } from '../design-system/Byline.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { ProgressBar } from '../design-system/ProgressBar.js'
import { GlimmerMessage } from './GlimmerMessage.js'
import { SpinnerGlyph } from './SpinnerGlyph.js'
import type { SpinnerMode } from './types.js'
import { useStalledAnimation } from './useStalledAnimation.js'
import { interpolateColor, parseRGB, toRGBColor } from './utils.js'

const SEP_WIDTH = stringWidth(' · ')
const THINKING_BARE_WIDTH = stringWidth('thinking')
const SHOW_TOKENS_AFTER_MS = 16_000
// The progress line under the spinner while compacting
const COMPACT_BAR_MAX_WIDTH = 40
const COMPACT_BAR_MIN_WIDTH = 8
const COMPACT_BAR_MARGIN = 2
// Times without new tokens at which a stalled spinner is reported
const STALL_REPORT_THRESHOLDS_MS = [10_000, 45_000, 300_000]

// Thinking shimmer constants. Previously lived in a separate ThinkingShimmerText
// component with its own useAnimationFrame(50) — inlined here to reuse our
// existing 50ms clock and eliminate the redundant subscriber.
const THINKING_INACTIVE = { r: 153, g: 153, b: 153 }
const THINKING_INACTIVE_SHIMMER = { r: 185, g: 185, b: 185 }
const THINKING_DELAY_MS = 3000
const THINKING_GLOW_PERIOD_S = 2

// Turn times, tool runs aside, between which the thinking indicator turns to
// the warning color
const THINKING_AMBER_START_MS = 10_000
const THINKING_AMBER_FULL_MS = 20_000

// Elapsed times, tool runs aside, at which the thinking label moves on to the
// next wording
const THINKING_STILL_MS = 10_000
const THINKING_MORE_MS = 20_000
const THINKING_SOME_MORE_MS = 30_000
const THINKING_ALMOST_DONE_MS = 45_000

// How far a compaction is taken to be after this long: nothing reports its
// progress, so the estimate only grows with time and stops short of done
function estimateCompactPercent(elapsedMs: number): number {
  const seconds = Math.max(0, elapsedMs) / 1000,
    fraction = 1 - Math.exp(-seconds / 90)
  return Math.min(95, Math.round(fraction * 100))
}

export type SpinnerAnimationRowProps = {
  // Animation inputs
  mode: SpinnerMode
  reducedMotion: boolean
  hasActiveTools: boolean
  responseLengthRef: React.RefObject<number>

  // Message (stable within a turn)
  message: string
  messageColor: keyof Theme
  shimmerColor: keyof Theme
  overrideColor?: keyof Theme | null

  // Timer refs (stable references)
  loadingStartTimeRef: React.RefObject<number>
  totalPausedMsRef: React.RefObject<number>
  pauseStartTimeRef: React.RefObject<number | null>

  // Display flags
  spinnerSuffix?: string | null
  verbose: boolean
  columns: number

  // Teammate-derived (computed by parent from tasks)
  hasRunningTeammates: boolean
  teammateTokens: number
  foregroundedTeammate: InProcessTeammateTaskState | undefined
  /** Leader's turn has completed. Suppresses stall-red since responseLengthRef/hasActiveTools track leader state only. */
  leaderIsIdle?: boolean

  // Thinking (state owned by parent, mode-dependent)
  thinkingStatus: 'thinking' | number | null
  effortSuffix: string
  /** Compaction is in progress, which does not count as a stall. */
  isCompacting?: boolean
  compactingStartTime?: number | null
  /** Show how long the running (or just finished) tools take. */
  showToolCallTimer?: boolean
}

function getThinkingStatusText(elapsedMs: number): string {
  if (elapsedMs >= THINKING_ALMOST_DONE_MS) return 'almost done thinking'
  if (elapsedMs >= THINKING_SOME_MORE_MS) return 'thinking some more'
  if (elapsedMs >= THINKING_MORE_MS) return 'thinking more'
  if (elapsedMs >= THINKING_STILL_MS) return 'still thinking'
  return 'thinking'
}

/**
 * The 50ms-animated portion of SpinnerWithVerb. Owns useAnimationFrame(50)
 * and all values derived from the animation clock (frame, glimmer, token
 * counter animation, elapsed-time, stalled intensity, thinking shimmer).
 *
 * The parent SpinnerWithVerb is freed from the 50ms render loop and only
 * re-renders when its props/app state change (~25x/turn instead of ~383x).
 * That keeps the outer Box shells, useAppState selectors, task filtering,
 * and tip/tree subtrees out of the hot animation path.
 */
export function SpinnerAnimationRow({
  mode,
  reducedMotion,
  hasActiveTools,
  responseLengthRef,
  message,
  messageColor,
  shimmerColor,
  overrideColor,
  loadingStartTimeRef,
  totalPausedMsRef,
  pauseStartTimeRef,
  spinnerSuffix,
  verbose,
  columns,
  hasRunningTeammates,
  teammateTokens,
  foregroundedTeammate,
  leaderIsIdle = false,
  thinkingStatus,
  effortSuffix,
  isCompacting = false,
  compactingStartTime = null,
  showToolCallTimer = false,
}: SpinnerAnimationRowProps): React.ReactNode {
  const [viewportRef, time] = useAnimationFrame(reducedMotion ? null : 50)
  const theme = useResolvedTheme()

  // === Elapsed time (wall-clock, derived from refs each frame) ===
  const now = Date.now()
  const elapsedTimeMs =
    pauseStartTimeRef.current !== null
      ? pauseStartTimeRef.current -
        loadingStartTimeRef.current -
        totalPausedMsRef.current
      : now - loadingStartTimeRef.current - totalPausedMsRef.current

  // Track wall-clock turn start for teammates. While a swarm is running the
  // leader's elapsedTimeMs may jump around (new API calls reset
  // loadingStartTimeRef; pauses freeze it), so we anchor to the earliest
  // derived start seen so far. When no teammates are running this just tracks
  // derivedStart every frame, effectively resetting for the next swarm.
  const derivedStart = now - elapsedTimeMs
  const turnStartRef = useRef(derivedStart)
  if (!hasRunningTeammates || derivedStart < turnStartRef.current) {
    turnStartRef.current = derivedStart
  }

  // Tool runs of the turn: when the current or last one started and ended
  // (null while tools run) and how long all finished runs took
  const toolStartRef = useRef<number | null>(null)
  const toolEndRef = useRef<number | null>(null)
  const toolTimeMsRef = useRef(0)
  if (hasActiveTools) {
    if (toolStartRef.current === null || toolEndRef.current !== null) {
      toolStartRef.current = now
    }
    toolEndRef.current = null
  } else if (toolStartRef.current !== null && toolEndRef.current === null) {
    toolEndRef.current = now
    toolTimeMsRef.current += now - toolStartRef.current
  }
  // A thinking status after the tools drops the finished run
  if (!hasActiveTools && thinkingStatus !== null) {
    toolStartRef.current = null
    toolEndRef.current = null
  }

  // === Animation derivations from `time` ===
  const currentResponseLength = responseLengthRef.current

  // Suppress stall detection when leader is idle — responseLengthRef and
  // hasActiveTools both track leader state. When viewing an active teammate
  // while leader is idle, they'd otherwise flag a false stall after 10s.
  // Treating leaderIsIdle like hasActiveTools resets the stall timer; the
  // thinking mode and compaction are treated the same way.
  const isStallSuppressed =
    hasActiveTools || leaderIsIdle || mode === 'thinking' || isCompacting
  const { isStalled, stalledIntensity, timeSinceLastToken } =
    useStalledAnimation(
      time,
      currentResponseLength,
      isStallSuppressed,
      reducedMotion,
    )

  // Report each threshold once per stall; new tokens start over. The end of a
  // stall that was reported is logged with its longest duration.
  const reportedStallThresholdsRef = useRef(new Set<number>())
  const maxStallMsRef = useRef(0)
  if (timeSinceLastToken === 0) {
    if (reportedStallThresholdsRef.current.size > 0) {
      logEvent('tengu_spinner_stall_cleared', {
        max_stall_ms: Math.round(maxStallMsRef.current),
        mode: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        override_color: overrideColor != null,
        response_length: currentResponseLength,
        thresholds_fired: reportedStallThresholdsRef.current.size,
      })
      reportedStallThresholdsRef.current = new Set()
      maxStallMsRef.current = 0
    }
  } else {
    if (timeSinceLastToken > maxStallMsRef.current) {
      maxStallMsRef.current = timeSinceLastToken
    }
    for (const thresholdMs of STALL_REPORT_THRESHOLDS_MS) {
      if (
        timeSinceLastToken >= thresholdMs &&
        !reportedStallThresholdsRef.current.has(thresholdMs)
      ) {
        reportedStallThresholdsRef.current.add(thresholdMs)
        logEvent('tengu_spinner_stalled_ui', {
          threshold_ms: thresholdMs,
          mode: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          override_color: overrideColor != null,
          time_since_last_token_ms: Math.round(timeSinceLastToken),
          response_length: currentResponseLength,
          // detected well past the threshold
          render_loop_dark: timeSinceLastToken - thresholdMs > 5000,
        })
      }
    }
  }

  const frame = reducedMotion ? 0 : Math.floor(time / 120)

  const glimmerSpeed = mode === 'requesting' ? 50 : 200
  // message is stable within a turn; stringWidth is expensive enough (Bun native
  // call per code point) to memoize explicitly across the 50ms loop.
  const glimmerMessageWidth = useMemo(() => stringWidth(message), [message])
  const cycleLength = glimmerMessageWidth + 20
  const cyclePosition = Math.floor(time / glimmerSpeed)
  const glimmerIndex = reducedMotion
    ? -100
    : isStalled
      ? -100
      : mode === 'requesting'
        ? (cyclePosition % cycleLength) - 10
        : glimmerMessageWidth + 10 - (cyclePosition % cycleLength)

  const flashOpacity = reducedMotion
    ? 0
    : mode === 'tool-use'
      ? (Math.sin((time / 1000) * Math.PI) + 1) / 2
      : 0

  // === Token counter animation (smooth increment, driven by 50ms clock) ===
  const tokenCounterRef = useRef(currentResponseLength)
  if (reducedMotion) {
    tokenCounterRef.current = currentResponseLength
  } else {
    const gap = currentResponseLength - tokenCounterRef.current
    if (gap > 0) {
      let increment
      if (gap < 70) {
        increment = 3
      } else if (gap < 200) {
        increment = Math.max(8, Math.ceil(gap * 0.15))
      } else {
        increment = 50
      }
      tokenCounterRef.current = Math.min(
        tokenCounterRef.current + increment,
        currentResponseLength,
      )
    }
  }
  const displayedResponseLength = tokenCounterRef.current
  const leaderTokens = Math.round(displayedResponseLength / 4)

  const effectiveElapsedMs = hasRunningTeammates
    ? Math.max(elapsedTimeMs, now - turnStartRef.current)
    : elapsedTimeMs
  // The thinking indicator leaves out the time spent running tools
  const runningToolMs =
    hasActiveTools && toolStartRef.current !== null
      ? now - toolStartRef.current
      : 0
  const thinkingElapsedMs = Math.max(
    0,
    effectiveElapsedMs - toolTimeMsRef.current - runningToolMs,
  )

  // === Thinking amber: the longer the turn (tool runs aside), the closer to
  // the warning color ===
  const targetThinkingIntensity =
    thinkingStatus === 'thinking'
      ? Math.min(
          Math.max(
            (thinkingElapsedMs - THINKING_AMBER_START_MS) /
              (THINKING_AMBER_FULL_MS - THINKING_AMBER_START_MS),
            0,
          ),
          1,
        )
      : 0
  // Eased toward the target in 50ms steps; reset once thinking is over
  const thinkingIntensityRef = useRef(0)
  const thinkingStepTimeRef = useRef(time)
  if (thinkingStatus !== 'thinking') {
    thinkingIntensityRef.current = 0
    thinkingStepTimeRef.current = time
  } else if (
    !reducedMotion &&
    (targetThinkingIntensity > 0 || thinkingIntensityRef.current > 0)
  ) {
    const sinceStep = time - thinkingStepTimeRef.current
    if (sinceStep >= 50) {
      const steps = Math.floor(sinceStep / 50)
      let intensity = thinkingIntensityRef.current
      for (let i = 0; i < steps; i++) {
        const gap = targetThinkingIntensity - intensity
        if (Math.abs(gap) < 0.01) {
          intensity = targetThinkingIntensity
          break
        }
        intensity += gap * 0.1
      }
      thinkingIntensityRef.current = intensity
      thinkingStepTimeRef.current = time
    }
  } else {
    thinkingIntensityRef.current = targetThinkingIntensity
    thinkingStepTimeRef.current = time
  }
  const thinkingIntensity = reducedMotion
    ? targetThinkingIntensity
    : thinkingIntensityRef.current

  const timerText = formatDuration(effectiveElapsedMs)
  const timerWidth = stringWidth(timerText)

  // === Token count (leader + teammates, or foregrounded teammate) ===
  const totalTokens =
    foregroundedTeammate && !foregroundedTeammate.isIdle
      ? (foregroundedTeammate.progress?.tokenCount ?? 0)
      : leaderTokens + teammateTokens
  const tokenCount = formatNumber(totalTokens)
  const tokensText = hasRunningTeammates
    ? `${tokenCount} tokens`
    : `${figures.arrowDown} ${tokenCount} tokens`
  const tokensWidth = stringWidth(tokensText)

  // === Tool timer, shown in place of the thinking text ===
  const showToolTimer =
    showToolCallTimer &&
    toolStartRef.current !== null &&
    (hasActiveTools || (toolEndRef.current !== null && thinkingStatus === null))
  const toolTimerText = showToolTimer
    ? formatDuration(
        Math.max(
          1000,
          (hasActiveTools ? now : (toolEndRef.current ?? now)) -
            toolStartRef.current!,
        ),
      )
    : null

  // === Thinking text (may shrink to fit) ===
  const thinkingLabel = getThinkingStatusText(thinkingElapsedMs)
  let thinkingText = showToolTimer
    ? `${hasActiveTools ? 'running' : 'ran'} tool for ${toolTimerText}`
    : thinkingStatus === 'thinking'
      ? `${thinkingLabel}${effortSuffix}`
      : typeof thinkingStatus === 'number'
        ? `thought for ${Math.max(1, Math.round(thinkingStatus / 1000))}s`
        : null
  let thinkingWidthValue = thinkingText ? stringWidth(thinkingText) : 0

  // === Compaction progress ===
  // The percentage never goes back while one compaction runs
  const compactPercentRef = useRef(0)
  const compactPercent =
    isCompacting && compactingStartTime !== null
      ? Math.max(
          compactPercentRef.current,
          estimateCompactPercent(now - compactingStartTime),
        )
      : null
  compactPercentRef.current = compactPercent ?? 0
  const compactPercentText =
    compactPercent !== null ? `${compactPercent}%` : null
  const compactBarWidth = Math.min(
    COMPACT_BAR_MAX_WIDTH,
    columns - COMPACT_BAR_MARGIN - 6,
  )
  const showCompactBar =
    compactPercent !== null && compactBarWidth >= COMPACT_BAR_MIN_WIDTH

  // === Progressive width gating ===
  const messageWidth = glimmerMessageWidth + 2
  const sep = SEP_WIDTH

  const wantsThinking = thinkingText !== null
  const wantsTimerAndTokens =
    verbose ||
    hasRunningTeammates ||
    wantsThinking ||
    totalTokens > 0 ||
    effectiveElapsedMs > SHOW_TOKENS_AFTER_MS

  const availableSpace = columns - messageWidth - 5

  let showThinking = wantsThinking && availableSpace > thinkingWidthValue
  if (
    !showThinking &&
    wantsThinking &&
    !showToolTimer &&
    thinkingStatus === 'thinking' &&
    (effortSuffix || thinkingLabel !== 'thinking')
  ) {
    if (availableSpace > THINKING_BARE_WIDTH) {
      thinkingText = 'thinking'
      thinkingWidthValue = THINKING_BARE_WIDTH
      showThinking = true
    }
  }
  const usedAfterThinking = showThinking ? thinkingWidthValue + sep : 0

  const showTimer =
    wantsTimerAndTokens && availableSpace > usedAfterThinking + timerWidth
  const usedAfterTimer = usedAfterThinking + (showTimer ? timerWidth + sep : 0)

  const showTokens =
    wantsTimerAndTokens &&
    totalTokens > 0 &&
    availableSpace > usedAfterTimer + tokensWidth


  const thinkingOnly =
    showThinking &&
    !showToolTimer &&
    thinkingStatus === 'thinking' &&
    !spinnerSuffix &&
    !showTimer &&
    !showTokens &&
    true

  // === Thinking shimmer color (formerly ThinkingShimmerText's own timer) ===
  // Same sine-wave opacity, but derived from our shared `time` instead of a
  // second useAnimationFrame(50) subscription.
  const thinkingElapsedSec = (time - THINKING_DELAY_MS) / 1000
  const thinkingOpacity =
    time < THINKING_DELAY_MS
      ? 0
      : (Math.sin((thinkingElapsedSec * Math.PI * 2) / THINKING_GLOW_PERIOD_S) +
          1) /
        2
  const shimmerRGB = interpolateColor(
    THINKING_INACTIVE,
    THINKING_INACTIVE_SHIMMER,
    thinkingOpacity,
  )
  const warningRGB =
    thinkingIntensity > 0 ? parseRGB(theme.warning) : null
  const thinkingShimmerColor = toRGBColor(
    warningRGB
      ? interpolateColor(shimmerRGB, warningRGB, thinkingIntensity)
      : shimmerRGB,
  )
  // Themes without RGB colors switch to the warning color past halfway
  const ansiThinkingColor =
    !warningRGB && thinkingIntensity > 0.5 ? 'warning' : undefined
  const amberColor =
    !showToolTimer && thinkingIntensity > 0 ? 'warning' : undefined

  // === Build status parts ===
  const parts = [
    ...(spinnerSuffix
      ? [
          <Text dimColor key="suffix">
            {spinnerSuffix}
          </Text>,
        ]
      : []),
    ...(showTimer
      ? [
          <Text dimColor key="elapsedTime">
            {timerText}
          </Text>,
        ]
      : []),
    ...(showTokens
      ? [
          <Box flexDirection="row" key="tokens">
            {!hasRunningTeammates && <SpinnerModeGlyph mode={mode} />}
            <Text dimColor>{tokenCount} tokens</Text>
          </Box>,
        ]
      : []),
    ...(showThinking && thinkingText
      ? [
          !showToolTimer && thinkingStatus === 'thinking' && !reducedMotion ? (
            <Text key="thinking" color={ansiThinkingColor ?? thinkingShimmerColor}>
              {thinkingOnly ? `(${thinkingText})` : thinkingText}
            </Text>
          ) : (
            <Text dimColor={!amberColor} color={amberColor} key="thinking">
              {thinkingText}
            </Text>
          ),
        ]
      : []),
  ]

  const status =
    foregroundedTeammate && !foregroundedTeammate.isIdle ? (
      <>
        <Text dimColor>
          (
          <KeyboardShortcutHint
            chord="escape"
            action="interrupt"
            format={{ keyCase: 'lower' }}
          />{' '}
        </Text>
        <Text color={toInkColor(foregroundedTeammate.identity.color)}>
          {foregroundedTeammate.identity.agentName}
        </Text>
        <Text dimColor>)</Text>
      </>
    ) : !foregroundedTeammate && parts.length > 0 ? (
      thinkingOnly ? (
        <Byline>{parts}</Byline>
      ) : (
        <>
          <Text dimColor>(</Text>
          <Byline>{parts}</Byline>
          <Text dimColor>)</Text>
        </>
      )
    ) : null

  return (
    <Box ref={viewportRef} flexDirection="column" width="100%">
      <Box flexDirection="row" flexWrap="wrap" marginTop={1} width="100%">
        <SpinnerGlyph
          frame={frame}
          messageColor={messageColor}
          stalledIntensity={overrideColor ? 0 : stalledIntensity}
          thinkingIntensity={
            overrideColor || showToolTimer ? 0 : thinkingIntensity
          }
          reducedMotion={reducedMotion}
          time={time}
        />
        <GlimmerMessage
          message={message}
          mode={mode}
          messageColor={messageColor}
          glimmerIndex={glimmerIndex}
          flashOpacity={flashOpacity}
          shimmerColor={shimmerColor}
          stalledIntensity={overrideColor ? 0 : stalledIntensity}
          thinkingIntensity={
            overrideColor || showToolTimer ? 0 : thinkingIntensity
          }
        />
        {status}
      </Box>
      {showCompactBar && compactPercent !== null && (
        <Box
          flexDirection="row"
          gap={1}
          marginLeft={COMPACT_BAR_MARGIN}
          width="100%"
        >
          <ProgressBar
            ratio={compactPercent / 100}
            width={compactBarWidth}
            variant="pill"
          />
          <Text dimColor>{compactPercentText}</Text>
        </Box>
      )}
    </Box>
  )
}

function SpinnerModeGlyph({ mode }: { mode: SpinnerMode }): React.ReactNode {
  switch (mode) {
    case 'tool-input':
    case 'tool-use':
    case 'responding':
    case 'thinking':
      return (
        <Box width={2}>
          <Text dimColor>{figures.arrowDown}</Text>
        </Box>
      )
    case 'requesting':
      return (
        <Box width={2}>
          <Text dimColor>{figures.arrowUp}</Text>
        </Box>
      )
  }
}
