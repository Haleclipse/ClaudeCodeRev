import { feature } from 'bun:bundle'
import chalk from 'chalk'
import React, { useMemo } from 'react'
import { useVoiceState } from '../context/voice.js'
import { useClipboardImageHint } from '../hooks/useClipboardImageHint.js'
import { useTextInput } from '../hooks/useTextInput.js'
import { useVoiceCursor } from '../hooks/useVoiceCursor.js'
import { invertText } from '../ink/colorize.js'
import { Box, color, useTerminalFocus, useTheme } from '../ink.js'
import type { BaseTextInputProps } from '../types/textInputTypes.js'
import { isNativeCursorEnabled } from '../utils/nativeCursor.js'
import type { TextHighlight } from '../utils/textHighlighting.js'
import { BaseTextInput } from './BaseTextInput.js'

export type Props = BaseTextInputProps & {
  highlights?: TextHighlight[]
}

export default function TextInput(props: Props): React.ReactNode {
  const [theme] = useTheme()
  const isTerminalFocused = useTerminalFocus()
  // Hoisted to mount-time — this component re-renders on every keystroke.
  const nativeCursor = useMemo(isNativeCursorEnabled, [])
  const voiceState = feature('VOICE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useVoiceState(s => s.voiceState)
    : ('idle' as const)
  const isVoiceRecording = voiceState === 'recording'

  const [animRef, voiceCursor] = feature('VOICE_MODE')
    ? // biome-ignore lint/correctness/useHookAtTopLevel: feature() is a compile-time constant
      useVoiceCursor()
    : [() => {}, null]

  // Show hint when terminal regains focus and clipboard has an image
  useClipboardImageHint(isTerminalFocused, !!props.onImagePaste)

  // Cursor invert function: mini waveform during voice recording, no-op with
  // the native cursor, SGR inverse otherwise. No warmup pulse — the ~120ms
  // warmup window is too short for a 1s-period pulse to register, and
  // driving TextInput re-renders at 50ms during warmup (while spaces
  // are simultaneously arriving every 30-80ms) causes visible stutter.
  const invert: (text: string) => string = !isTerminalFocused
    ? (text: string) => text
    : voiceCursor
      ? () => chalk.hex(voiceCursor.hex)(voiceCursor.char)
      : nativeCursor
        ? (text: string) => text
        : invertText

  const textInputState = useTextInput({
    value: props.value,
    onChange: props.onChange,
    onSubmit: props.onSubmit,
    onExit: props.onExit,
    onExitMessage: props.onExitMessage,
    onLeftArrowOnEmpty: props.onLeftArrowOnEmpty,
    onLeftArrowOnEmptyMessage: props.onLeftArrowOnEmptyMessage,
    onHistoryReset: props.onHistoryReset,
    onHistoryUp: props.onHistoryUp,
    onHistoryDown: props.onHistoryDown,
    onClearInput: props.onClearInput,
    focus: props.focus,
    mask: props.mask,
    multiline: props.multiline,
    cursorChar: props.showCursor ? ' ' : '',
    highlightPastedText: props.highlightPastedText,
    invert,
    themeText: color('text', theme),
    columns: props.columns,
    maxVisibleLines: props.maxVisibleLines,
    onImagePaste: props.onImagePaste,
    disableCursorMovementForUpDownKeys:
      props.disableCursorMovementForUpDownKeys,
    disableEscapeDoublePress: props.disableEscapeDoublePress,
    externalOffset: props.cursorOffset,
    onOffsetChange: props.onChangeCursorOffset,
    inputFilter: props.inputFilter,
    inlineGhostText: props.inlineGhostText,
    dim: chalk.dim,
  })

  return (
    <Box ref={animRef}>
      <BaseTextInput
        inputState={textInputState}
        terminalFocus={isTerminalFocused}
        highlights={props.highlights}
        invert={invert}
        hidePlaceholderText={isVoiceRecording}
        cursorCellPainted={voiceCursor != null}
        {...props}
      />
    </Box>
  )
}
