/**
 * Shows the dialogs requested over a dialog bus, the latest one on top.
 */
import * as React from 'react'
import { useEffect } from 'react'
import { useNotifyAfterTimeout } from '../hooks/useNotifyAfterTimeout.js'
import { Box } from '../ink.js'
import type { DialogBus } from './createDialogBus.js'
import { openDialogs, useTopDialog } from './openDialogs.js'
import {
  DIALOG_COMPONENTS,
  DIALOG_LAYOUTS,
  DIALOG_NOTIFICATIONS,
  type DialogComponent,
  type DialogLayout,
} from './registry.js'

type Props = {
  /** Requests to open as dialogs; a host without one only shows them */
  channel?: DialogBus
  /** Only dialogs of this layout are shown */
  variant?: DialogLayout
  components?: Record<string, DialogComponent>
  layouts?: Record<string, DialogLayout>
  notifications?: Record<string, string>
}

export function DialogHost({
  channel,
  variant,
  components,
  layouts,
  notifications,
}: Props): React.ReactNode {
  const shownVariant = variant === undefined ? 'inline' : variant
  const registry = components === undefined ? DIALOG_COMPONENTS : components
  const layoutOf = layouts === undefined ? DIALOG_LAYOUTS : layouts
  const messageOf =
    notifications === undefined ? DIALOG_NOTIFICATIONS : notifications
  useDialogChannel(channel)
  const topDialog = useTopDialog()
  if (!topDialog) return null
  const layout = layoutOf[topDialog.kind] ?? 'inline'
  if (layout !== shownVariant) return null
  const message = messageOf[topDialog.kind]
  const Component = registry[topDialog.kind]
  if (!Component) {
    openDialogs.dismiss(topDialog.id)
    return null
  }
  return (
    <Box flexDirection="column" width="100%">
      {message !== undefined && (
        <DialogNotification key={topDialog.id} message={message} />
      )}
      <Component
        payload={topDialog.payload}
        answer={result => openDialogs.answer(topDialog.id, result)}
      />
    </Box>
  )
}

// Sends the dialog's notification when it stays unanswered
function DialogNotification({ message }: { message: string }): null {
  useNotifyAfterTimeout(message, 'permission_prompt')
  return null
}

// Open the requests of the channel as dialogs and reply when they close.
// Unmounting answers the pending ones as cancelled.
function useDialogChannel(channel: DialogBus | undefined): void {
  useEffect(() => {
    if (!channel) return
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
