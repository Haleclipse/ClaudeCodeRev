import * as React from 'react'
import { ConfirmSelect } from '../../components/design-system/ConfirmSelect.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { stopBackgroundSession } from '../../jobs/stopSession.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  return (
    <Dialog
      title="Stop this background session?"
      subtitle="Restart it from agents anytime."
      onCancel={() => onDone()}
    >
      <ConfirmSelect
        confirmLabel="Stop session"
        cancelLabel="Keep running"
        onConfirm={() => void stopBackgroundSession('stop_command')}
        onCancel={() => onDone()}
      />
    </Dialog>
  )
}
