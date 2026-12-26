import { useEffect, useRef } from 'react'
import type { Key } from '../ink.js'
import { useOptionalKeybindingContext } from './KeybindingContext.js'
import type { KeybindingContextName } from './types.js'

type Options = {
  /** Which context this binding belongs to (default: 'Global') */
  context?: KeybindingContextName
  /** Only handle when active (like useInput's isActive) */
  isActive?: boolean
}

/**
 * Ink-native hook for handling a keybinding.
 *
 * The handler stays in the component (React way).
 * The binding (keystroke → action) comes from config.
 *
 * The handler is registered with KeybindingProvider; ChordInterceptor
 * resolves keys (including chord sequences such as "ctrl+k ctrl+s") and
 * invokes it. Unless it returns false, the event is consumed and later
 * handlers do not see it.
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
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  // Register handler with the context for ChordInterceptor to invoke
  useEffect(() => {
    if (!keybindingContext || !isActive) return
    return keybindingContext.registerHandler({
      action,
      context,
      handler: () => handlerRef.current(),
      singleKey: true,
    })
  }, [action, context, keybindingContext, isActive])
}

/**
 * Handle multiple keybindings in one hook.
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
}

/**
 * Handle a key before keybinding resolution. The handler returns true to
 * consume the key.
 *
 * The handler is registered with KeybindingProvider as a pre-dispatch handler.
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
}
