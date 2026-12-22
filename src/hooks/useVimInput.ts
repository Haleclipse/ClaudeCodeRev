import { useCallback, useRef, useState } from 'react'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import type { VimInputState, VimMode } from '../types/textInputTypes.js'
import { Cursor } from '../utils/Cursor.js'
import { lastGrapheme } from '../utils/intl.js'
import {
  executeIndent,
  executeJoin,
  executeOpenLine,
  executeOperatorFind,
  executeOperatorMotion,
  executeOperatorTextObj,
  executeReplace,
  executeToggleCase,
  executeX,
  type OperatorContext,
} from '../vim/operators.js'
import { type TransitionContext, transition } from '../vim/transitions.js'
import {
  createInitialPersistentState,
  createInitialVimState,
  type PersistentState,
  type RecordedChange,
  type VimState,
} from '../vim/types.js'
import { type UseTextInputProps, useTextInput } from './useTextInput.js'

// Key names that carry no text; ignored in NORMAL mode instead of being fed to
// the vim state machine as characters.
const IGNORED_VIM_KEYS = new Set([
  'backspace',
  'delete',
  'tab',
  'home',
  'end',
  'pageup',
  'pagedown',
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

type UseVimInputProps = Omit<UseTextInputProps, 'inputFilter'> & {
  onModeChange?: (mode: VimMode) => void
  onUndo?: () => void
  inputFilter?: UseTextInputProps['inputFilter']
}

export function useVimInput(props: UseVimInputProps): VimInputState {
  const vimStateRef = useRef<VimState>(createInitialVimState())
  const [mode, setMode] = useState<VimMode>('INSERT')

  const persistentRef = useRef<PersistentState>(
    createInitialPersistentState(),
  )

  const { onModeChange, inputFilter } = props
  // inputFilter runs inside textInput.handleKeyDown; the wrapper also records
  // single typed characters in INSERT mode as insertedText. Vim-handled
  // paths that return without reaching textInput call inputFilter directly
  // (runInputFilter in handleVimKeyDown) so a stateful filter (e.g. lazy-
  // space-after-pill) doesn't stay armed across an Escape → NORMAL → INSERT
  // round-trip.
  const textInput = useTextInput({
    ...props,
    inputFilter: (input, key) => {
      const filtered = inputFilter ? inputFilter(input, key) : input
      const state = vimStateRef.current
      if (
        state.mode === 'INSERT' &&
        !key.ctrl &&
        !key.meta &&
        [...input].length === 1
      ) {
        vimStateRef.current = {
          mode: 'INSERT',
          insertedText: state.insertedText + filtered,
        }
      }
      return filtered
    },
  })

  const switchToInsertMode = useCallback(
    (offset?: number): void => {
      if (offset !== undefined) {
        textInput.setOffset(offset)
      }
      vimStateRef.current = { mode: 'INSERT', insertedText: '' }
      setMode('INSERT')
      onModeChange?.('INSERT')
    },
    [textInput, onModeChange],
  )

  const switchToNormalMode = useCallback((): void => {
    const current = vimStateRef.current
    if (current.mode === 'INSERT' && current.insertedText) {
      persistentRef.current.lastChange = {
        type: 'insert',
        text: current.insertedText,
      }
    }

    // Vim behavior: move cursor left by 1 when exiting insert mode
    // (unless at beginning of line or at offset 0)
    const offset = textInput.offset
    if (offset > 0 && props.value[offset - 1] !== '\n') {
      textInput.setOffset(offset - 1)
    }

    vimStateRef.current = { mode: 'NORMAL', command: { type: 'idle' } }
    setMode('NORMAL')
    onModeChange?.('NORMAL')
  }, [onModeChange, textInput, props.value])

  function createOperatorContext(
    cursor: Cursor,
    isReplay: boolean = false,
  ): OperatorContext {
    return {
      cursor,
      text: props.value,
      setText: (newText: string) => props.onChange(newText),
      setOffset: (offset: number) => textInput.setOffset(offset),
      enterInsert: (offset: number) => switchToInsertMode(offset),
      getRegister: () => persistentRef.current.register,
      setRegister: (content: string, linewise: boolean) => {
        persistentRef.current.register = content
        persistentRef.current.registerIsLinewise = linewise
      },
      getLastFind: () => persistentRef.current.lastFind,
      setLastFind: (type, char) => {
        persistentRef.current.lastFind = { type, char }
      },
      recordChange: isReplay
        ? () => {}
        : (change: RecordedChange) => {
            persistentRef.current.lastChange = change
          },
    }
  }

  function applyChange(
    change: RecordedChange,
    cursor: Cursor,
    ctx: OperatorContext,
  ): void {
    switch (change.type) {
      case 'insert':
        if (change.text) {
          const newCursor = cursor.insert(change.text)
          ctx.setText(newCursor.text)
          ctx.setOffset(newCursor.offset)
        }
        break

      case 'x':
        executeX(change.count, ctx)
        break

      case 'replace':
        executeReplace(change.char, change.count, ctx)
        break

      case 'toggleCase':
        executeToggleCase(change.count, ctx)
        break

      case 'indent':
        executeIndent(change.dir, change.count, ctx)
        break

      case 'join':
        executeJoin(change.count, ctx)
        break

      case 'openLine':
        executeOpenLine(change.direction, ctx)
        break

      case 'operator':
        executeOperatorMotion(change.op, change.motion, change.count, ctx)
        break

      case 'operatorFind':
        executeOperatorFind(
          change.op,
          change.find,
          change.char,
          change.count,
          ctx,
        )
        break

      case 'operatorTextObj':
        executeOperatorTextObj(
          change.op,
          change.scope,
          change.objType,
          change.count,
          ctx,
        )
        break
    }
  }

  function replayLastChange(): void {
    const change = persistentRef.current.lastChange
    if (!change) return

    const cursor = Cursor.fromText(props.value, props.columns, textInput.offset)
    applyChange(change, cursor, createOperatorContext(cursor, true))
  }

  // Feeds a multi-codepoint key (pasted or coalesced input) to the vim state
  // machine one character at a time. Once the state is INSERT, the remaining
  // text is inserted in one go. text / offset track the edits made so far.
  function handleMultiCharInput(input: string): void {
    let text = props.value
    let offset = textInput.offset
    const onDotRepeat = () => {
      const change = persistentRef.current.lastChange
      if (!change) return
      const cursor = Cursor.fromText(text, props.columns, offset)
      applyChange(change, cursor, {
        ...createOperatorContext(cursor, true),
        text,
        setText: (newText: string) => {
          text = newText
          props.onChange(newText)
        },
        setOffset: (newOffset: number) => {
          offset = newOffset
          textInput.setOffset(newOffset)
        },
        enterInsert: (newOffset: number) => {
          offset = newOffset
          switchToInsertMode(newOffset)
        },
      })
    }
    const chars = [...input]
    for (let i = 0; i < chars.length; i++) {
      if (vimStateRef.current.mode === 'INSERT') {
        const rest = chars.slice(i).join('')
        const newCursor = Cursor.fromText(text, props.columns, offset).insert(
          rest,
        )
        props.onChange(newCursor.text)
        textInput.setOffset(newCursor.offset)
        vimStateRef.current = {
          mode: 'INSERT',
          insertedText: vimStateRef.current.insertedText + rest,
        }
        return
      }
      const cursor = Cursor.fromText(text, props.columns, offset)
      const ctx: TransitionContext = {
        ...createOperatorContext(cursor, false),
        text,
        setText: (newText: string) => {
          text = newText
          props.onChange(newText)
        },
        setOffset: (newOffset: number) => {
          offset = newOffset
          textInput.setOffset(newOffset)
        },
        enterInsert: (newOffset: number) => {
          offset = newOffset
          switchToInsertMode(newOffset)
        },
        onDotRepeat,
      }
      const result = transition(vimStateRef.current.command, chars[i]!, ctx)
      if (result.execute) {
        result.execute()
      }
      if (vimStateRef.current.mode === 'NORMAL') {
        if (result.next) {
          vimStateRef.current = { mode: 'NORMAL', command: result.next }
        } else if (result.execute) {
          vimStateRef.current = { mode: 'NORMAL', command: { type: 'idle' } }
        }
      }
    }
  }

  // Keydown handler for focus-based onKeyDown. Keys the vim layer consumes
  // are preventDefault'ed; the rest go to textInput.handleKeyDown.
  function handleVimKeyDown(e: KeyboardEvent): void {
    const state = vimStateRef.current
    const cursor = Cursor.fromText(props.value, props.columns, textInput.offset)
    const runInputFilter = () => inputFilter?.(e.key, e)

    if (e.ctrl || e.meta) {
      textInput.handleKeyDown(e)
      return
    }

    // NOTE(keybindings): This escape handler is intentionally NOT migrated to the keybindings system.
    // It's vim's standard INSERT->NORMAL mode switch - a vim-specific behavior that should not be
    // configurable via keybindings. Vim users expect Esc to always exit INSERT mode.
    if (e.name === 'escape' && state.mode === 'INSERT') {
      runInputFilter()
      switchToNormalMode()
      if (!props.disableEscapeDoublePress) e.preventDefault()
      return
    }

    // Escape in NORMAL mode cancels any pending command (replace, operator, etc.)
    if (e.name === 'escape' && state.mode === 'NORMAL') {
      runInputFilter()
      vimStateRef.current = { mode: 'NORMAL', command: { type: 'idle' } }
      if (!props.disableEscapeDoublePress) e.preventDefault()
      return
    }

    // Pass Enter to base handler regardless of mode (allows submission from NORMAL)
    if (e.name === 'return') {
      textInput.handleKeyDown(e)
      return
    }

    if (state.mode === 'INSERT') {
      // Track inserted text for dot-repeat
      if (e.name === 'backspace' || e.name === 'delete') {
        if (state.insertedText.length > 0) {
          vimStateRef.current = {
            mode: 'INSERT',
            insertedText: state.insertedText.slice(
              0,
              -(lastGrapheme(state.insertedText).length || 1),
            ),
          }
        }
      }
      textInput.handleKeyDown(e)
      return
    }

    if (state.mode !== 'NORMAL') {
      return
    }

    // In idle state, delegate ↑/↓ to base handler for cursor movement
    // and history fallback.
    if (
      state.command.type === 'idle' &&
      (e.name === 'up' || e.name === 'down') &&
      !e.shift
    ) {
      textInput.handleKeyDown(e)
      return
    }

    runInputFilter()

    // In idle state, j on the last line / k on the first line fall through
    // to history navigation (like ↓/↑).
    if (state.command.type === 'idle') {
      if (e.key === 'j' && cursor.down().equals(cursor)) {
        if (!props.multiline || cursor.downLogicalLine().equals(cursor)) {
          props.onHistoryDown?.()
          e.preventDefault()
          return
        }
      }
      if (e.key === 'k' && cursor.up().equals(cursor)) {
        if (!props.multiline || cursor.upLogicalLine().equals(cursor)) {
          props.onHistoryUp?.()
          e.preventDefault()
          return
        }
      }
    }

    const ctx: TransitionContext = {
      ...createOperatorContext(cursor, false),
      onUndo: props.onUndo,
      onDotRepeat: replayLastChange,
    }

    // Backspace/Delete are only mapped in motion-expecting states. In
    // literal-char states (replace, find, operatorFind), mapping would turn
    // r+Backspace into "replace with h" and df+Delete into "delete to next x".
    // Delete additionally skips count state: in vim, N<Del> removes a count
    // digit rather than executing Nx; we don't implement digit removal but
    // should at least not turn a cancel into a destructive Nx.
    const expectsMotion =
      state.command.type === 'idle' ||
      state.command.type === 'count' ||
      state.command.type === 'operator' ||
      state.command.type === 'operatorCount'

    // Map arrow keys to vim motions in NORMAL mode
    let vimInput = e.key
    if (e.name === 'left') vimInput = 'h'
    else if (e.name === 'right') vimInput = 'l'
    else if (e.name === 'up') vimInput = 'k'
    else if (e.name === 'down') vimInput = 'j'
    else if (expectsMotion && e.name === 'backspace') vimInput = 'h'
    else if (
      expectsMotion &&
      state.command.type !== 'count' &&
      e.name === 'delete'
    )
      vimInput = 'x'
    else if (e.key === '' || IGNORED_VIM_KEYS.has(e.name)) return
    else if ([...e.key].length > 1) {
      handleMultiCharInput(e.key)
      e.preventDefault()
      return
    }

    const result = transition(state.command, vimInput, ctx)

    if (result.execute) {
      result.execute()
    }

    // Update command state (only if execute didn't switch to INSERT)
    if (vimStateRef.current.mode === 'NORMAL') {
      if (result.next) {
        vimStateRef.current = { mode: 'NORMAL', command: result.next }
      } else if (result.execute) {
        vimStateRef.current = { mode: 'NORMAL', command: { type: 'idle' } }
      }
    }

    if (
      e.key === '?' &&
      state.mode === 'NORMAL' &&
      state.command.type === 'idle'
    ) {
      props.onChange('?')
    }
    e.preventDefault()
  }

  const setModeExternal = useCallback(
    (newMode: VimMode) => {
      if (newMode === 'INSERT') {
        vimStateRef.current = { mode: 'INSERT', insertedText: '' }
      } else {
        vimStateRef.current = { mode: 'NORMAL', command: { type: 'idle' } }
      }
      setMode(newMode)
      onModeChange?.(newMode)
    },
    [onModeChange],
  )

  return {
    ...textInput,
    handleKeyDown: handleVimKeyDown,
    mode,
    setMode: setModeExternal,
  }
}
