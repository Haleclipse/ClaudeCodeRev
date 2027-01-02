/**
 * Setup utilities for integrating KeybindingProvider into the app.
 *
 * This file provides the bindings and a composed provider that can be
 * added to the app's component tree. It loads both default bindings and
 * user-defined bindings from ~/.claude/keybindings.json, with hot-reload
 * support when the file changes.
 */
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useNotifications } from '../context/notifications.js'
import type { DOMElement } from '../ink/dom.js'
import { ActionEvent } from '../ink/events/action-event.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import type { TerminalEvent } from '../ink/events/terminal-event.js'
import type { WheelEvent } from '../ink/events/wheel-event.js'
import { getFocusManager, getRootNode, isInTree } from '../ink/focus.js'
import { dispatcher } from '../ink/reconciler.js'
import { Box, type Key } from '../ink.js'
import { count } from '../utils/array.js'
import { logForDebugging } from '../utils/debug.js'
import { logError } from '../utils/log.js'
import { plural } from '../utils/stringUtils.js'
import { eventToInput, type KeystrokeEvent } from './eventToInput.js'
import {
  createKeyHandlerRegistry,
  KeybindingProvider,
  type PreDispatchHandler,
  useOptionalKeybindingContext,
} from './KeybindingContext.js'
import {
  defaultKeybindingLoaderStore,
  initializeKeybindingWatcher,
  type KeybindingsLoadResult,
  loadKeybindingsSyncWithWarnings,
} from './loadUserBindings.js'
import { resolveKeyInScopes, resolveKeyWithChordState } from './resolver.js'
import { logKeybindingFired } from './telemetry.js'
import type {
  KeybindingContextName,
  ParsedBinding,
  ParsedKeystroke,
} from './types.js'
import type { KeybindingWarning } from './validate.js'

/**
 * Timeout for chord sequences in milliseconds.
 * If the user doesn't complete the chord within this time, it's cancelled.
 */
const CHORD_TIMEOUT_MS = 1000

type Props = {
  children: React.ReactNode
}

/**
 * Keybinding provider with default + user bindings and hot-reload support.
 *
 * Usage: Wrap your app with this provider to enable keybinding support.
 *
 * ```tsx
 * <AppStateProvider>
 *   <KeybindingSetup>
 *     <REPL ... />
 *   </KeybindingSetup>
 * </AppStateProvider>
 * ```
 *
 * Features:
 * - Loads default bindings from code
 * - Merges with user bindings from ~/.claude/keybindings.json
 * - Watches for file changes and reloads automatically (hot-reload)
 * - User bindings override defaults (later entries win)
 * - Chord support with automatic timeout
 */
/**
 * Display keybinding warnings to the user via notifications.
 * Shows a brief message pointing to /doctor for details.
 */
function useKeybindingWarnings(
  warnings: KeybindingWarning[],
  isReload: boolean,
): void {
  const { addNotification, removeNotification } = useNotifications()

  useEffect(() => {
    const notificationKey = 'keybinding-config-warning'

    if (warnings.length === 0) {
      removeNotification(notificationKey)
      return
    }

    const errorCount = count(warnings, w => w.severity === 'error')
    const warnCount = count(warnings, w => w.severity === 'warning')

    let message: string
    if (errorCount > 0 && warnCount > 0) {
      message = `Found ${errorCount} keybinding ${plural(errorCount, 'error')} and ${warnCount} ${plural(warnCount, 'warning')}`
    } else if (errorCount > 0) {
      message = `Found ${errorCount} keybinding ${plural(errorCount, 'error')}`
    } else {
      message = `Found ${warnCount} keybinding ${plural(warnCount, 'warning')}`
    }
    message += ' · /doctor for details'

    addNotification({
      key: notificationKey,
      text: message,
      color: errorCount > 0 ? 'error' : 'warning',
      priority: errorCount > 0 ? 'immediate' : 'high',
      // Keep visible for 60 seconds like settings errors
      timeoutMs: 60000,
    })
  }, [warnings, addNotification, removeNotification])
}

export function KeybindingSetup({ children }: Props): React.ReactNode {
  // Already inside a keybinding context: render the children under it rather
  // than adding a second provider and KeybindingRoot.
  const keybindingContext = useOptionalKeybindingContext()
  if (keybindingContext) {
    return <>{children}</>
  }
  return <KeybindingSetupProvider>{children}</KeybindingSetupProvider>
}

function KeybindingSetupProvider({ children }: Props): React.ReactNode {
  // Load bindings synchronously for initial render
  const [{ bindings, warnings }, setLoadResult] =
    useState<KeybindingsLoadResult>(() => {
      const result = loadKeybindingsSyncWithWarnings(defaultKeybindingLoaderStore)
      logForDebugging(
        `[keybindings] KeybindingSetup initialized with ${result.bindings.length} bindings, ${result.warnings.length} warnings`,
      )
      return result
    })

  // Track if this is a reload (not initial load)
  const [isReload, setIsReload] = useState(false)

  // Display warnings via notifications
  useKeybindingWarnings(warnings, isReload)

  // Chord state management - use ref for immediate access, state for re-renders
  // The ref is used by resolve() to get the current value without waiting for re-render
  // The state is used to trigger re-renders when needed (e.g., for UI updates)
  const pendingChordRef = useRef<ParsedKeystroke[] | null>(null)
  const [pendingChord, setPendingChordState] = useState<
    ParsedKeystroke[] | null
  >(null)
  const chordTimeoutRef = useRef<NodeJS.Timeout | null>(null)

  // Handler registry for action callbacks (used by KeybindingRoot to invoke handlers)
  const handlerRegistryRef = useRef(
    new Map<
      string,
      Set<{
        action: string
        context: KeybindingContextName
        handler: () => void | false | Promise<void>
        singleKey?: boolean
      }>
    >(),
  )

  // Active context tracking for keybinding priority resolution
  // Using a ref instead of state for synchronous updates - input handlers need
  // to see the current value immediately, not after a React render cycle.
  const activeContextsRef = useRef<Set<KeybindingContextName>>(new Set())

  // Pre-dispatch handlers registered by usePreDispatch
  const preDispatchRef = useRef(new Set<PreDispatchHandler>())

  const [keyHandlerRegistry] = useState(createKeyHandlerRegistry)

  const registerActiveContext = useCallback(
    (context: KeybindingContextName) => {
      activeContextsRef.current.add(context)
    },
    [],
  )

  const unregisterActiveContext = useCallback(
    (context: KeybindingContextName) => {
      activeContextsRef.current.delete(context)
    },
    [],
  )

  // Clear chord timeout when component unmounts or chord changes
  const clearChordTimeout = useCallback(() => {
    if (chordTimeoutRef.current) {
      clearTimeout(chordTimeoutRef.current)
      chordTimeoutRef.current = null
    }
  }, [])

  // Wrapper for setPendingChord that manages timeout and syncs ref+state
  const setPendingChord = useCallback(
    (pending: ParsedKeystroke[] | null) => {
      clearChordTimeout()

      if (pending !== null) {
        // Set timeout to cancel chord if not completed
        chordTimeoutRef.current = setTimeout(
          (pendingChordRef, setPendingChordState) => {
            logForDebugging('[keybindings] Chord timeout - cancelling')
            pendingChordRef.current = null
            setPendingChordState(null)
          },
          CHORD_TIMEOUT_MS,
          pendingChordRef,
          setPendingChordState,
        )
      }

      // Update ref immediately for synchronous access in resolve()
      pendingChordRef.current = pending
      // Update state to trigger re-renders for UI updates
      setPendingChordState(pending)
    },
    [clearChordTimeout],
  )

  useEffect(() => {
    // Initialize file watcher (idempotent - only runs once)
    void initializeKeybindingWatcher(defaultKeybindingLoaderStore)

    // Subscribe to changes
    const unsubscribe = defaultKeybindingLoaderStore.changed.subscribe(result => {
      // Any callback invocation is a reload since initial load happens
      // synchronously in useState, not via this subscription
      setIsReload(true)

      setLoadResult(result)
      logForDebugging(
        `[keybindings] Reloaded: ${result.bindings.length} bindings, ${result.warnings.length} warnings`,
      )
    })

    return () => {
      unsubscribe()
      clearChordTimeout()
    }
  }, [clearChordTimeout])

  return (
    <KeybindingProvider
      bindings={bindings}
      pendingChordRef={pendingChordRef}
      pendingChord={pendingChord}
      setPendingChord={setPendingChord}
      activeContexts={activeContextsRef.current}
      registerActiveContext={registerActiveContext}
      unregisterActiveContext={unregisterActiveContext}
      handlerRegistryRef={handlerRegistryRef}
      preDispatchRef={preDispatchRef}
      keyHandlerRegistry={keyHandlerRegistry}
    >
      <KeybindingRoot
        bindings={bindings}
        pendingChordRef={pendingChordRef}
        setPendingChord={setPendingChord}
        activeContexts={activeContextsRef.current}
        handlerRegistryRef={handlerRegistryRef}
        preDispatchRef={preDispatchRef}
        keyHandlerRegistry={keyHandlerRegistry}
      >
        {children}
      </KeybindingRoot>
    </KeybindingProvider>
  )
}

/**
 * Global keybinding dispatcher: wraps the children in a Box that captures
 * their key and wheel events.
 *
 * This component intercepts keystrokes that are part of chord sequences and
 * stops propagation before other handlers (like PromptInput) can see them.
 *
 * Without this, the second key of a chord (e.g., 'r' in "ctrl+c r") would be
 * captured by PromptInput and added to the input field before the keybinding
 * system could recognize it as completing a chord.
 *
 * A key of an element inside keybinding scopes (Box `keybindingScope`) is first
 * resolved against those scopes, and the action is dispatched to the element as
 * an `action` event.
 */
type HandlerRegistration = {
  action: string
  context: KeybindingContextName
  handler: () => void | false | Promise<void>
  singleKey?: boolean
}

export function KeybindingRoot({
  bindings,
  pendingChordRef,
  setPendingChord,
  activeContexts,
  handlerRegistryRef,
  preDispatchRef,
  keyHandlerRegistry,
  children,
}: {
  bindings: ParsedBinding[]
  pendingChordRef: React.RefObject<ParsedKeystroke[] | null>
  setPendingChord: (pending: ParsedKeystroke[] | null) => void
  activeContexts: Set<KeybindingContextName>
  handlerRegistryRef: React.RefObject<Map<string, Set<HandlerRegistration>>>
  preDispatchRef: React.RefObject<Set<PreDispatchHandler>>
  keyHandlerRegistry: ReturnType<typeof createKeyHandlerRegistry>
  children?: React.ReactNode
}): React.ReactNode {
  // The scopes and element a chord started in, and which resolution started it
  const chordScopesRef = useRef<KeybindingContextName[]>([])
  const chordTargetRef = useRef<DOMElement | null>(null)
  const chordModeRef = useRef<'legacy' | 'scopeChain'>('legacy')

  // Resolves one key or wheel event; `stop` consumes it. Chords resolve the
  // event, pre-dispatch handlers see its (input, key) pair
  const legacyDispatch = useCallback(
    (
      event: KeystrokeEvent,
      input: string,
      key: Key,
      sequence: string,
      stop: () => void,
    ) => {
      // Build context list from registered handlers + activeContexts + Global
      // This ensures we can resolve chords for all contexts that have handlers
      const registry = handlerRegistryRef.current
      const handlerContexts = new Set<KeybindingContextName>()
      if (registry) {
        for (const handlers of registry.values()) {
          for (const registration of handlers) {
            handlerContexts.add(registration.context)
          }
        }
      }
      const contexts: KeybindingContextName[] = [
        ...handlerContexts,
        ...activeContexts,
        'Global',
      ]

      // Track whether we're completing a chord (pending was non-null)
      const wasInChord = pendingChordRef.current !== null

      // Check if this keystroke is part of a chord sequence
      const result = resolveKeyWithChordState(
        event,
        contexts,
        bindings,
        pendingChordRef.current,
      )

      switch (result.type) {
        case 'chord_started':
          // This key starts a chord - store pending state and stop propagation
          chordModeRef.current = 'legacy'
          setPendingChord(result.pending)
          stop()
          return

        case 'chord_cancelled':
          // Invalid key during chord - clear pending state and swallow the
          // keystroke so it doesn't propagate as a standalone action
          // (e.g., ctrl+x ctrl+c should not fire app:interrupt).
          setPendingChord(null)
          stop()
          return

        case 'unbound':
          // Key is explicitly unbound - clear pending state. Only swallow the
          // keystroke when it ended a chord sequence; a single unbound key
          // falls through to other handlers.
          setPendingChord(null)
          if (wasInChord) {
            stop()
            return
          }
          break

        case 'match': {
          // Clear pending state
          setPendingChord(null)

          // Only invoke handlers and stop propagation for chord completions
          // (multi-keystroke sequences). Single-keystroke matches should propagate
          // to per-hook handlers to avoid interfering with other input handling
          // (e.g., Enter needs to reach useTypeahead for autocomplete acceptance
          // before the submit handler fires).
          if (wasInChord) {
            // Find and invoke the handler for this action
            const handlers = registry?.get(result.action)
            if (handlers) {
              for (const registration of handlers) {
                registration.handler()
                logKeybindingFired(result.action)
                stop()
                break // Only invoke the first matching handler
              }
            }
            return
          }
          break
        }

        case 'none':
          // No chord involvement - let other handlers process
          break
      }

      if (!registry) return

      // Pre-dispatch handlers see the key before single-key resolution;
      // returning true consumes the event.
      for (const preDispatch of preDispatchRef.current) {
        try {
          if (preDispatch(input, key, sequence) === true) {
            stop()
            return
          }
        } catch (error) {
          logError(error)
        }
      }

      // Single-key handlers registered by useKeybinding(s) are resolved per
      // handler context and consumed directly.
      const actionByContext = new Map<KeybindingContextName, string | null>()
      for (const handlers of registry.values()) {
        for (const registration of handlers) {
          if (!registration.singleKey) continue
          let action = actionByContext.get(registration.context)
          if (action === undefined) {
            const resolved = resolveKeyWithChordState(
              event,
              [...activeContexts, registration.context, 'Global'],
              bindings,
              null,
            )
            action = resolved.type === 'match' ? resolved.action : null
            actionByContext.set(registration.context, action)
          }
          if (action === registration.action) {
            if (registration.handler() !== false) {
              logKeybindingFired(action)
              stop()
              return
            }
          }
        }
      }
    },
    [
      bindings,
      pendingChordRef,
      setPendingChord,
      activeContexts,
      handlerRegistryRef,
      preDispatchRef,
    ],
  )

  // Dispatches to the keybinding scopes of the focused element, and to
  // legacyDispatch when they leave the key alone
  const dispatchKey = useCallback(
    (
      sourceEvent: KeyboardEvent | WheelEvent,
      stroke: KeystrokeEvent,
      input: string,
      key: Key,
      sequence: string,
      stop: () => void,
    ) => {
      const registry = keyHandlerRegistry
      const trace = (_action: string | null, _consumed: boolean) => {
        // Gated; contents not visible.
        if ((0 as number)) registry.keyDispatchTrace.emit()
      }
      if (registry.swallowAll.size > 0) {
        trace(null, true)
        stop()
        return
      }
      if (pendingChordRef.current !== null && chordModeRef.current === 'legacy') {
        trace(null, false)
        legacyDispatch(stroke, input, key, sequence, stop)
        return
      }
      const scopes = getKeybindingScopes(sourceEvent.target)
      const isScopeChord =
        pendingChordRef.current !== null &&
        chordModeRef.current === 'scopeChain'
      if (
        scopes.length === 0 &&
        registry.preemptiveScopes.size === 0 &&
        !isScopeChord
      ) {
        trace(null, false)
        legacyDispatch(stroke, input, key, sequence, stop)
        return
      }
      const target = toElementNode(sourceEvent.target)
      // Preemptive scopes come before the scopes of the focused element
      if (registry.preemptiveScopes.size > 0 && !isScopeChord) {
        const preemptive: KeybindingContextName[] = [
          ...registry.preemptiveScopes.keys(),
          'Global',
        ]
        const result = resolveKeyInScopes(stroke, preemptive, bindings, null)
        if (result.type === 'match' && target) {
          if (
            dispatchKeybindingAction(
              target,
              sourceEvent,
              result.action,
              false,
              sourceEvent.type === 'wheel' ? 'wheel' : 'single',
            )
          ) {
            trace(result.action, true)
            logKeybindingFired(result.action)
            return
          }
        }
      }
      // The next key of a chord started in DOM scopes
      if (isScopeChord) {
        const result = resolveKeyInScopes(
          stroke,
          chordScopesRef.current,
          bindings,
          pendingChordRef.current,
        )
        if (result.type === 'chord_started') {
          chordModeRef.current = 'scopeChain'
          setPendingChord(result.pending)
          stop()
          trace(null, true)
          return
        }
        if (result.type === 'match') {
          setPendingChord(null)
          const start = chordTargetRef.current
          const chordTarget =
            start && target && isInTree(start, getRootNode(target))
              ? start
              : target
          if (chordTarget) {
            const consumed = dispatchKeybindingAction(
              chordTarget,
              sourceEvent,
              result.action,
              true,
              'chord',
            )
            trace(result.action, consumed)
            if (consumed) logKeybindingFired(result.action)
          }
          return
        }
        setPendingChord(null)
        stop()
        trace(null, true)
        return
      }
      const result = resolveKeyInScopes(stroke, scopes, bindings, null)
      switch (result.type) {
        case 'chord_started': {
          chordScopesRef.current = scopes
          chordTargetRef.current = target ?? null
          chordModeRef.current = 'scopeChain'
          setPendingChord(result.pending)
          stop()
          trace(null, true)
          return
        }
        case 'match': {
          if (!target) {
            trace(result.action, false)
            legacyDispatch(stroke, input, key, sequence, stop)
            return
          }
          if (
            dispatchKeybindingAction(
              target,
              sourceEvent,
              result.action,
              false,
              sourceEvent.type === 'wheel' ? 'wheel' : 'single',
            )
          ) {
            setPendingChord(null)
            trace(result.action, true)
            logKeybindingFired(result.action)
            return
          }
          trace(result.action, false)
          legacyDispatch(stroke, input, key, sequence, stop)
          return
        }
        case 'unbound': {
          setPendingChord(null)
          trace(null, false)
          return
        }
        default: {
          trace(null, false)
          legacyDispatch(stroke, input, key, sequence, stop)
          return
        }
      }
    },
    [
      bindings,
      keyHandlerRegistry,
      legacyDispatch,
      pendingChordRef,
      setPendingChord,
    ],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      const { input, key } = eventToInput(event)
      dispatchKey(event, event, input, key, event.sequence, () =>
        consume(event),
      )
    },
    [dispatchKey],
  )

  const handleWheel = useCallback(
    (event: WheelEvent) => {
      const stroke: KeystrokeEvent = {
        name: event.deltaY < 0 ? 'wheelup' : 'wheeldown',
        key: '',
        ctrl: event.ctrl,
        shift: event.shift,
        meta: event.meta,
        superKey: false,
      }
      const key: Key = {
        upArrow: false,
        downArrow: false,
        leftArrow: false,
        rightArrow: false,
        pageDown: false,
        pageUp: false,
        wheelUp: event.deltaY < 0,
        wheelDown: event.deltaY > 0,
        home: false,
        end: false,
        return: false,
        escape: false,
        tab: false,
        backspace: false,
        delete: false,
        ctrl: event.ctrl,
        shift: event.shift,
        meta: event.meta,
        super: false,
      }
      dispatchKey(event, stroke, '', key, '', () => consume(event))
    },
    [dispatchKey],
  )

  const ref = useRef<DOMElement>(null)
  // Take focus whenever no element holds it, or an ancestor of the Box does,
  // so key events pass through the Box
  useLayoutEffect(() => {
    if (!ref.current) return
    const focusManager = getFocusManager(ref.current)
    const focusIfUnfocused = () => {
      const node = ref.current
      if (!node || focusManager.activeElement === node) return
      if (focusManager.activeElement === null) {
        focusManager.focus(node)
        return
      }
      let ancestor = node.parentNode
      while (ancestor) {
        if (ancestor === focusManager.activeElement) {
          focusManager.focus(node)
          return
        }
        ancestor = ancestor.parentNode
      }
    }
    focusIfUnfocused()
    return focusManager.subscribe(focusIfUnfocused)
  }, [])

  return (
    <Box
      ref={ref}
      tabIndex={-1}
      flexDirection="column"
      flexGrow={1}
      onKeyDownCapture={handleKeyDown}
      onWheelCapture={handleWheel}
    >
      {children}
    </Box>
  )
}

function consume(event: KeyboardEvent | WheelEvent): void {
  event.preventDefault()
  event.stopImmediatePropagation()
}

// Whether an event target is a DOM element
function isElementNode(node: TerminalEvent['target']): node is DOMElement {
  return node !== null && 'attributes' in node && 'nodeName' in node
}

function toElementNode(node: TerminalEvent['target']): DOMElement | undefined {
  return isElementNode(node) ? node : undefined
}

// The keybinding scopes of the element and its ancestors, innermost first
function getKeybindingScopes(
  target: TerminalEvent['target'],
): KeybindingContextName[] {
  const scopes: KeybindingContextName[] = []
  let node = toElementNode(target)
  while (node) {
    const scope = node.attributes.keybindingScope
    if (typeof scope === 'string') scopes.push(scope as KeybindingContextName)
    node = node.parentNode
  }
  return scopes
}

// Dispatches the action to the element; true when a handler consumed it
function dispatchKeybindingAction(
  target: DOMElement,
  sourceEvent: KeyboardEvent | WheelEvent,
  action: string,
  isChordCompletion: boolean,
  origin: 'single' | 'chord' | 'wheel',
): boolean {
  const event = new ActionEvent(action, {
    sourceEvent,
    isChordCompletion,
    origin,
  })
  dispatcher.dispatch(target, event)
  return event.consumed
}
