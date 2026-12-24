import * as React from 'react'
import { useState } from 'react'
import { call as extraUsageCall } from '../commands/extra-usage/extra-usage.js'
import { call as upgradeCall } from '../commands/upgrade/upgrade.js'
import { Box, Text } from '../ink.js'
import { logEvent } from '../services/analytics/index.js'
import type { ToolUseContext } from '../Tool.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../types/command.js'
import { isMaxUpsellHidden } from '../utils/planUpsell.js'
import { Select } from './CustomSelect/select.js'
import { Dialog } from './design-system/Dialog.js'

type Props = {
  onDone: LocalJSXCommandOnDone
  context: ToolUseContext & LocalJSXCommandContext
}

/**
 * Choices offered when the Pro plan Claude Code trial has ended: upgrade to
 * Max (unless hidden), or continue with extra usage. The chosen command's view
 * replaces the dialog.
 */
export function ProTrialExpiredDialog({
  onDone,
  context,
}: Props): React.ReactNode {
  const [subCommandJSX, setSubCommandJSX] = useState<React.ReactNode>(null)

  if (subCommandJSX) {
    return subCommandJSX
  }

  const options = [
    ...(isMaxUpsellHidden()
      ? []
      : [{ label: 'Upgrade to Max', value: 'upgrade' }]),
    {
      label: 'Add funds to continue with extra usage',
      value: 'extra-usage',
    },
  ]

  return (
    <Box flexDirection="column" gap={1}>
      <Box paddingX={1}>
        <Text color="error">Your Claude Code trial has ended.</Text>
      </Box>
      <Dialog title="What do you want to do?" onCancel={() => onDone()}>
        <Select
          options={options}
          onCancel={() => onDone()}
          onChange={value => {
            logEvent('tengu_pro_trial_expired_choice', {
              chose_upgrade: value === 'upgrade',
            })
            if (value === 'upgrade') {
              void upgradeCall(onDone, context).then(jsx =>
                setSubCommandJSX(jsx),
              )
            } else {
              void extraUsageCall(onDone, context).then(jsx =>
                setSubCommandJSX(jsx),
              )
            }
          }}
        />
      </Dialog>
    </Box>
  )
}
