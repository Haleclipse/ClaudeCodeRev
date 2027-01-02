// `/extra-usage` was renamed to `/usage-credits`. The old name stays as a hidden
// alias that runs the new command and says so.

import React from 'react'
import { Box, Text } from '../../ink.js'
import type { LocalJSXCommandCall } from '../../types/command.js'

const RENAME_NOTICE = '/extra-usage is now /usage-credits'

export const call: LocalJSXCommandCall = async (onDone, context) => {
  const { call: usageCreditsCall } = await import('./extra-usage.js')
  const onDoneWithNotice: typeof onDone = (result, options) =>
    onDone(result ? `${RENAME_NOTICE}\n\n${result}` : RENAME_NOTICE, options)
  const view = await usageCreditsCall(onDoneWithNotice, context)
  if (view == null) return view
  return React.createElement(
    Box,
    { flexDirection: 'column' },
    React.createElement(Text, { dimColor: true }, RENAME_NOTICE),
    view,
  )
}

export const callNonInteractive = async () => {
  const { call: usageCreditsCall } = await import(
    './extra-usage-noninteractive.js'
  )
  const result = await usageCreditsCall()
  return {
    type: 'text' as const,
    value: `${RENAME_NOTICE}\n\n${result.value}`,
  }
}
