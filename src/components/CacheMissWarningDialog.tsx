import * as React from 'react'
import { getTotalOutputTokens } from '../bootstrap/state.js'
import { renderModelLabel } from '../commands/model/setModel.js'
import { Box, Text } from '../ink.js'
import { useSetAppState } from '../state/appStoreContext.js'
import type { AppState } from '../state/AppStateStore.js'
import type { EffortValue } from '../utils/effort.js'
import { ConfirmSelect } from './design-system/ConfirmSelect.js'
import { Dialog } from './design-system/Dialog.js'

/**
 * Ask before a model or effort level change that makes the next request re-read
 * the cached conversation.
 */
export function CacheMissWarningDialog({
  kind,
  model,
  effort,
  onConfirm,
  onCancel,
}: {
  kind: 'model' | 'effort'
  /** The model to switch to, when kind is 'model' */
  model: string | null
  /** The effort level to switch to, when kind is 'effort' */
  effort: EffortValue | undefined
  onConfirm: () => void
  onCancel: () => void
}): React.ReactNode {
  const setAppState = useSetAppState()
  const isModel = kind === 'model'
  const title = isModel ? 'Switch model?' : 'Change effort level?'
  const subject = isModel ? 'model' : 'effort level'
  const label = isModel ? renderModelLabel(model) : String(effort ?? 'auto')

  function handleConfirm(): void {
    setAppState(recordCacheMissAck)
    onConfirm()
  }

  return (
    <Dialog
      title={title}
      subtitle="Your next response will be slower and use more tokens"
      color="warning"
      onCancel={onCancel}
      hideInputGuide
    >
      <Box flexDirection="column" gap={1} marginBottom={1}>
        <Text>
          This conversation is cached for the current {subject}. Switching to{' '}
          <Text bold>{label}</Text> means the full history gets re-read on your
          next message.
        </Text>
        <ConfirmSelect
          confirmLabel={`Yes, switch to ${label}`}
          cancelLabel="No, go back"
          onConfirm={handleConfirm}
          onCancel={onCancel}
        />
      </Box>
    </Dialog>
  )
}

/** Record that the user accepted losing the prompt cache at this point. */
export function recordCacheMissAck(prev: AppState): AppState {
  return { ...prev, cacheMissAckedAtOutputTokens: getTotalOutputTokens() }
}
