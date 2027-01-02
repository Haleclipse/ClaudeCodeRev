import {
  isMacosOptionChar,
  MACOS_OPTION_META_CHARS,
} from '../utils/keyboardShortcuts.js'
import { getPlatform } from '../utils/platform.js'
import type { KeystrokeEvent } from './eventToInput.js'
import { chordToString } from './parser.js'
import type {
  Chord,
  KeybindingContextName,
  ParsedBinding,
  ParsedKeystroke,
} from './types.js'

/** Key event names → the key names bindings are written with */
const KEY_NAMES: Record<string, string> = {
  escape: 'escape',
  return: 'enter',
  tab: 'tab',
  backspace: 'backspace',
  delete: 'delete',
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
  pageup: 'pageup',
  pagedown: 'pagedown',
  wheelup: 'wheelup',
  wheeldown: 'wheeldown',
  home: 'home',
  end: 'end',
}

export type ChordResolveResult =
  | { type: 'match'; action: string }
  | { type: 'none' }
  | { type: 'unbound' }
  | { type: 'chord_started'; pending: ParsedKeystroke[] }
  | { type: 'chord_cancelled' }

/**
 * The chord that triggers `action` in `context`: the last binding for it whose
 * chord no later binding in the context takes over. null when every binding
 * for it is shadowed, undefined when it has none.
 */
export function getEffectiveChord(
  action: string,
  context: KeybindingContextName,
  bindings: ParsedBinding[],
): Chord | null | undefined {
  let bound = false
  let chord: Chord | undefined
  for (let i = 0; i < bindings.length; i++) {
    const binding = bindings[i]
    if (!binding || binding.context !== context || binding.action !== action) {
      continue
    }
    bound = true
    let shadowed = false
    for (let j = i + 1; j < bindings.length; j++) {
      const later = bindings[j]
      if (
        later &&
        later.context === context &&
        chordsEqual(later.chord, binding.chord)
      ) {
        shadowed = true
        break
      }
    }
    if (!shadowed) chord = binding.chord
  }
  if (chord) return chord
  return bound ? null : undefined
}

/**
 * The action a single keystroke is bound to in a context (later bindings win).
 * Only single-keystroke bindings count; returns null when there is none, or
 * when the winning binding unbinds the key.
 */
export function resolveSingleKeyBinding(
  keystroke: ParsedKeystroke,
  context: KeybindingContextName,
  bindings: ParsedBinding[],
): string | null {
  let action: string | null = null
  for (const binding of bindings) {
    if (binding.context !== context || binding.chord.length !== 1) continue
    const boundKey = binding.chord[0]
    if (boundKey && keystrokesEqual(boundKey, keystroke)) {
      action = binding.action
    }
  }
  return action
}

function chordsEqual(a: Chord, b: Chord): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const first = a[i]
    const second = b[i]
    if (!first || !second || !keystrokesEqual(first, second)) return false
  }
  return true
}

/**
 * Get display text for an action from bindings (e.g., "ctrl+t" for "app:toggleTodos").
 * null and undefined come through from getEffectiveChord.
 */
export function getBindingDisplayText(
  action: string,
  context: KeybindingContextName,
  bindings: ParsedBinding[],
): string | null | undefined {
  const chord = getEffectiveChord(action, context, bindings)
  return chord ? chordToString(chord) : (chord as null | undefined)
}

/**
 * Build a ParsedKeystroke from a key event.
 */
function buildKeystroke(event: KeystrokeEvent): ParsedKeystroke | null {
  // The key named "enter" is read as a line feed
  let input = event.name === 'enter' ? '\n' : event.key
  let meta = event.meta
  // macOS without "Option as Meta": Option+T arrives as a character
  if (
    getPlatform() === 'macos' &&
    !event.meta &&
    !event.ctrl &&
    isMacosOptionChar(input)
  ) {
    input = MACOS_OPTION_META_CHARS[input]
    meta = true
  }
  const keyName =
    KEY_NAMES[event.name] ?? (input.length === 1 ? input.toLowerCase() : null)
  if (!keyName) return null

  // A lone uppercase letter counts as shifted even without the shift flag,
  // so "G" matches a "shift+g" binding.
  const shift =
    event.shift ||
    (input.length === 1 &&
      input !== input.toLowerCase() &&
      input === input.toUpperCase())

  return {
    key: keyName,
    ctrl: event.ctrl,
    alt: meta,
    shift,
    meta,
    super: event.superKey,
  }
}

/**
 * Compare two ParsedKeystrokes for equality. Collapses alt/meta into
 * one logical modifier — legacy terminals can't distinguish them, so
 * "alt+k" and "meta+k" are the same key.
 * Super (cmd/win) is distinct — only arrives via kitty keyboard protocol.
 */
export function keystrokesEqual(
  a: ParsedKeystroke,
  b: ParsedKeystroke,
): boolean {
  return (
    a.key === b.key &&
    a.ctrl === b.ctrl &&
    a.shift === b.shift &&
    (a.alt || a.meta) === (b.alt || b.meta) &&
    a.super === b.super
  )
}

/**
 * Check if a chord prefix matches the beginning of a binding's chord.
 */
function chordPrefixMatches(
  prefix: ParsedKeystroke[],
  binding: ParsedBinding,
): boolean {
  if (prefix.length >= binding.chord.length) return false
  for (let i = 0; i < prefix.length; i++) {
    const prefixKey = prefix[i]
    const bindingKey = binding.chord[i]
    if (!prefixKey || !bindingKey) return false
    if (!keystrokesEqual(prefixKey, bindingKey)) return false
  }
  return true
}

/**
 * Check if a full chord matches a binding's chord.
 */
function chordExactlyMatches(
  chord: ParsedKeystroke[],
  binding: ParsedBinding,
): boolean {
  if (chord.length !== binding.chord.length) return false
  for (let i = 0; i < chord.length; i++) {
    const chordKey = chord[i]
    const bindingKey = binding.chord[i]
    if (!chordKey || !bindingKey) return false
    if (!keystrokesEqual(chordKey, bindingKey)) return false
  }
  return true
}

/**
 * Resolve a key with chord state support.
 *
 * This function handles multi-keystroke chord bindings like "ctrl+k ctrl+s".
 *
 * @param event - The key event: a KeyboardEvent or an object of its shape
 * @param activeContexts - Array of currently active contexts
 * @param bindings - All parsed bindings
 * @param pending - Current chord state (null if not in a chord)
 * @returns Resolution result with chord state
 */
export function resolveKeyWithChordState(
  event: KeystrokeEvent,
  activeContexts: KeybindingContextName[],
  bindings: ParsedBinding[],
  pending: ParsedKeystroke[] | null,
): ChordResolveResult {
  // Cancel chord on escape
  if (event.name === 'escape' && pending !== null) {
    return { type: 'chord_cancelled' }
  }

  // Build current keystroke
  const currentKeystroke = buildKeystroke(event)
  if (!currentKeystroke) {
    if (pending !== null) {
      return { type: 'chord_cancelled' }
    }
    return { type: 'none' }
  }

  // Build the full chord sequence to test
  const testChord = pending
    ? [...pending, currentKeystroke]
    : [currentKeystroke]

  // Filter bindings by active contexts (Set lookup: O(n) instead of O(n·m))
  const ctxSet = new Set(activeContexts)
  const contextBindings = bindings.filter(b => ctxSet.has(b.context))

  // Check if this could be a prefix for longer chords. Group by chord
  // string so a later null-override shadows the default it unbinds —
  // otherwise null-unbinding `ctrl+x ctrl+k` still makes `ctrl+x` enter
  // chord-wait and the single-key binding on the prefix never fires.
  const chordWinners = new Map<string, string | null>()
  for (const binding of contextBindings) {
    if (
      binding.chord.length > testChord.length &&
      chordPrefixMatches(testChord, binding)
    ) {
      chordWinners.set(chordToString(binding.chord), binding.action)
    }
  }
  let hasLongerChords = false
  for (const action of chordWinners.values()) {
    if (action !== null) {
      hasLongerChords = true
      break
    }
  }

  // If this keystroke could start a longer chord, prefer that
  // (even if there's an exact single-key match)
  if (hasLongerChords) {
    return { type: 'chord_started', pending: testChord }
  }

  // Check for exact matches (last one wins)
  let exactMatch: ParsedBinding | undefined
  for (const binding of contextBindings) {
    if (chordExactlyMatches(testChord, binding)) {
      exactMatch = binding
    }
  }

  if (exactMatch) {
    if (exactMatch.action === null) {
      return { type: 'unbound' }
    }
    return { type: 'match', action: exactMatch.action }
  }

  // No match and no potential longer chords
  if (pending !== null) {
    return { type: 'chord_cancelled' }
  }

  return { type: 'none' }
}

/**
 * Like resolveKeyWithChordState, for DOM scopes listed by priority: of the
 * bindings of the whole key sequence, the one of the first scope that has one
 * wins.
 */
export function resolveKeyInScopes(
  event: KeystrokeEvent,
  scopes: KeybindingContextName[],
  bindings: ParsedBinding[],
  pending: ParsedKeystroke[] | null,
): ChordResolveResult {
  if (event.name === 'escape' && pending !== null) {
    return { type: 'chord_cancelled' }
  }

  const currentKeystroke = buildKeystroke(event)
  if (!currentKeystroke) {
    if (pending !== null) {
      return { type: 'chord_cancelled' }
    }
    return { type: 'none' }
  }

  const testChord = pending
    ? [...pending, currentKeystroke]
    : [currentKeystroke]
  const scopeSet = new Set(scopes)
  // The longer chords the keys could start, and the exact binding of each scope
  const chordWinners = new Map<string, string | null>()
  const exactMatches = new Map<KeybindingContextName, ParsedBinding>()
  for (const binding of bindings) {
    if (!scopeSet.has(binding.context)) continue
    if (binding.chord.length > testChord.length) {
      if (chordPrefixMatches(testChord, binding)) {
        chordWinners.set(chordToString(binding.chord), binding.action)
      }
    } else if (chordExactlyMatches(testChord, binding)) {
      exactMatches.set(binding.context, binding)
    }
  }
  for (const action of chordWinners.values()) {
    if (action !== null) {
      return { type: 'chord_started', pending: testChord }
    }
  }

  for (const scope of scopes) {
    const match = exactMatches.get(scope)
    if (match) {
      if (match.action === null) {
        return { type: 'unbound' }
      }
      return { type: 'match', action: match.action }
    }
  }

  if (pending !== null) {
    return { type: 'chord_cancelled' }
  }

  return { type: 'none' }
}
