import React from 'react'
import { stopBackgroundSession } from '../jobs/stopSession.js'
import { Select } from './CustomSelect/select.js'
import { Dialog } from './design-system/Dialog.js'

type Props = {
  onDetach: () => void
  onCancel: () => void
}

/**
 * Exit confirmation of a background session: detach and leave it running, or
 * stop it.
 */
export function BackgroundSessionExitDialog({
  onDetach,
  onCancel,
}: Props): React.ReactNode {
  function handleChange(value: string): void {
    if (value === 'stop') {
      stopBackgroundSession('exit_dialog')
      return
    }
    onDetach()
  }

  return (
    <Dialog
      title="Leave background session"
      subtitle="This session keeps running after you detach."
      onCancel={onCancel}
    >
      <Select
        defaultFocusValue="detach"
        options={[
          {
            label: 'Detach',
            value: 'detach',
            description: 'Return to agents · reattach anytime',
          },
          {
            label: 'Stop session',
            value: 'stop',
            description: 'Ends the process · restart from agents anytime',
          },
        ]}
        onChange={handleChange}
      />
    </Dialog>
  )
}
