import { useEffect, useRef } from 'react'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { useOptionalKeybindingContext } from './KeybindingContext.js'
import { chordToString } from './parser.js'
import { getEffectiveChord } from './resolver.js'
import type { KeybindingContextName } from './types.js'

/**
 * Hook to get the chord configured for an action, as a chord string for
 * KeyboardShortcutHint's `chord` prop (formatting happens at render time).
 * The last binding for the action in the context wins, unless a later binding
 * takes over its chord. The result is empty when every binding for the action
 * is shadowed, and the fallback when there is none.
 *
 * @param action - The action name (e.g., 'app:toggleTranscript')
 * @param context - The keybinding context (e.g., 'Global')
 * @param fallback - Chord to use if keybinding context or binding is unavailable
 */
export function useShortcutChord(
  action: string,
  context: KeybindingContextName,
  fallback: string,
): string {
  const keybindingContext = useOptionalKeybindingContext()
  const chord = keybindingContext
    ? getEffectiveChord(action, context, keybindingContext.bindings)
    : undefined
  const isFallback = chord === undefined
  const reason = keybindingContext ? 'action_not_found' : 'no_context'

  // Log fallback usage once per mount (not on every render)
  const hasLoggedRef = useRef(false)
  useEffect(() => {
    if (isFallback && !hasLoggedRef.current) {
      hasLoggedRef.current = true
      logEvent('tengu_keybinding_fallback_used', {
        action:
          action as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        context:
          context as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        fallback:
          fallback as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        reason:
          reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
  }, [isFallback, action, context, fallback, reason])

  if (chord === undefined) return fallback
  return chord === null ? '' : chordToString(chord)
}
