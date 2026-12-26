import { type MutableRefObject, useCallback, useRef, useState } from 'react'
import {
  getLastKill,
  type KillRingStore,
  peekYankPop,
  useKillRing,
} from '../context/killRing.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import type { PasteEvent } from '../ink/events/paste-event.js'
import { Cursor } from '../utils/Cursor.js'
import { useTerminalSize } from './useTerminalSize.js'

type UseSearchInputOptions = {
  isActive: boolean
  onExit: () => void
  /** Esc + Ctrl+C abandon (distinct from onExit = Enter commit). When
   *  provided: single-Esc calls this directly (no clear-first-then-exit
   *  two-press). When absent: current behavior — Esc clears non-empty
   *  query, exits on empty; Ctrl+C silently swallowed (no switch case). */
  onCancel?: () => void
  onExitUp?: () => void
  columns?: number
  passthroughCtrlKeys?: string[]
  initialQuery?: string
  /** Backspace (and ctrl+h) on empty query calls onCancel ?? onExit — the
   *  less/vim "delete past the /" convention. Dialogs that want Esc-only
   *  cancel set this false so a held backspace doesn't eject the user. */
  backspaceExitsOnEmpty?: boolean
  /** Allow multi-line queries: a trailing `\` before Enter, or Shift/Meta+Enter,
   *  inserts a newline instead of submitting. */
  multiline?: boolean
  /** Called on Space while the query is empty (the space is not inserted). */
  onSpaceOnEmpty?: () => void
  /** Called on Tab while the query is empty. */
  onTabOnEmpty?: () => void
  killRing?: KillRingStore
}

type UseSearchInputReturn = {
  query: string
  queryRef: MutableRefObject<string>
  setQuery: (q: string) => void
  cursorOffset: number
  setCursorOffset: (offset: number) => void
  handleKeyDown: (e: KeyboardEvent) => void
  handlePaste: (e: PasteEvent) => void
}

function isKillKey(e: KeyboardEvent): boolean {
  if (e.ctrl && (e.key === 'k' || e.key === 'u' || e.key === 'w')) {
    return true
  }
  if (e.meta && e.key === 'backspace') {
    return true
  }
  return false
}

function isYankKey(e: KeyboardEvent): boolean {
  return (e.ctrl || e.meta) && e.key === 'y'
}

// Special key names that fall through the explicit handlers above the
// text-input branch (return/escape/arrows/home/end/tab/backspace/delete
// all early-return). Reject these so e.g. PageUp doesn't leak 'pageup'
// as literal text. The length>=1 check below is intentionally loose —
// batched input like stdin.write('abc') arrives as one multi-char e.key,
// matching the old useInput(input) behavior where cursor.insert(input)
// inserted the full chunk.
const UNHANDLED_SPECIAL_KEYS = new Set([
  'pageup',
  'pagedown',
  'insert',
  'wheelup',
  'wheeldown',
  'mouse',
  'clear',
  'enter',
  'f1',
  'f2',
  'f3',
  'f4',
  'f5',
  'f6',
  'f7',
  'f8',
  'f9',
  'f10',
  'f11',
  'f12',
])

export function useSearchInput({
  isActive,
  onExit,
  onCancel,
  onExitUp,
  columns,
  passthroughCtrlKeys = [],
  initialQuery = '',
  backspaceExitsOnEmpty = true,
  multiline = false,
  onSpaceOnEmpty,
  onTabOnEmpty,
  killRing: killRingProp,
}: UseSearchInputOptions): UseSearchInputReturn {
  const contextKillRing = useKillRing()
  const killRing = killRingProp ?? contextKillRing
  const { columns: terminalColumns } = useTerminalSize()
  const effectiveColumns = columns ?? terminalColumns
  const [query, setQueryValue] = useState(initialQuery)
  const [cursorOffset, setCursorOffsetValue] = useState(initialQuery.length)
  const queryRef = useRef(query)
  const cursorOffsetRef = useRef(cursorOffset)

  // The setters write queryRef / cursorOffsetRef synchronously; handleKeyDown
  // and handlePaste read the refs.
  const setQueryState = useCallback((q: string) => {
    queryRef.current = q
    setQueryValue(q)
  }, [])

  const setCursorOffset = useCallback((offset: number) => {
    cursorOffsetRef.current = offset
    setCursorOffsetValue(offset)
  }, [])

  const setQuery = useCallback(
    (q: string) => {
      setQueryState(q)
      setCursorOffset(q.length)
    },
    [setQueryState, setCursorOffset],
  )

  const handleKeyDown = (e: KeyboardEvent): void => {
    if (!isActive) return

    const query = queryRef.current
    const cursorOffset = cursorOffsetRef.current
    const cursor = Cursor.fromText(query, effectiveColumns, cursorOffset)

    // Check passthrough ctrl keys
    if (e.ctrl && passthroughCtrlKeys.includes(e.key.toLowerCase())) {
      return
    }

    // Any key that is neither a kill nor a yank ends the kill accumulation
    // and the yank-pop chain
    if (!isKillKey(e) && !isYankKey(e)) {
      killRing.dispatch({ type: 'interrupt' })
    }

    // Exit conditions
    if (e.name === 'return') {
      e.preventDefault()
      if (multiline) {
        // `\` + Enter: replace the backslash with a newline (same length,
        // so the cursor stays put)
        if (cursorOffset > 0 && query[cursorOffset - 1] === '\\') {
          setQueryState(
            query.slice(0, cursorOffset - 1) + '\n' + query.slice(cursorOffset),
          )
          return
        }
        if (e.shift || e.meta) {
          setQueryState(
            query.slice(0, cursorOffset) + '\n' + query.slice(cursorOffset),
          )
          setCursorOffset(cursorOffset + 1)
          return
        }
      }
      onExit()
      return
    }
    // A line feed is parsed as 'enter'; in multiline queries it inserts a
    // newline
    if (multiline && e.name === 'enter') {
      e.preventDefault()
      const newCursor = cursor.insert('\n')
      setQueryState(newCursor.text)
      setCursorOffset(newCursor.offset)
      return
    }
    if (e.name === 'down') {
      e.preventDefault()
      // Multiline queries use ↓ to move down a line
      if (multiline) {
        const down = cursor.down()
        if (!down.equals(cursor)) setCursorOffset(down.offset)
      } else {
        onExit()
      }
      return
    }
    if (e.name === 'up') {
      e.preventDefault()
      // Multiline queries use ↑ to move up a line, then exit above the first
      if (multiline) {
        const up = cursor.up()
        if (!up.equals(cursor)) {
          setCursorOffset(up.offset)
          return
        }
      }
      if (onExitUp) {
        onExitUp()
      }
      return
    }
    if (e.name === 'escape') {
      e.preventDefault()
      if (onCancel) {
        onCancel()
      } else if (query.length > 0) {
        setQueryState('')
        setCursorOffset(0)
      } else {
        onExit()
      }
      return
    }

    // Backspace/Delete
    if (e.name === 'backspace') {
      e.preventDefault()
      if (e.meta) {
        // Meta+Backspace: kill word before
        const { cursor: newCursor, killed } = cursor.deleteWordBefore()
        killRing.dispatch({ type: 'kill', text: killed, direction: 'prepend' })
        setQueryState(newCursor.text)
        setCursorOffset(newCursor.offset)
        return
      }
      if (query.length === 0) {
        // Backspace past the / — cancel (clear + snap back), not commit.
        // less: same. vim: deletes the / and exits command mode.
        if (backspaceExitsOnEmpty) (onCancel ?? onExit)()
        return
      }
      const newCursor = cursor.backspace()
      setQueryState(newCursor.text)
      setCursorOffset(newCursor.offset)
      return
    }

    if (e.name === 'delete') {
      e.preventDefault()
      const newCursor = cursor.del()
      setQueryState(newCursor.text)
      setCursorOffset(newCursor.offset)
      return
    }

    // Arrow keys with modifiers (word jump)
    if (e.name === 'left' && (e.ctrl || e.meta || e.fn)) {
      e.preventDefault()
      const newCursor = cursor.prevWord()
      setCursorOffset(newCursor.offset)
      return
    }
    if (e.name === 'right' && (e.ctrl || e.meta || e.fn)) {
      e.preventDefault()
      const newCursor = cursor.nextWord()
      setCursorOffset(newCursor.offset)
      return
    }

    // Plain arrow keys
    if (e.name === 'left') {
      e.preventDefault()
      const newCursor = cursor.left()
      setCursorOffset(newCursor.offset)
      return
    }
    if (e.name === 'right') {
      e.preventDefault()
      const newCursor = cursor.right()
      setCursorOffset(newCursor.offset)
      return
    }

    // Home/End
    if (e.name === 'home') {
      e.preventDefault()
      setCursorOffset(cursor.startOfLine().offset)
      return
    }
    if (e.name === 'end') {
      e.preventDefault()
      setCursorOffset(cursor.endOfLine().offset)
      return
    }

    // Ctrl key bindings
    if (e.ctrl) {
      e.preventDefault()
      switch (e.key.toLowerCase()) {
        case 'a':
          setCursorOffset(cursor.startOfLogicalLine().offset)
          return
        case 'e':
          setCursorOffset(cursor.endOfLogicalLine().offset)
          return
        case 'b':
          setCursorOffset(cursor.left().offset)
          return
        case 'f':
          setCursorOffset(cursor.right().offset)
          return
        case 'd': {
          if (query.length === 0) {
            ;(onCancel ?? onExit)()
            return
          }
          const newCursor = cursor.del()
          setQueryState(newCursor.text)
          setCursorOffset(newCursor.offset)
          return
        }
        case 'h': {
          if (query.length === 0) {
            if (backspaceExitsOnEmpty) (onCancel ?? onExit)()
            return
          }
          const newCursor = cursor.backspace()
          setQueryState(newCursor.text)
          setCursorOffset(newCursor.offset)
          return
        }
        case 'k': {
          const { cursor: newCursor, killed } = cursor.deleteToLineEnd()
          killRing.dispatch({ type: 'kill', text: killed, direction: 'append' })
          setQueryState(newCursor.text)
          setCursorOffset(newCursor.offset)
          return
        }
        case 'u': {
          const { cursor: newCursor, killed } = cursor.deleteToLineStart()
          killRing.dispatch({ type: 'kill', text: killed, direction: 'prepend' })
          setQueryState(newCursor.text)
          setCursorOffset(newCursor.offset)
          return
        }
        case 'w': {
          const { cursor: newCursor, killed } = cursor.deleteWordBefore()
          killRing.dispatch({ type: 'kill', text: killed, direction: 'prepend' })
          setQueryState(newCursor.text)
          setCursorOffset(newCursor.offset)
          return
        }
        case 'y': {
          const text = getLastKill(killRing.state)
          if (text.length > 0) {
            const startOffset = cursor.offset
            const newCursor = cursor.insert(text)
            killRing.dispatch({
              type: 'yank',
              start: startOffset,
              length: text.length,
            })
            setQueryState(newCursor.text)
            setCursorOffset(newCursor.offset)
          }
          return
        }
        case 'g':
        case 'c':
          // Cancel (abandon search). ctrl+g is less's cancel key. Only
          // fires if onCancel provided — otherwise falls through and
          // returns silently (11 call sites, most expect ctrl+c to no-op).
          if (onCancel) {
            onCancel()
            return
          }
      }
      return
    }

    // Meta key bindings
    if (e.meta) {
      e.preventDefault()
      switch (e.key.toLowerCase()) {
        case 'b':
          setCursorOffset(cursor.prevWord().offset)
          return
        case 'f':
          setCursorOffset(cursor.nextWord().offset)
          return
        case 'd': {
          const newCursor = cursor.deleteWordAfter()
          setQueryState(newCursor.text)
          setCursorOffset(newCursor.offset)
          return
        }
        case 'y': {
          const popResult = peekYankPop(killRing.state)
          if (popResult) {
            const { text, start, length } = popResult
            killRing.dispatch({ type: 'yankPop' })
            const before = query.slice(0, start)
            const after = query.slice(start + length)
            const newText = before + text + after
            const newOffset = start + text.length
            killRing.dispatch({
              type: 'updateYankLength',
              length: text.length,
            })
            setQueryState(newText)
            setCursorOffset(newOffset)
          }
          return
        }
      }
      return
    }

    // Tab: preventDefault so the focus manager doesn't treat it as focus
    // navigation; on an empty query it goes to `onTabOnEmpty`
    if (e.name === 'tab') {
      e.preventDefault()
      if (onTabOnEmpty && query === '') onTabOnEmpty()
      return
    }

    if (onSpaceOnEmpty && e.key === ' ' && query === '') {
      e.preventDefault()
      onSpaceOnEmpty()
      return
    }

    // Regular character input. Accepts multi-char e.key so batched writes
    // (stdin.write('abc') in tests, or paste outside bracketed-paste mode)
    // insert the full chunk — matching the old useInput behavior.
    if (e.key.length >= 1 && !UNHANDLED_SPECIAL_KEYS.has(e.name)) {
      e.preventDefault()
      const newCursor = cursor.insert(e.key)
      setQueryState(newCursor.text)
      setCursorOffset(newCursor.offset)
    }
  }

  // Paste: inserted at the cursor; multiline queries get \r\n and \r
  // normalized to \n, single-line queries keep only the first line.
  const handlePaste = (e: PasteEvent): void => {
    if (!isActive || e.text.length === 0) return
    e.preventDefault()
    const text = multiline
      ? e.text.replace(/\r\n|\r/g, '\n')
      : (e.text.split(/\r\n|\r|\n/, 2)[0] ?? '')
    if (text.length === 0) return
    const cursor = Cursor.fromText(
      queryRef.current,
      effectiveColumns,
      cursorOffsetRef.current,
    )
    const newCursor = cursor.insert(text)
    setQueryState(newCursor.text)
    setCursorOffset(newCursor.offset)
  }

  // Keys and pastes reach this hook only through handleKeyDown / handlePaste,
  // which callers attach to their focused <Box onKeyDown onPaste>.
  return {
    query,
    queryRef,
    setQuery,
    cursorOffset,
    setCursorOffset,
    handleKeyDown,
    handlePaste,
  }
}
