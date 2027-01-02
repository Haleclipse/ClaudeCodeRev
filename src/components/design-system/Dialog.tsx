import React, { useContext, useLayoutEffect, useRef, useState } from 'react'
import { ModalContext } from '../../context/modalContext.js'
import {
  type ExitState,
  useExitOnCtrlCDWithKeybindings,
} from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import measureElement from '../../ink/measure-element.js'
import { Box, type DOMElement, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import type { Theme } from '../../utils/theme.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Byline } from './Byline.js'
import { KeyboardShortcutHint } from './KeyboardShortcutHint.js'
import { Pane } from './Pane.js'

type DialogProps = {
  title: React.ReactNode
  /** Dim text at the right end of the title row, cut at its start if long. */
  titleEnd?: React.ReactNode
  subtitle?: React.ReactNode
  children: React.ReactNode
  onCancel: () => void
  color?: keyof Theme
  hideInputGuide?: boolean
  hideBorder?: boolean
  /**
   * Custom input guide content. A function receives exitState for Ctrl+C/D
   * pending display; a node is shown while no exit is pending.
   */
  inputGuide?: React.ReactNode | ((exitState: ExitState) => React.ReactNode)
  /**
   * Controls whether Dialog's built-in confirm:no (Esc/n) and app:exit/interrupt
   * (Ctrl-C/D) keybindings are active. Set to `false` while an embedded text
   * field is being edited so those keys reach the field instead of being
   * consumed by Dialog. TextInput has its own ctrl+c/d handlers (cancel on
   * press, delete-forward on ctrl+d with text). Defaults to `true`.
   */
  isCancelActive?: boolean
}

export function Dialog({
  title,
  titleEnd,
  subtitle,
  children,
  onCancel,
  color = 'permission',
  hideInputGuide,
  hideBorder,
  inputGuide,
  isCancelActive = true,
}: DialogProps): React.ReactNode {
  const exitState = useExitOnCtrlCDWithKeybindings(
    undefined,
    undefined,
    isCancelActive,
  )

  // Use configurable keybinding for ESC to cancel.
  // isCancelActive lets consumers (e.g. ElicitationDialog) disable this while
  // an embedded TextInput is focused, so that keys like 'n' reach the field
  // instead of being consumed here.
  useKeybinding('confirm:no', onCancel, {
    context: 'Confirmation',
    isActive: isCancelActive,
  })

  // Inside the modal pane, the rows available to the content exclude the title
  // block, the gap under it and the input guide
  const modalContext = useContext(ModalContext)
  const titleRef = useRef<DOMElement>(null)
  const [titleHeight, setTitleHeight] = useState(subtitle ? 2 : 1)
  useLayoutEffect(() => {
    if (!modalContext || !titleRef.current) return
    const height = measureElement(titleRef.current).height
    if (height !== titleHeight) setTitleHeight(height)
  })
  const reservedRows = titleHeight + 1 + (hideInputGuide ? 0 : 2)
  const childModalContext = modalContext
    ? { ...modalContext, rows: Math.max(0, modalContext.rows - reservedRows) }
    : null

  const guide =
    typeof inputGuide === 'function' ? (
      inputGuide(exitState)
    ) : exitState.pending ? (
      <Text>Press {exitState.keyName} again to exit</Text>
    ) : (
      (inputGuide ?? (
        <Byline>
          <KeyboardShortcutHint chord="enter" action="confirm" />
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Confirmation"
            fallback="Esc"
            description="cancel"
          />
        </Byline>
      ))
    )

  const content = (
    <>
      <Box flexDirection="column" gap={1}>
        <Box ref={titleRef} flexDirection="column">
          {titleEnd ? (
            <Box justifyContent="space-between" gap={2}>
              <Text bold color={color}>
                {title}
              </Text>
              <Text dimColor wrap="truncate-start">
                {titleEnd}
              </Text>
            </Box>
          ) : (
            <Text bold color={color}>
              {title}
            </Text>
          )}
          {subtitle && <Text dimColor>{subtitle}</Text>}
        </Box>
        <ModalContext value={childModalContext}>
          {children}
        </ModalContext>
      </Box>
      {!hideInputGuide && (
        <Box marginTop={1}>
          <Text dimColor italic>
            {guide}
          </Text>
        </Box>
      )}
    </>
  )

  if (hideBorder) {
    return <Box flexDirection="column">{content}</Box>
  }

  return <Pane color={color}>{content}</Pane>
}
