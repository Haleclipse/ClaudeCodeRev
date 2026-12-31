/**
 * Shows the dialogs requested over a dialog bus, the latest one on top.
 */
import * as React from 'react'
import { useEffect } from 'react'
import { Box } from '../ink.js'
import type { DialogBus } from './createDialogBus.js'
import { openDialogs, useTopDialog } from './openDialogs.js'
import { DIALOG_COMPONENTS, type DialogComponent } from './registry.js'

type Props = {
  channel: DialogBus
  components?: Record<string, DialogComponent>
}

export function DialogHost({ channel, components }: Props): React.ReactNode {
  const registry = components === undefined ? DIALOG_COMPONENTS : components
  useDialogChannel(channel)
  const topDialog = useTopDialog()
  if (!topDialog) return null
  const Component = registry[topDialog.kind]
  if (!Component) {
    openDialogs.dismiss(topDialog.id)
    return null
  }
  return (
    <Box flexDirection="column" width="100%">
      <Component
        payload={topDialog.payload}
        answer={result => openDialogs.answer(topDialog.id, result)}
      />
    </Box>
  )
}

// Open the requests of the channel as dialogs and reply when they close.
// Unmounting answers the pending ones as cancelled.
function useDialogChannel(channel: DialogBus): void {
  useEffect(() => {
    const ids = new Set<string>()
    const unsubscribeRequests = channel.subscribe(request => {
      ids.add(request.id)
      openDialogs.open(request)
    })
    const unsubscribeCancel = channel.onCancel(dismissDialog)
    const unsubscribeUpdate = channel.onUpdate(({ id, payload }) => {
      if (ids.has(id)) openDialogs.update(id, payload)
    })
    const unsubscribeClosed = openDialogs.onClosed(dialog => {
      if (!ids.delete(dialog.id)) return
      channel.reply(
        dialog.type === 'answered'
          ? { id: dialog.id, result: dialog.result }
          : { id: dialog.id, cancelled: true },
      )
    })
    return () => {
      unsubscribeRequests()
      unsubscribeCancel()
      unsubscribeUpdate()
      unsubscribeClosed()
      for (const id of ids) {
        openDialogs.dismiss(id)
        channel.reply({ id, cancelled: true })
      }
      ids.clear()
    }
  }, [channel])
}

function dismissDialog(id: string): void {
  openDialogs.dismiss(id)
}
