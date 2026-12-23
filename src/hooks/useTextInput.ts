import { isInputModeCharacter } from 'src/components/PromptInput/inputModes.js'
import { useNotifications } from 'src/context/notifications.js'
import { markBackslashReturnUsed } from '../commands/terminalSetup/terminalSetup.js'
import {
  getLastKill,
  type KillRingStore,
  peekYankPop,
  useKillRing,
} from '../context/killRing.js'
import { addToHistory } from '../history.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import type {
  InlineGhostText,
  TextInputState,
} from '../types/textInputTypes.js'
import { Cursor } from '../utils/Cursor.js'
import { env } from '../utils/env.js'
import { isFullscreenEnvEnabled } from '../utils/fullscreen.js'
import type { ImageDimensions } from '../utils/imageResizer.js'
import { isModifierPressed, prewarmModifiers } from '../utils/modifiers.js'
import { useDoublePress } from './useDoublePress.js'

type MaybeCursor = void | Cursor
type InputHandler = (input: string) => MaybeCursor
type InputMapper = (input: string) => MaybeCursor
const NOOP_HANDLER: InputHandler = () => {}
function mapInput(input_map: Array<[string, InputHandler]>): InputMapper {
  const map = new Map(input_map)
  return function (input: string): MaybeCursor {
    return (map.get(input) ?? NOOP_HANDLER)(input)
  }
}

// Keydown keys that never edit the text (handleKeyDown leaves them unhandled).
const IGNORED_KEYDOWN_KEYS = new Set([
  'insert',
  'clear',
  'enter',
  'center',
  'undefined',
  'mouse',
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

export type UseTextInputProps = {
  value: string
  onChange: (value: string) => void
  onSubmit?: (value: string) => void
  onExit?: () => void
  onExitMessage?: (show: boolean, key?: string) => void
  /** Called on ← (without Shift) while the input is empty. */
  onLeftArrowOnEmpty?: () => void
  /**
   * When provided, ← on an empty input needs a second press: the first press
   * only calls this with `true`, and `false` when the double-press window ends.
   */
  onLeftArrowOnEmptyMessage?: (show: boolean) => void
  onHistoryUp?: () => void
  onHistoryDown?: () => void
  onHistoryReset?: () => void
  onClearInput?: () => void
  focus?: boolean
  mask?: string
  multiline?: boolean
  cursorChar: string
  highlightPastedText?: boolean
  invert: (text: string) => string
  themeText: (text: string) => string
  columns: number
  onImagePaste?: (
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void
  disableCursorMovementForUpDownKeys?: boolean
  disableEscapeDoublePress?: boolean
  maxVisibleLines?: number
  externalOffset: number
  onOffsetChange: (offset: number) => void
  inputFilter?: (input: string, key: KeyboardEvent) => string
  inlineGhostText?: InlineGhostText
  dim?: (text: string) => string
  killRing?: KillRingStore
  /** Other end of the VISUAL mode selection; highlights the range to it. */
  selectionAnchor?: number | null
  /** Extend the selection highlight to whole logical lines. */
  selectionLinewise?: boolean
}

export function useTextInput({
  value: originalValue,
  onChange,
  onSubmit,
  onExit,
  onExitMessage,
  onLeftArrowOnEmpty,
  onLeftArrowOnEmptyMessage,
  onHistoryUp,
  onHistoryDown,
  onHistoryReset,
  onClearInput,
  mask = '',
  multiline = false,
  cursorChar,
  invert,
  columns,
  onImagePaste: _onImagePaste,
  disableCursorMovementForUpDownKeys = false,
  disableEscapeDoublePress = false,
  maxVisibleLines,
  externalOffset,
  onOffsetChange,
  inputFilter,
  inlineGhostText,
  dim,
  killRing: killRingProp,
  selectionAnchor,
  selectionLinewise = false,
}: UseTextInputProps): TextInputState {
  const contextKillRing = useKillRing()
  const killRing = killRingProp ?? contextKillRing
  // Pre-warm the modifiers module for Apple Terminal (has internal guard, safe to call multiple times)
  if (env.terminal === 'Apple_Terminal') {
    prewarmModifiers()
  }

  const offset = externalOffset
  const setOffset = onOffsetChange
  // Reassigned after every edit in handleKeyDown, so later keys in the same
  // input batch (before a re-render) see the updated text.
  let cursor = Cursor.fromText(originalValue, columns, offset)
  // Set when Enter submits; the local cursor is then reset to empty text.
  let submitted = false
  const { addNotification, removeNotification } = useNotifications()

  const handleCtrlC = useDoublePress(
    show => {
      onExitMessage?.(show, 'Ctrl-C')
    },
    () => onExit?.(),
    () => {
      if (originalValue) {
        onChange('')
        setOffset(0)
        onHistoryReset?.()
      }
    },
  )

  // NOTE(keybindings): This escape handler is intentionally NOT migrated to the keybindings system.
  // It's a text-level double-press escape for clearing input, not an action-level keybinding.
  // Double-press Esc clears the input and saves to history - this is text editing behavior,
  // not dialog dismissal, and needs the double-press safety mechanism.
  const handleEscape = useDoublePress(
    (show: boolean) => {
      if (!originalValue || !show) {
        return
      }
      addNotification({
        key: 'escape-again-to-clear',
        text: 'Esc again to clear',
        priority: 'immediate',
        timeoutMs: 1000,
      })
    },
    () => {
      // Remove the "Esc again to clear" notification immediately
      removeNotification('escape-again-to-clear')
      onClearInput?.()
      if (originalValue) {
        // Track double-escape usage for feature discovery
        // Save to history before clearing
        if (originalValue.trim() !== '') {
          addToHistory(originalValue)
        }
        onChange('')
        setOffset(0)
        onHistoryReset?.()
      }
    },
  )

  const handleEmptyCtrlD = useDoublePress(
    show => {
      if (originalValue !== '') {
        return
      }
      onExitMessage?.(show, 'Ctrl-D')
    },
    () => {
      if (originalValue !== '') {
        return
      }
      onExit?.()
    },
  )

  const handleEmptyLeftArrow = useDoublePress(
    show => onLeftArrowOnEmptyMessage?.(show),
    () => onLeftArrowOnEmpty?.(),
  )

  // Left arrow and Ctrl+B; on an empty input they trigger onLeftArrowOnEmpty
  // (after a double press when there is a message for the first one)
  function moveLeft(): Cursor {
    if (onLeftArrowOnEmpty && cursor.text === '') {
      if (onLeftArrowOnEmptyMessage) handleEmptyLeftArrow()
      else onLeftArrowOnEmpty()
      return cursor
    }
    return cursor.left()
  }

  function handleCtrlD(): MaybeCursor {
    if (cursor.text === '') {
      // When input is empty, handle double-press
      handleEmptyCtrlD()
      return cursor
    }
    // When input is not empty, delete forward like iPython
    return cursor.del()
  }

  function killToLineEnd(): Cursor {
    const { cursor: newCursor, killed } = cursor.deleteToLineEnd()
    killRing.dispatch({ type: 'kill', text: killed, direction: 'append' })
    return newCursor
  }

  function killToLineStart(): Cursor {
    const { cursor: newCursor, killed } = cursor.deleteToLineStart()
    killRing.dispatch({ type: 'kill', text: killed, direction: 'prepend' })
    if (killed.length >= 3) {
      addNotification({
        key: 'kill-paste-hint',
        text: 'Ctrl+Y to paste deleted text',
        priority: 'immediate',
        timeoutMs: 5000,
      })
    }
    return newCursor
  }

  function killWordBefore(): Cursor {
    const { cursor: newCursor, killed } = cursor.deleteWordBefore()
    killRing.dispatch({ type: 'kill', text: killed, direction: 'prepend' })
    return newCursor
  }

  function yank(): Cursor {
    const text = getLastKill(killRing.state)
    if (text.length > 0) {
      const startOffset = cursor.offset
      const newCursor = cursor.insert(text)
      killRing.dispatch({ type: 'yank', start: startOffset, length: text.length })
      return newCursor
    }
    return cursor
  }

  function handleYankPop(): Cursor {
    const popResult = peekYankPop(killRing.state)
    if (!popResult) {
      return cursor
    }
    const { text, start, length } = popResult
    killRing.dispatch({ type: 'yankPop' })
    // Replace the previously yanked text with the new one
    const before = cursor.text.slice(0, start)
    const after = cursor.text.slice(start + length)
    const newText = before + text + after
    const newOffset = start + text.length
    killRing.dispatch({ type: 'updateYankLength', length: text.length })
    return Cursor.fromText(newText, columns, newOffset)
  }

  const handleCtrl = mapInput([
    ['a', () => cursor.startOfLogicalLine()],
    ['b', moveLeft],
    [
      'c',
      () => {
        handleCtrlC()
        return cursor
      },
    ],
    ['d', handleCtrlD],
    ['e', () => cursor.endOfLogicalLine()],
    ['f', () => cursor.right()],
    ['h', () => cursor.deleteTokenBefore() ?? cursor.backspace()],
    ['k', killToLineEnd],
    ['n', () => downOrHistoryDown()],
    ['p', () => upOrHistoryUp()],
    ['u', killToLineStart],
    ['w', killWordBefore],
    ['y', yank],
  ])

  const handleMeta = mapInput([
    ['b', () => cursor.prevWord()],
    ['f', () => cursor.nextWord()],
    ['d', () => cursor.deleteWordAfter()],
    ['y', handleYankPop],
  ])

  function handleEnter({ meta, shift }: { meta: boolean; shift: boolean }) {
    if (
      multiline &&
      cursor.offset > 0 &&
      cursor.text[cursor.offset - 1] === '\\'
    ) {
      // Track that the user has used backslash+return
      markBackslashReturnUsed()
      return cursor.backspace().insert('\n')
    }
    // Meta+Enter or Shift+Enter inserts a newline
    if (meta || shift) {
      return cursor.insert('\n')
    }
    // Apple Terminal doesn't support custom Shift+Enter keybindings,
    // so we use native macOS modifier detection to check if Shift is held
    if (env.terminal === 'Apple_Terminal' && isModifierPressed('shift')) {
      return cursor.insert('\n')
    }
    if (onSubmit) {
      onSubmit(cursor.text)
      submitted = true
    }
    return cursor
  }

  function upOrHistoryUp() {
    if (disableCursorMovementForUpDownKeys) {
      onHistoryUp?.()
      return cursor
    }
    // Try to move by wrapped lines first
    const cursorUp = cursor.up()
    if (!cursorUp.equals(cursor)) {
      return cursorUp
    }

    // If we can't move by wrapped lines and this is multiline input,
    // try to move by logical lines (to handle paragraph boundaries)
    if (multiline) {
      const cursorUpLogical = cursor.upLogicalLine()
      if (!cursorUpLogical.equals(cursor)) {
        return cursorUpLogical
      }
    }

    // Can't move up at all - trigger history navigation
    onHistoryUp?.()
    return cursor
  }
  function downOrHistoryDown() {
    if (disableCursorMovementForUpDownKeys) {
      onHistoryDown?.()
      return cursor
    }
    // Try to move by wrapped lines first
    const cursorDown = cursor.down()
    if (!cursorDown.equals(cursor)) {
      return cursorDown
    }

    // If we can't move by wrapped lines and this is multiline input,
    // try to move by logical lines (to handle paragraph boundaries)
    if (multiline) {
      const cursorDownLogical = cursor.downLogicalLine()
      if (!cursorDownLogical.equals(cursor)) {
        return cursorDownLogical
      }
    }

    // Can't move down at all - trigger history navigation
    onHistoryDown?.()
    return cursor
  }

  // Kill / yank / key mapping for handleKeyDown (focus-based onKeyDown).
  function isKillKeyDown(e: KeyboardEvent): boolean {
    if (e.ctrl && (e.key === 'k' || e.key === 'u' || e.key === 'w')) {
      return true
    }
    if (e.key === 'backspace' && (e.meta || e.superKey || e.ctrl)) {
      return true
    }
    if (e.key === 'delete' && (e.meta || e.superKey)) {
      return true
    }
    return false
  }

  function isYankKeyDown(e: KeyboardEvent): boolean {
    return (e.ctrl || e.meta) && e.key === 'y'
  }

  // Returns the next cursor, or undefined when the key is not handled here.
  // `text` is the (possibly filtered) key text to insert.
  function mapKeyDown(e: KeyboardEvent, text: string): Cursor | undefined {
    switch (e.name) {
      case 'escape':
        if (disableEscapeDoublePress) return
        handleEscape()
        return cursor
      case 'left':
        if (e.superKey) return cursor.startOfLine()
        if (e.ctrl || e.meta || e.fn) return cursor.prevWord()
        if (e.shift) return cursor.left()
        return moveLeft()
      case 'right':
        if (e.superKey) return cursor.endOfLine()
        if (e.ctrl || e.meta || e.fn) return cursor.nextWord()
        return cursor.right()
      case 'up':
        if (e.shift || e.ctrl || e.meta) return
        return upOrHistoryUp()
      case 'down':
        if (e.shift || e.ctrl || e.meta) return
        return downOrHistoryDown()
      case 'backspace':
        if (e.superKey) return killToLineStart()
        if (e.meta || e.ctrl) return killWordBefore()
        return cursor.deleteTokenBefore() ?? cursor.backspace()
      case 'delete':
        if (e.superKey) return killToLineEnd()
        if (e.meta) return killToLineEnd()
        return cursor.del()
      case 'home':
        if (e.ctrl) return
        return cursor.startOfLine()
      case 'end':
        if (e.ctrl) return
        return cursor.endOfLine()
      case 'pagedown':
        // In fullscreen mode PgUp/PgDn scroll the message viewport.
        if (isFullscreenEnvEnabled() || e.ctrl) return
        return cursor.endOfLine()
      case 'pageup':
        if (isFullscreenEnvEnabled() || e.ctrl) return
        return cursor.startOfLine()
      case 'return':
        if (e.ctrl) return
        return handleEnter(e)
      case 'enter':
        // Ctrl+J (LF) inserts a newline
        return cursor.insert('\n')
      case 'tab':
        return
    }
    if (e.ctrl) return handleCtrl(e.key) as Cursor | undefined
    if (e.meta) return handleMeta(e.key) as Cursor | undefined
    if (IGNORED_KEYDOWN_KEYS.has(e.name)) return
    if (text.length === 0) return
    if (cursor.isAtStart() && isInputModeCharacter(text)) {
      return cursor.insert(text).left()
    }
    return cursor.insert(text)
  }

  function handleKeyDown(e: KeyboardEvent): void {
    // Apply filter if provided
    const filteredKey = inputFilter ? inputFilter(e.key, e) : e.key

    // If the key was filtered out, do nothing
    if (filteredKey === '' && e.key !== '') {
      e.preventDefault()
      return
    }

    // Any key that is neither a kill nor a yank ends the kill accumulation
    // and the yank-pop chain
    if (!isKillKeyDown(e) && !isYankKeyDown(e)) {
      killRing.dispatch({ type: 'interrupt' })
    }
    const nextCursor = mapKeyDown(e, filteredKey)
    if (nextCursor === undefined) return
    e.preventDefault()
    if (!cursor.equals(nextCursor)) {
      if (cursor.text !== nextCursor.text) {
        onChange(nextCursor.text)
      }
      setOffset(nextCursor.offset)
      cursor = nextCursor
    }
    if (submitted) {
      submitted = false
      cursor = Cursor.fromText('', columns, 0)
    }
  }

  // Prepare ghost text for rendering - validate insertPosition matches current
  // cursor offset to prevent stale ghost text from a previous keystroke causing
  // a one-frame jitter (ghost text state is updated via useEffect after render)
  const ghostTextForRender =
    inlineGhostText && dim && inlineGhostText.insertPosition === offset
      ? { text: inlineGhostText.text, dim }
      : undefined

  const cursorPos = cursor.getPosition()

  return {
    handleKeyDown,
    renderedValue: cursor.render(
      cursorChar,
      mask,
      invert,
      ghostTextForRender,
      maxVisibleLines,
      selectionAnchor ?? undefined,
      selectionLinewise,
    ),
    offset,
    setOffset,
    cursorLine: cursorPos.line - cursor.getViewportStartLine(maxVisibleLines),
    cursorColumn: cursorPos.column,
    viewportCharOffset: cursor.getViewportCharOffset(maxVisibleLines),
    viewportCharEnd: cursor.getViewportCharEnd(maxVisibleLines),
  }
}
