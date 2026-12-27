import { useSyncExternalStore } from 'react'
import { createStore } from '../../state/store.js'
import type { CompactProgressEvent } from '../../Tool.js'
import type { Theme } from '../../utils/theme.js'
import type { SpinnerMode } from './types.js'

// Spinner mode, the three spinner overrides (message, color, shimmer color) and
// the compaction state with its hint line, held outside React state.
// SpinnerWithVerb subscribes to the whole store.
export type SpinnerState = {
  mode: SpinnerMode
  overrideMessage: string | null
  overrideColor: keyof Theme | null
  overrideShimmerColor: keyof Theme | null
  isCompacting: boolean
  compactingHintText: string | null
}

const INITIAL_SPINNER_STATE: SpinnerState = {
  mode: 'responding',
  overrideMessage: null,
  overrideColor: null,
  overrideShimmerColor: null,
  isCompacting: false,
  compactingHintText: null,
}

export const spinnerStore = createStore<SpinnerState>(INITIAL_SPINNER_STATE)

export function useSpinnerState(): SpinnerState {
  return useSyncExternalStore(spinnerStore.subscribe, spinnerStore.getState)
}

export function setSpinnerMode(mode: SpinnerMode): void {
  spinnerStore.setState(prev => (prev.mode === mode ? prev : { ...prev, mode }))
}

export function setSpinnerOverrideMessage(message: string | null): void {
  spinnerStore.setState(prev =>
    prev.overrideMessage === message
      ? prev
      : { ...prev, overrideMessage: message },
  )
}

export function setSpinnerOverrideColor(
  color: keyof Theme | null,
  shimmerColor: keyof Theme | null,
): void {
  spinnerStore.setState(prev =>
    prev.overrideColor === color && prev.overrideShimmerColor === shimmerColor
      ? prev
      : { ...prev, overrideColor: color, overrideShimmerColor: shimmerColor },
  )
}

export function setCompactingState(
  isCompacting: boolean,
  hintText: string | null = null,
): void {
  spinnerStore.setState(prev =>
    prev.isCompacting === isCompacting && prev.compactingHintText === hintText
      ? prev
      : { ...prev, isCompacting, compactingHintText: hintText },
  )
}

export function clearSpinnerOverrides(): void {
  spinnerStore.setState(prev =>
    prev.overrideMessage === null &&
    prev.overrideColor === null &&
    prev.overrideShimmerColor === null &&
    !prev.isCompacting &&
    prev.compactingHintText === null
      ? prev
      : {
          ...prev,
          overrideMessage: null,
          overrideColor: null,
          overrideShimmerColor: null,
          isCompacting: false,
          compactingHintText: null,
        },
  )
}

/** Show the progress of a compaction on the spinner line */
export function applyCompactProgress(event: CompactProgressEvent): void {
  switch (event.type) {
    case 'hooks_start':
      setSpinnerOverrideColor(
        'claudeBlue_FOR_SYSTEM_SPINNER',
        'claudeBlueShimmer_FOR_SYSTEM_SPINNER',
      )
      setSpinnerOverrideMessage(
        event.hookType === 'pre_compact'
          ? 'Running PreCompact hooks\u2026'
          : event.hookType === 'post_compact'
            ? 'Running PostCompact hooks\u2026'
            : 'Running SessionStart hooks\u2026',
      )
      return
    case 'compact_start':
      setSpinnerOverrideMessage('Compacting conversation')
      setCompactingState(true, event.hintText ?? null)
      return
    case 'compact_end':
      clearSpinnerOverrides()
      return
  }
}
