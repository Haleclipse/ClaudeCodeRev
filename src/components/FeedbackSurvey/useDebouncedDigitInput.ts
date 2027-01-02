import { useEffect, useRef } from 'react'
import { useClock } from '../../ink.js'
import { useOptionalKeybindingContext } from '../../keybindings/KeybindingContext.js'
import { usePreDispatch } from '../../keybindings/useKeybinding.js'

// Delay before accepting a digit as a response, to prevent accidental
// submissions when users start messages with numbers (e.g., numbered lists).
// Short enough to feel instant for intentional presses, long enough to
// cancel when the user types more characters.
const DEFAULT_DEBOUNCE_MS = 400

// Keystrokes arriving this soon after the input is enabled are ignored.
const DEFAULT_MOUNT_DELAY_MS = 600

/**
 * Detects when the prompt input is exactly one valid digit, debounces to
 * avoid accidental submissions (e.g., "1. First item"), clears the input,
 * and fires a callback. Enter while the debounce is pending answers at once,
 * instead of submitting the digit as a chat message.
 *
 * Used by survey components that accept numeric responses typed directly
 * into the main prompt input.
 */
export function useDebouncedDigitInput<T extends string = string>({
  inputValue,
  setInputValue,
  isValidDigit,
  onDigit,
  enabled = true,
  once = false,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  mountDelayMs = DEFAULT_MOUNT_DELAY_MS,
}: {
  inputValue: string
  setInputValue: (value: string) => void
  isValidDigit: (char: string) => char is T
  onDigit: (digit: T) => void
  enabled?: boolean
  once?: boolean
  debounceMs?: number
  mountDelayMs?: number
}): void {
  const clock = useClock()
  const initialInputValue = useRef(inputValue)
  const hasTriggeredRef = useRef(false)
  const debounceRef = useRef<(() => void) | null>(null)
  // When the input became enabled; restarted each time it is re-enabled
  const enabledAtRef = useRef<number | null>(enabled ? clock.now() : null)
  const wasEnabledRef = useRef(enabled)
  if (enabled && !wasEnabledRef.current) {
    enabledAtRef.current = clock.now()
  }
  wasEnabledRef.current = enabled

  // Latest-ref pattern so callers can pass inline callbacks without causing
  // the effect to re-run (which would reset the debounce timer every render).
  const callbacksRef = useRef({ setInputValue, isValidDigit, onDigit })
  callbacksRef.current = { setInputValue, isValidDigit, onDigit }

  const keybindingContext = useOptionalKeybindingContext()
  const keybindingContextRef = useRef(keybindingContext)
  keybindingContextRef.current = keybindingContext

  usePreDispatch(
    (input, key) => {
      if (
        !key.return ||
        key.shift ||
        key.ctrl ||
        key.meta ||
        key.super ||
        !enabled ||
        (once && hasTriggeredRef.current)
      ) {
        return
      }
      // With a keybinding context, the key has to be bound to submit
      const context = keybindingContextRef.current
      if (context) {
        const result = context.resolve(input, key, [
          ...context.activeContexts,
          'Chat',
          'Global',
        ])
        if (result.type !== 'match' || result.action !== 'chat:submit') return
      }
      if (
        enabledAtRef.current !== null &&
        clock.now() - enabledAtRef.current < mountDelayMs
      ) {
        return
      }
      if (inputValue === initialInputValue.current || inputValue.length !== 1) {
        return
      }
      const digit = inputValue.normalize('NFKC')
      if (!callbacksRef.current.isValidDigit(digit)) return
      if (debounceRef.current !== null) {
        debounceRef.current()
        debounceRef.current = null
      }
      hasTriggeredRef.current = true
      callbacksRef.current.setInputValue('')
      callbacksRef.current.onDigit(digit)
      return true
    },
    { isActive: enabled },
  )

  useEffect(() => {
    if (!enabled || (once && hasTriggeredRef.current)) {
      return
    }

    if (debounceRef.current !== null) {
      debounceRef.current()
      debounceRef.current = null
    }

    if (
      enabledAtRef.current !== null &&
      clock.now() - enabledAtRef.current < mountDelayMs
    ) {
      return
    }

    // Only a lone character counts: a digit typed at the end of a longer
    // prompt is not a survey response.
    if (inputValue !== initialInputValue.current && inputValue.length === 1) {
      const digit = inputValue.normalize('NFKC')
      if (callbacksRef.current.isValidDigit(digit)) {
        debounceRef.current = clock.setTimeout(() => {
          debounceRef.current = null
          hasTriggeredRef.current = true
          callbacksRef.current.setInputValue('')
          callbacksRef.current.onDigit(digit)
        }, debounceMs)
      }
    }

    return () => {
      if (debounceRef.current !== null) {
        debounceRef.current()
        debounceRef.current = null
      }
    }
  }, [inputValue, enabled, once, debounceMs, mountDelayMs, clock])
}
