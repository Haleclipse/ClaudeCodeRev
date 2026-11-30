import { useSyncExternalStore } from 'react'
import { createStore } from '../../state/store.js'

// Text of the prompt input, held outside React state. Subscribers read the
// text itself (useInputValue) or only whether it is empty (useIsInputEmpty).
const inputValueStore = createStore({ value: '' })

export function useInputValue(): string {
  return useSyncExternalStore(
    inputValueStore.subscribe,
    () => inputValueStore.getState().value,
  )
}

export function useIsInputEmpty(): boolean {
  return useSyncExternalStore(
    inputValueStore.subscribe,
    () => inputValueStore.getState().value === '',
  )
}

export function getInputValue(): string {
  return inputValueStore.getState().value
}

export function setStoredInputValue(value: string): void {
  inputValueStore.setState(prev =>
    prev.value === value ? prev : { value },
  )
}
