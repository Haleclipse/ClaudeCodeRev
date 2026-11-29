import { useSyncExternalStore } from 'react'
import { createStore } from '../../state/store.js'
import type { Theme } from '../../utils/theme.js'
import type { SpinnerMode } from './types.js'

// Spinner mode and the three spinner overrides (message, color, shimmer color),
// held outside React state. SpinnerWithVerb subscribes to the whole store;
// REPL only subscribes to whether the mode is 'thinking'.
export type SpinnerState = {
  mode: SpinnerMode
  overrideMessage: string | null
  overrideColor: keyof Theme | null
  overrideShimmerColor: keyof Theme | null
}

const INITIAL_SPINNER_STATE: SpinnerState = {
  mode: 'responding',
  overrideMessage: null,
  overrideColor: null,
  overrideShimmerColor: null,
}

export const spinnerStore = createStore<SpinnerState>(INITIAL_SPINNER_STATE)

export function useSpinnerState(): SpinnerState {
  return useSyncExternalStore(spinnerStore.subscribe, spinnerStore.getState)
}

export function useIsSpinnerThinking(): boolean {
  return useSyncExternalStore(
    spinnerStore.subscribe,
    () => spinnerStore.getState().mode === 'thinking',
  )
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

export function clearSpinnerOverrides(): void {
  spinnerStore.setState(prev =>
    prev.overrideMessage === null &&
    prev.overrideColor === null &&
    prev.overrideShimmerColor === null
      ? prev
      : {
          ...prev,
          overrideMessage: null,
          overrideColor: null,
          overrideShimmerColor: null,
        },
  )
}
