import React, { useState } from 'react'
import { TeleportResumeWrapper } from '../../components/TeleportResumeWrapper.js'
import { useAppStateStore } from '../../state/appStoreContext.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'

export function Teleport({
  onExit,
  context,
}: {
  onExit: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
}): React.ReactNode {
  const store = useAppStateStore()
  // Whether Remote Control was connected when the command ran
  const [wasBridged] = useState(() =>
    Boolean(store.getState().replBridgeSessionId),
  )

  // Gated; contents not visible. The branch only keeps the memo cache slots it
  // takes in the bundle
  if (!!(0 as number)) {
    return [wasBridged, onExit, context] as unknown as React.ReactNode
  }

  return (
    <TeleportResumeWrapper
      onComplete={result => {
        context.applyMessageOp({ type: 'replace-all', messages: result.log })
        onExit('Session resumed successfully', { display: 'system' })
      }}
      onCancel={() => {
        onExit('Teleport cancelled', { display: 'system' })
      }}
      onError={(message, _formattedMessage) => {
        onExit(message, { display: 'system' })
      }}
      isEmbedded
      source="localCommand"
    />
  )
}

export const call: LocalJSXCommandCall = async (onDone, context) => {
  return <Teleport onExit={onDone} context={context} />
}
