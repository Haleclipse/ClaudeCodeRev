// biome-ignore-all assist/source/organizeImports: import order sets the module init order
import * as React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { CacheMissWarningDialog } from '../../components/CacheMissWarningDialog.js'
import { Byline } from '../../components/design-system/Byline.js'
import { Heading } from '../../components/design-system/Heading.js'
import { ExitHint } from '../../components/design-system/ExitHint.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { Pane } from '../../components/design-system/Pane.js'
import { COMMON_HELP_ARGS } from '../../constants/xml.js'
import { useMainLoopModel } from '../../hooks/useMainLoopModel.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { Box, Text, useAnimationFrame } from '../../ink.js'
import {
  getRemoteSessionHandle,
  isWritableRemoteSession,
} from '../../remote/remoteSessionHandle.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  type EffortLevel,
  type EffortValue,
  getDisplayedEffortLevel,
  getEffortEnvOverride,
  getEffortValueDescription,
  isEffortLevel,
  MAX_EFFORT_MODELS,
  persistEffortLevel,
  shouldConfirmEffortChange,
  toPersistableEffort,
  XHIGH_EFFORT_MODELS,
} from '../../utils/effort.js'
import { logError } from '../../utils/log.js'
import type { Theme } from '../../utils/theme.js'
import { getRainbowColor } from '../../utils/thinking.js'

export const EFFORT_HELP_TEXT = `Usage: /effort [low|medium|high|xhigh|max|auto]

Effort levels:
- low: Quick, straightforward implementation
- medium: Balanced approach with standard testing
- high: Comprehensive implementation with extensive testing
- xhigh: Extended reasoning with thorough analysis (${XHIGH_EFFORT_MODELS})
- max: Maximum capability with deepest reasoning (${MAX_EFFORT_MODELS})
- auto: Use the default effort level for your model`

type EffortCommandResult = {
  message: string
  effortUpdate?: { value: EffortValue | undefined }
}

// What a /effort argument asks for (auto is `value: undefined`), or null when it
// names no level
function parseEffortArg(
  args: string,
): { value: EffortValue | undefined } | null {
  const normalized = args.toLowerCase()
  if (normalized === 'auto' || normalized === 'unset') {
    return { value: undefined }
  }
  return isEffortLevel(normalized) ? { value: normalized } : null
}

// Sends the level to the attached cloud session. Returns a note to append to
// the reply when the remote transport can't change it, otherwise null.
function sendEffortToRemote(
  effortValue: EffortValue | undefined,
): string | null {
  if (!getRemoteSessionHandle()) return null
  if (!isWritableRemoteSession()) {
    return ' (applied locally — this remote transport can’t change server effort)'
  }
  void getRemoteSessionHandle()
    ?.sendControlRequest({
      subtype: 'apply_flag_settings',
      settings: { effortLevel: effortValue ?? null },
    })
    .catch(logError)
  return null
}

function setEffortValue(effortValue: EffortValue): EffortCommandResult {
  const persistable = toPersistableEffort(effortValue)
  if (isWritableRemoteSession() && persistable === undefined) {
    return {
      message: `${effortValue} is session-scoped and won't reach the remote process. Use low, medium, high, or xhigh for remote sessions.`,
    }
  }
  const remoteNote = sendEffortToRemote(persistable)
  const error = persistEffortLevel(effortValue)
  if (error) {
    return { message: `Failed to set effort level: ${error.message}` }
  }
  logEvent('tengu_effort_command', {
    effort:
      effortValue as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  // Env var wins at resolveAppliedEffort time. Only flag it when it actually
  // conflicts — if env matches what the user just asked for, the outcome is
  // the same, so "Set effort to X" is true and the note is noise. With an
  // attached remote session the local env var is not considered.
  const envOverride = getRemoteSessionHandle()
    ? undefined
    : getEffortEnvOverride()
  if (envOverride !== undefined && envOverride !== effortValue) {
    const envRaw = process.env.CLAUDE_CODE_EFFORT_LEVEL
    if (persistable === undefined) {
      return {
        message: `Not applied: CLAUDE_CODE_EFFORT_LEVEL=${envRaw} overrides effort this session, and ${effortValue} is session-only (nothing saved)`,
        effortUpdate: { value: effortValue },
      }
    }
    return {
      message: `CLAUDE_CODE_EFFORT_LEVEL=${envRaw} overrides this session — clear it and ${effortValue} takes over`,
      effortUpdate: { value: effortValue },
    }
  }

  const description = getEffortValueDescription(effortValue)
  const suffix = persistable !== undefined ? '' : ' (this session only)'
  return {
    message: `Set effort level to ${effortValue}${suffix}: ${description}${remoteNote ?? ''}`,
    effortUpdate: { value: effortValue },
  }
}

export function showCurrentEffort(
  appStateEffort: EffortValue | undefined,
  model: string,
): EffortCommandResult {
  const envOverride = getRemoteSessionHandle()
    ? undefined
    : getEffortEnvOverride()
  const effectiveValue =
    envOverride === null ? undefined : (envOverride ?? appStateEffort)
  if (effectiveValue === undefined) {
    const level = getDisplayedEffortLevel(model, appStateEffort)
    return { message: `Effort level: auto (currently ${level})` }
  }
  const description = getEffortValueDescription(effectiveValue)
  return {
    message: `Current effort level: ${effectiveValue} (${description})`,
  }
}

function unsetEffortLevel(): EffortCommandResult {
  const remoteNote = sendEffortToRemote(undefined)
  const error = persistEffortLevel(undefined)
  if (error) {
    return { message: `Failed to set effort level: ${error.message}` }
  }
  logEvent('tengu_effort_command', {
    effort:
      'auto' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  // env=auto/unset (null) matches what /effort auto asks for, so only warn
  // when env is pinning a specific level that will keep overriding.
  const envOverride = getRemoteSessionHandle()
    ? undefined
    : getEffortEnvOverride()
  if (envOverride !== undefined && envOverride !== null) {
    const envRaw = process.env.CLAUDE_CODE_EFFORT_LEVEL
    return {
      message: `Cleared effort from settings, but CLAUDE_CODE_EFFORT_LEVEL=${envRaw} still controls this session`,
      effortUpdate: { value: undefined },
    }
  }
  return {
    message: `Effort level set to auto${remoteNote ?? ''}`,
    effortUpdate: { value: undefined },
  }
}

export function executeEffort(args: string): EffortCommandResult {
  const normalized = args.toLowerCase()
  if (normalized === 'auto' || normalized === 'unset') {
    return unsetEffortLevel()
  }

  if (!isEffortLevel(normalized)) {
    return {
      message: `Invalid argument: ${args}. Valid options are: low, medium, high, xhigh, max, auto`,
    }
  }

  return setEffortValue(normalized)
}

function ShowCurrentEffort({
  onDone,
}: {
  onDone: (result: string) => void
}): React.ReactNode {
  const effortValue = useAppState(s => s.effortValue)
  const model = useMainLoopModel()
  const { message } = showCurrentEffort(effortValue, model)
  onDone(message)
  return null
}

// Runs /effort <args>, keeping AppState in step, and replies with the message
function applyEffort(
  args: string,
  setAppState: ReturnType<typeof useSetAppState>,
  onDone: (result: string) => void,
): void {
  const result = executeEffort(args)
  if (result.effortUpdate) {
    const { value } = result.effortUpdate
    setAppState(prev => {
      if (prev.effortValue === value) return prev
      return { ...prev, effortValue: value }
    })
  }
  onDone(result.message)
}

function SetEffortAndClose({
  args,
  onDone,
}: {
  args: string
  onDone: (result: string) => void
}): React.ReactNode {
  const effortValue = useAppState(s => s.effortValue)
  const ackedOutputTokens = useAppState(s => s.cacheMissAckedAtOutputTokens)
  const model = useMainLoopModel()
  const setAppState = useSetAppState()
  const target = parseEffortArg(args)
  // Decided once, on mount: whether to ask before applying
  const [pending, setPending] = useState(
    () =>
      target !== null &&
      shouldConfirmEffortChange(
        target.value,
        effortValue,
        model,
        ackedOutputTokens,
      ),
  )
  useEffect(() => {
    if (pending) return
    applyEffort(args, setAppState, onDone)
  }, [pending, args, setAppState, onDone])

  if (pending && target !== null) {
    return (
      <CacheMissWarningDialog
        kind="effort"
        model={null}
        effort={target.value}
        onConfirm={() => setPending(false)}
        onCancel={() => onDone(`Kept effort level as ${effortValue ?? 'auto'}`)}
      />
    )
  }
  return null
}

type SliderLevel = {
  value: EffortLevel
  color: keyof Theme | 'autoAccept-shimmer' | 'rainbow-animated'
}

export const SLIDER_LEVELS: SliderLevel[] = [
  { value: 'low', color: 'warning' },
  { value: 'medium', color: 'success' },
  { value: 'high', color: 'permission' },
  { value: 'xhigh', color: 'autoAccept-shimmer' },
  { value: 'max', color: 'rainbow-animated' },
]

// Index of xhigh in SLIDER_LEVELS
const DEFAULT_SLIDER_INDEX = 3
const SLIDER_WIDTH = 42
// Column of the ▲ marker for each level
const MARKER_POSITIONS = [1, 10, 20, 30, 40]
// Spaces between the level labels
const LABEL_GAPS = [5, 5, 5, 6]
const SHIMMER_COLOR = '#d0b4ff'

function SliderLevelLabel({
  level,
  selected,
}: {
  level: SliderLevel
  selected: boolean
}): React.ReactNode {
  if (!selected) {
    return <Text dimColor>{level.value}</Text>
  }
  if (level.color === 'rainbow-animated') {
    return <RainbowEffortLabel text={level.value} />
  }
  if (level.color === 'autoAccept-shimmer') {
    return <ShimmerEffortLabel text={level.value} />
  }
  return (
    <Text bold color={level.color}>
      {level.value}
    </Text>
  )
}

function RainbowEffortLabel({ text }: { text: string }): React.ReactNode {
  const [, time] = useAnimationFrame(100)
  const frame = Math.floor(time / 100)
  return (
    <Text bold>
      {[...text].map((char, i) => (
        <Text key={i} color={getRainbowColor(i + frame)}>
          {char}
        </Text>
      ))}
    </Text>
  )
}

function ShimmerEffortLabel({ text }: { text: string }): React.ReactNode {
  const [, time] = useAnimationFrame(100)
  const cycle = text.length + 4
  const highlight = Math.floor(time / 100) % cycle
  return (
    <Text bold>
      {[...text].map((char, i) => {
        const isHighlight = i === highlight
        const isNeighbor = i === highlight - 1 || i === highlight + 1
        return (
          <Text
            key={i}
            color={isHighlight ? SHIMMER_COLOR : 'autoAccept'}
            bold={isHighlight || isNeighbor}
          >
            {char}
          </Text>
        )
      })}
    </Text>
  )
}

function EffortSlider({
  onDone,
}: {
  onDone: (result: string) => void
}): React.ReactNode {
  const effortValue = useAppState(s => s.effortValue)
  const ackedOutputTokens = useAppState(s => s.cacheMissAckedAtOutputTokens)
  const model = useMainLoopModel()
  const setAppState = useSetAppState()
  const initialIndex = useMemo(() => {
    // The local environment variable does not apply to a remote session
    const envOverride = getRemoteSessionHandle()
      ? undefined
      : getEffortEnvOverride()
    // `auto` / `unset` (null) puts the slider on the default level
    const value =
      envOverride === null ? undefined : (envOverride ?? effortValue)
    if (!value) return DEFAULT_SLIDER_INDEX
    const found = SLIDER_LEVELS.findIndex(level => level.value === value)
    return found === -1 ? DEFAULT_SLIDER_INDEX : found
  }, [effortValue])
  const [index, setIndex] = useState(initialIndex)
  // The level awaiting confirmation
  const [pendingLevel, setPendingLevel] = useState<EffortLevel | null>(null)

  function handleKeyDown(e: KeyboardEvent): void {
    if (e.key === 'left') {
      e.preventDefault()
      setIndex(i => Math.max(0, i - 1))
    } else if (e.key === 'right') {
      e.preventDefault()
      setIndex(i => Math.min(SLIDER_LEVELS.length - 1, i + 1))
    } else if (e.key === 'return') {
      e.preventDefault()
      const level = SLIDER_LEVELS[index]!
      if (
        shouldConfirmEffortChange(
          level.value,
          effortValue,
          model,
          ackedOutputTokens,
        )
      ) {
        setPendingLevel(level.value)
        return
      }
      applyEffort(level.value, setAppState, onDone)
    } else if (e.key === 'escape') {
      e.preventDefault()
      onDone('Cancelled')
    }
  }

  if (pendingLevel !== null) {
    return (
      <CacheMissWarningDialog
        kind="effort"
        model={null}
        effort={pendingLevel}
        onConfirm={() => applyEffort(pendingLevel, setAppState, onDone)}
        onCancel={() => setPendingLevel(null)}
      />
    )
  }

  const markerPosition = MARKER_POSITIONS[index]!
  const trackBefore = '─'.repeat(markerPosition)
  const trackAfter = '─'.repeat(SLIDER_WIDTH - markerPosition - 1)
  const titleGap = ' '.repeat(SLIDER_WIDTH - 5 - 12)
  const labelGap = (i: number) => ' '.repeat(LABEL_GAPS[i]!)

  return (
    <Pane>
      <Box
        flexDirection="column"
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        <Heading>Effort</Heading>
        <Box height={1} />
        <Box flexDirection="column" alignItems="center" width="100%">
          <Box>
            <Text>Speed</Text>
            <Text>{titleGap}</Text>
            <Text>Intelligence</Text>
          </Box>
          <Box>
            <Text dimColor>{trackBefore}</Text>
            <Text bold>▲</Text>
            <Text dimColor>{trackAfter}</Text>
          </Box>
          <Box>
            <SliderLevelLabel
              level={SLIDER_LEVELS[0]!}
              selected={index === 0}
            />
            <Text>{labelGap(0)}</Text>
            <SliderLevelLabel
              level={SLIDER_LEVELS[1]!}
              selected={index === 1}
            />
            <Text>{labelGap(1)}</Text>
            <SliderLevelLabel
              level={SLIDER_LEVELS[2]!}
              selected={index === 2}
            />
            <Text>{labelGap(2)}</Text>
            <SliderLevelLabel
              level={SLIDER_LEVELS[3]!}
              selected={index === 3}
            />
            <Text>{labelGap(3)}</Text>
            <SliderLevelLabel
              level={SLIDER_LEVELS[4]!}
              selected={index === 4}
            />
          </Box>
        </Box>
        <Box height={1} />
        <ExitHint>
          <Byline>
            <KeyboardShortcutHint chord={['left', 'right']} action="adjust" />
            <KeyboardShortcutHint chord="enter" action="confirm" />
            <KeyboardShortcutHint chord="escape" action="cancel" />
          </Byline>
        </ExitHint>
      </Box>
    </Pane>
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  _context: unknown,
  args?: string,
): Promise<React.ReactNode> {
  args = args?.trim() || ''

  if (COMMON_HELP_ARGS.includes(args)) {
    onDone(EFFORT_HELP_TEXT)
    return
  }

  if (args === 'current' || args === 'status') {
    return <ShowCurrentEffort onDone={onDone} />
  }

  if (!args) {
    return <EffortSlider onDone={onDone} />
  }

  return <SetEffortAndClose args={args} onDone={onDone} />
}
