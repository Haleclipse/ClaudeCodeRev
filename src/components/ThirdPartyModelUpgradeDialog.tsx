import React from 'react'
import { Box, Text } from '../ink.js'
import { ConfirmSelect } from './design-system/ConfirmSelect.js'
import { Dialog } from './design-system/Dialog.js'

type Props = {
  tierLabel: string
  fromName: string
  toName: string
  toProviderId: string
  onDone(accepted: boolean): void
}

export function ThirdPartyModelUpgradeDialog({
  tierLabel,
  fromName,
  toName,
  toProviderId,
  onDone,
}: Props): React.ReactNode {
  return (
    <Dialog
      title={`Newer ${tierLabel} model available`}
      color="permission"
      onCancel={() => onDone(false)}
    >
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text>
            Currently pinned: <Text bold>{fromName}</Text>
          </Text>
          <Text>
            Latest available: <Text bold>{toName}</Text>{' '}
            <Text dimColor>({toProviderId})</Text>
          </Text>
        </Box>
        <Text>
          Update settings to use {toName}?{' '}
          <Text dimColor>Claude Code will restart to apply.</Text>
        </Text>
        <ConfirmSelect
          onConfirm={() => onDone(true)}
          onCancel={() => onDone(false)}
        />
      </Box>
    </Dialog>
  )
}
