import { useCallback, useEffect, useRef } from 'react'
import type { InputEvent } from '../ink/events/input-event.js'
import { type Key, useInput } from '../ink.js'
import { uniq } from '../utils/array.js'
import { isDomKeybindingDispatchEnabled } from './isDomDispatchEnabled.js'
import { useOptionalKeybindingContext } from './KeybindingContext.js'
import { logKeybindingFired } from './telemetry.js'
import type { KeybindingContextName } from './types.js'

type Options = {
  /** Which context this binding belongs to (default: 'Global') */
  context?: KeybindingContextName
  /** Only handle when active (like useInput's isActive) */
  isActive?: boolean
}

// Given to useInput while ChordInterceptor handles the keys on DOM events
const ignoreInput = () => {}

/**
 * Ink-native hook for handling a keybinding.
 *
 * The handler stays in the component (React way).
 * The binding (keystroke → action) comes from config.
 *
 * Supports chord sequences (e.g., "ctrl+k ctrl+s"). When a chord is started,
 * the hook will manage the pending state automatically.
 *
 * Uses stopImmediatePropagation() to prevent other handlers from firing
 * once this binding is handled.
 *
 * @example
 * ```tsx
 * useKeybinding('app:toggleTodos', () => {
 *   setShowTodos(prev => !prev)
 * }, { context: 'Global' })
 * ```
 */
export function useKeybinding(
  action: string,
  handler: () => void | false | Promise<void>,
  options: Options = {},
): void {
  const { context = 'Global', isActive = true } = options
  const keybindingContext = useOptionalKeybindingContext()

  // Register handler with the context for ChordInterceptor to invoke
  useEffect(() => {
    if (!keybindingContext || !isActive) return
    return keybindingContext.registerHandler({
      action,
      context,
      handler,
      singleKey: true,
    })
  }, [action, context, handler, keybindingContext, isActive])

  const handleInput = useCallback(
    (input: string, key: Key, event: InputEvent) => {
      // If no keybinding context available, skip resolution
      if (!keybindingContext) return

      // Build context list: registered active contexts + this context + Global
      // More specific contexts (registered ones) take precedence over Global
      const contextsToCheck: KeybindingContextName[] = [
        ...keybindingContext.activeContexts,
        context,
        'Global',
      ]
      // Deduplicate while preserving order (first occurrence wins for priority)
      const uniqueContexts = uniq(contextsToCheck)

      const result = keybindingContext.resolve(input, key, uniqueContexts)

      switch (result.type) {
        case 'match':
          // Chord completed (if any) - clear pending state
          keybindingContext.setPendingChord(null)
          if (result.action === action) {
            if (handler() !== false) {
              logKeybindingFired(result.action)
              event.stopImmediatePropagation()
            }
          }
          break
        case 'chord_started':
          // User started a chord sequence - update pending state
          keybindingContext.setPendingChord(result.pending)
          event.stopImmediatePropagation()
          break
        case 'chord_cancelled':
          // Chord was cancelled (escape or invalid key)
          keybindingContext.setPendingChord(null)
          break
        case 'unbound':
          // Explicitly unbound - clear any pending chord and let other
          // handlers see the key
          keybindingContext.setPendingChord(null)
          break
        case 'none':
          // No match - let other handlers try
          break
      }
    },
    [action, context, handler, keybindingContext],
  )

  useInput(isDomKeybindingDispatchEnabled() ? ignoreInput : handleInput, {
    isActive,
  })
}

/**
 * Handle multiple keybindings in one hook (reduces useInput calls).
 *
 * Supports chord sequences. When a chord is started, the hook will
 * manage the pending state automatically.
 *
 * @example
 * ```tsx
 * useKeybindings({
 *   'chat:submit': () => handleSubmit(),
 *   'chat:cancel': () => handleCancel(),
 * }, { context: 'Chat' })
 * ```
 */
export function useKeybindings(
  // Handler returning `false` means "not consumed" — the event propagates
  // to later useInput/useKeybindings handlers. Useful for fall-through:
  // e.g. ScrollKeybindingHandler's scroll:line* returns false when the
  // ScrollBox content fits (scroll is a no-op), letting a child component's
  // handler take the wheel event for list navigation instead. Promise<void>
  // is allowed for fire-and-forget async handlers (the `!== false` check
  // only skips propagation for a sync `false`, not a pending Promise).
  handlers: Record<string, () => void | false | Promise<void>>,
  options: Options = {},
): void {
  const { context = 'Global', isActive = true } = options
  const keybindingContext = useOptionalKeybindingContext()
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers
  // The registration effect below re-runs only when the set of actions changes
  const actionNames = Object.keys(handlers).sort().join('|')

  // Register all handlers with the context for ChordInterceptor to invoke
  useEffect(() => {
    if (!keybindingContext || !isActive) return

    const unregisterFns: Array<() => void> = []
    for (const action of Object.keys(handlersRef.current)) {
      unregisterFns.push(
        keybindingContext.registerHandler({
          action,
          context,
          handler: () => handlersRef.current[action]?.(),
          singleKey: true,
        }),
      )
    }

    return () => {
      for (const unregister of unregisterFns) {
        unregister()
      }
    }
  }, [context, actionNames, keybindingContext, isActive])

  const handleInput = useCallback(
    (input: string, key: Key, event: InputEvent) => {
      // If no keybinding context available, skip resolution
      if (!keybindingContext) return

      // Build context list: registered active contexts + this context + Global
      // More specific contexts (registered ones) take precedence over Global
      const contextsToCheck: KeybindingContextName[] = [
        ...keybindingContext.activeContexts,
        context,
        'Global',
      ]
      // Deduplicate while preserving order (first occurrence wins for priority)
      const uniqueContexts = uniq(contextsToCheck)

      const result = keybindingContext.resolve(input, key, uniqueContexts)

      switch (result.type) {
        case 'match':
          // Chord completed (if any) - clear pending state
          keybindingContext.setPendingChord(null)
          if (result.action in handlersRef.current) {
            const handler = handlersRef.current[result.action]
            if (handler && handler() !== false) {
              logKeybindingFired(result.action)
              event.stopImmediatePropagation()
            }
          }
          break
        case 'chord_started':
          // User started a chord sequence - update pending state
          keybindingContext.setPendingChord(result.pending)
          event.stopImmediatePropagation()
          break
        case 'chord_cancelled':
          // Chord was cancelled (escape or invalid key)
          keybindingContext.setPendingChord(null)
          break
        case 'unbound':
          // Explicitly unbound - clear any pending chord and let other
          // handlers see the key
          keybindingContext.setPendingChord(null)
          break
        case 'none':
          // No match - let other handlers try
          break
      }
    },
    [context, keybindingContext],
  )

  useInput(isDomKeybindingDispatchEnabled() ? ignoreInput : handleInput, {
    isActive,
  })
}

/**
 * Handle a key before keybinding resolution. The handler returns true to
 * consume the key.
 *
 * Inside KeybindingProvider the handler is registered as a pre-dispatch
 * handler; it also listens through useInput unless keys are dispatched from
 * DOM events.
 */
export function usePreDispatch(
  handler: (input: string, key: Key, sequence: string) => boolean | void,
  { isActive = true }: { isActive?: boolean } = {},
): void {
  const keybindingContext = useOptionalKeybindingContext()
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    if (!isActive || !keybindingContext) return
    return keybindingContext.registerPreDispatch((input, key, sequence) =>
      handlerRef.current(input, key, sequence),
    )
  }, [isActive, keybindingContext])

  useInput(
    isDomKeybindingDispatchEnabled()
      ? ignoreInput
      : (input, key, event) => {
          if (
            handlerRef.current(input, key, event.keypress.sequence ?? '') ===
            true
          ) {
            event.stopImmediatePropagation()
          }
        },
    { isActive },
  )
}
