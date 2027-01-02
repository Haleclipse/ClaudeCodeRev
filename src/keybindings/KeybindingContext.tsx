import React, {
  createContext,
  type RefObject,
  useContext,
  useLayoutEffect,
  useMemo,
} from 'react'
import type { Key } from '../ink.js'
import { createSignal } from '../utils/signal.js'
import { inputToEvent } from './eventToInput.js'
import {
  type ChordResolveResult,
  getBindingDisplayText,
  resolveKeyWithChordState,
} from './resolver.js'
import type {
  KeybindingContextName,
  ParsedBinding,
  ParsedKeystroke,
} from './types.js'

/** Handler registration for action callbacks */
type HandlerRegistration = {
  action: string
  context: KeybindingContextName
  handler: () => void | false | Promise<void>
  /** Set by useKeybinding / useKeybindings; the dispatcher's DOM key path invokes registrations carrying it */
  singleKey?: boolean
}

/**
 * Sees a key before keybinding resolution; returning true consumes the key.
 * `sequence` is the raw input sequence of the key ('' for wheel events).
 */
export type PreDispatchHandler = (
  input: string,
  key: Key,
  sequence: string,
) => boolean | void

/**
 * Keybinding declarations of DOM scopes. KeybindingRoot reads
 * `preemptiveScopes` and `swallowAll`; nothing declares them or subscribes the
 * signals.
 */
export function createKeyHandlerRegistry() {
  return {
    decls: new WeakMap<object, unknown>(),
    scopesChanged: createSignal(),
    preemptiveScopes: new Map<KeybindingContextName, unknown>(),
    swallowAll: new Map<unknown, unknown>(),
    keyDispatchTrace: createSignal(),
  }
}

type KeyHandlerRegistry = ReturnType<typeof createKeyHandlerRegistry>

type KeybindingContextValue = {
  /** Resolve a key input to an action name (with chord support) */
  resolve: (
    input: string,
    key: Key,
    activeContexts: KeybindingContextName[],
  ) => ChordResolveResult

  /** Update the pending chord state */
  setPendingChord: (pending: ParsedKeystroke[] | null) => void

  /** Get display text for an action (e.g., "ctrl+t"). null: every binding
   *  for it is shadowed. */
  getDisplayText: (
    action: string,
    context: KeybindingContextName,
  ) => string | null | undefined

  /** All parsed bindings (for help display) */
  bindings: ParsedBinding[]

  /** Current pending chord keystrokes (null if not in a chord) */
  pendingChord: ParsedKeystroke[] | null

  /** Currently active keybinding contexts (for priority resolution) */
  activeContexts: Set<KeybindingContextName>

  /** Register a context as active (call on mount) */
  registerActiveContext: (context: KeybindingContextName) => void

  /** Unregister a context (call on unmount) */
  unregisterActiveContext: (context: KeybindingContextName) => void

  /** Register a handler for an action (used by useKeybinding) */
  registerHandler: (registration: HandlerRegistration) => () => void

  /** Register a handler that runs before keybinding resolution (used by usePreDispatch) */
  registerPreDispatch: (handler: PreDispatchHandler) => () => void

  /** Declarations of DOM scopes */
  keyHandlerRegistry: KeyHandlerRegistry
}

const KeybindingContext = createContext<KeybindingContextValue | null>(null)

type ProviderProps = {
  bindings: ParsedBinding[]
  /** Ref for immediate access to pending chord (avoids React state delay) */
  pendingChordRef: RefObject<ParsedKeystroke[] | null>
  /** State value for re-renders (UI updates) */
  pendingChord: ParsedKeystroke[] | null
  setPendingChord: (pending: ParsedKeystroke[] | null) => void
  activeContexts: Set<KeybindingContextName>
  registerActiveContext: (context: KeybindingContextName) => void
  unregisterActiveContext: (context: KeybindingContextName) => void
  /** Ref to handler registry (used by KeybindingRoot) */
  handlerRegistryRef: RefObject<Map<string, Set<HandlerRegistration>>>
  /** Ref to the handlers that run before keybinding resolution */
  preDispatchRef: RefObject<Set<PreDispatchHandler>>
  keyHandlerRegistry: KeyHandlerRegistry
  children: React.ReactNode
}

export function KeybindingProvider({
  bindings,
  pendingChordRef,
  pendingChord,
  setPendingChord,
  activeContexts,
  registerActiveContext,
  unregisterActiveContext,
  handlerRegistryRef,
  preDispatchRef,
  keyHandlerRegistry,
  children,
}: ProviderProps): React.ReactNode {
  const value = useMemo<KeybindingContextValue>(() => {
    const getDisplay = (action: string, context: KeybindingContextName) =>
      getBindingDisplayText(action, context, bindings)

    const registerPreDispatch = (handler: PreDispatchHandler) => {
      preDispatchRef.current.add(handler)
      return () => preDispatchRef.current.delete(handler)
    }

    // Register a handler for an action
    const registerHandler = (registration: HandlerRegistration) => {
      const registry = handlerRegistryRef.current
      if (!registry) return () => {}

      if (!registry.has(registration.action)) {
        registry.set(registration.action, new Set())
      }
      registry.get(registration.action)!.add(registration)

      // Return unregister function
      return () => {
        const handlers = registry.get(registration.action)
        if (handlers) {
          handlers.delete(registration)
          if (handlers.size === 0) {
            registry.delete(registration.action)
          }
        }
      }
    }

    return {
      // Use ref for immediate access to pending chord, avoiding React state delay
      // This is critical for chord sequences where the second key might be pressed
      // before React re-renders with the updated pendingChord state
      resolve: (input, key, contexts) =>
        resolveKeyWithChordState(
          inputToEvent(input, key),
          contexts,
          bindings,
          pendingChordRef.current,
        ),
      setPendingChord,
      getDisplayText: getDisplay,
      bindings,
      pendingChord,
      activeContexts,
      registerActiveContext,
      unregisterActiveContext,
      registerHandler,
      registerPreDispatch,
      keyHandlerRegistry,
    }
  }, [
    bindings,
    pendingChordRef,
    pendingChord,
    setPendingChord,
    activeContexts,
    registerActiveContext,
    unregisterActiveContext,
    handlerRegistryRef,
    preDispatchRef,
    keyHandlerRegistry,
  ])

  return (
    <KeybindingContext.Provider value={value}>
      {children}
    </KeybindingContext.Provider>
  )
}

export function useKeybindingContext(): KeybindingContextValue {
  const ctx = useContext(KeybindingContext)
  if (!ctx) {
    throw new Error(
      'useKeybindingContext must be used within KeybindingProvider',
    )
  }
  return ctx
}

/**
 * Optional hook that returns undefined outside of KeybindingProvider.
 * Useful for components that may render before provider is available.
 */
export function useOptionalKeybindingContext(): KeybindingContextValue | null {
  return useContext(KeybindingContext)
}

/**
 * Hook to register a keybinding context as active while the component is mounted.
 *
 * When a context is registered, its keybindings take precedence over Global bindings.
 * This allows context-specific bindings (like ThemePicker's ctrl+t) to override
 * global bindings (like the todo toggle) when the context is active.
 *
 * @example
 * ```tsx
 * function ThemePicker() {
 *   useRegisterKeybindingContext('ThemePicker')
 *   // Now ThemePicker's ctrl+t binding takes precedence over Global
 * }
 * ```
 */
export function useRegisterKeybindingContext(
  context: KeybindingContextName,
  isActive: boolean = true,
): void {
  const keybindingContext = useOptionalKeybindingContext()

  useLayoutEffect(() => {
    if (!keybindingContext || !isActive) return

    keybindingContext.registerActiveContext(context)
    return () => {
      keybindingContext.unregisterActiveContext(context)
    }
  }, [context, keybindingContext, isActive])
}
