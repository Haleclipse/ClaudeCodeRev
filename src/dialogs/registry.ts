/**
 * The component that shows each dialog kind.
 */
import * as React from 'react'
import { ElicitationDialog } from '../components/mcp/ElicitationDialog.js'
import { ComputerUseApproval } from '../components/permissions/ComputerUseApproval/ComputerUseApproval.js'
import type { ElicitationRequestEvent } from '../services/mcp/elicitationHandler.js'
import { It2SetupPrompt } from '../utils/swarm/It2SetupPrompt.js'
import { computerUseApprovalDialog } from './computerUseKind.js'
import { mcpUrlElicitationDialog } from './elicitationKind.js'
import { it2SetupDialog } from './it2SetupKind.js'
import { PermissionPromptDialog } from './PermissionPromptDialog.js'
import { permissionPromptDialog } from './permissionPromptKind.js'
import { WebFetchPermissionDialog } from './WebFetchPermissionDialog.js'
import { webFetchPermissionDialog } from './webFetchPermissionKind.js'

export type DialogComponent = React.FunctionComponent<{
  payload: any
  answer: (result: any) => void
}>

const It2Setup: DialogComponent = ({ payload, answer }) =>
  React.createElement(It2SetupPrompt, {
    tmuxAvailable: payload.tmuxAvailable,
    onDone: answer,
  })

const ComputerUse: DialogComponent = ({ payload, answer }) =>
  React.createElement(ComputerUseApproval, {
    request: payload,
    onDone: answer,
  })

// The payload is an ElicitationDialogPayload; its params are a URL request
const McpUrlElicitation: DialogComponent = ({ payload, answer }) => {
  const event: ElicitationRequestEvent = {
    serverName: payload.serverName,
    requestId: `dialog-${payload.params.elicitationId}`,
    params: payload.params,
    signal: new AbortController().signal,
    waitingState: { actionLabel: 'Retry now', showCancel: true },
    respond: () => {},
  }
  return React.createElement(ElicitationDialog, {
    event,
    onResponse: (action, content) => {
      // Accepting a URL opens it and waits; onWaitingDismiss answers
      if (action === 'accept' && payload.params.mode === 'url') return
      answer({ action, content })
    },
    onWaitingDismiss: action => {
      answer({ action: action === 'retry' ? 'accept' : 'cancel' })
    },
  })
}

const PermissionPrompt: DialogComponent = ({ payload, answer }) =>
  React.createElement(PermissionPromptDialog, { payload, answer })

const WebFetchPermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(WebFetchPermissionDialog, { payload, answer })

export const DIALOG_COMPONENTS: Record<string, DialogComponent> = {
  [it2SetupDialog.kind]: It2Setup,
  [computerUseApprovalDialog.kind]: ComputerUse,
  [mcpUrlElicitationDialog.kind]: McpUrlElicitation,
  [permissionPromptDialog.kind]: PermissionPrompt,
  [webFetchPermissionDialog.kind]: WebFetchPermission,
}
