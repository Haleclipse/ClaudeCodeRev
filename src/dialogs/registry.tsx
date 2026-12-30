/**
 * The component that shows each dialog kind.
 */
import React from 'react'
import { ElicitationDialog } from '../components/mcp/ElicitationDialog.js'
import { ComputerUseApproval } from '../components/permissions/ComputerUseApproval/ComputerUseApproval.js'
import type { ElicitationRequestEvent } from '../services/mcp/elicitationHandler.js'
import { It2SetupPrompt } from '../utils/swarm/It2SetupPrompt.js'
import { computerUseApprovalDialog } from './computerUseKind.js'
import {
  type ElicitationDialogPayload,
  mcpUrlElicitationDialog,
} from './elicitationKind.js'
import { it2SetupDialog } from './it2SetupKind.js'
import { PermissionPromptDialog } from './PermissionPromptDialog.js'
import { permissionPromptDialog } from './permissionPromptKind.js'
import { WebFetchPermissionDialog } from './WebFetchPermissionDialog.js'
import { webFetchPermissionDialog } from './webFetchPermissionKind.js'

export type DialogComponent = React.ComponentType<{
  payload: any
  answer: (result: any) => void
}>

const It2Setup: DialogComponent = ({ payload, answer }) => (
  <It2SetupPrompt tmuxAvailable={payload.tmuxAvailable} onDone={answer} />
)

const PermissionPrompt: DialogComponent = ({ payload, answer }) => (
  <PermissionPromptDialog payload={payload} answer={answer} />
)

const WebFetchPermission: DialogComponent = ({ payload, answer }) => (
  <WebFetchPermissionDialog payload={payload} answer={answer} />
)

const ComputerUse: DialogComponent = ({ payload, answer }) => (
  <ComputerUseApproval request={payload} onDone={answer} />
)

const McpUrlElicitation: DialogComponent = ({ payload, answer }) => {
  const { serverName, params } = payload as ElicitationDialogPayload
  const event: ElicitationRequestEvent = {
    serverName,
    requestId: `dialog-${params.elicitationId}`,
    params,
    signal: new AbortController().signal,
    waitingState: { actionLabel: 'Retry now', showCancel: true },
    respond: () => {},
  }
  return (
    <ElicitationDialog
      event={event}
      onResponse={(action, content) => {
        // Accepting a URL opens it and waits; onWaitingDismiss answers
        if (action === 'accept' && params.mode === 'url') return
        answer({ action, content })
      }}
      onWaitingDismiss={action => {
        answer({ action: action === 'retry' ? 'accept' : 'cancel' })
      }}
    />
  )
}

export const DIALOG_COMPONENTS: Record<string, DialogComponent> = {
  [it2SetupDialog.kind]: It2Setup,
  [computerUseApprovalDialog.kind]: ComputerUse,
  [mcpUrlElicitationDialog.kind]: McpUrlElicitation,
  [permissionPromptDialog.kind]: PermissionPrompt,
  [webFetchPermissionDialog.kind]: WebFetchPermission,
}
