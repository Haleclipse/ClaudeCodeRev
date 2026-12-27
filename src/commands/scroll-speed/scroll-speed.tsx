import * as React from 'react'
import { ScrollSpeedDialog } from '../../components/ScrollSpeedDialog.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import { withTimeout } from '../../utils/sleep.js'
import { readVSCodeScrollSensitivity } from '../terminalSetup/terminalSetup.js'

// Below this many messages the dialog asks for preview text to scroll over
const DEMO_RULER_MAX_MESSAGES = 20

export const call: LocalJSXCommandCall = async (onDone, context) => {
  const showDemoRuler = context.messages.length < DEMO_RULER_MAX_MESSAGES
  const editorSensitivity = await withTimeout(
    readVSCodeScrollSensitivity(),
    250,
    'VS Code settings read timed out',
  ).catch(() => null)
  return (
    <ScrollSpeedDialog
      onDone={onDone}
      showDemoRuler={showDemoRuler}
      editorSensitivity={editorSensitivity}
    />
  )
}
