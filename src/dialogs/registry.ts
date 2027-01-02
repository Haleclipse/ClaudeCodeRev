/**
 * The component that shows each dialog kind.
 */
import * as React from 'react'
import { useSyncExternalStore } from 'react'
import { ElicitationDialog } from '../components/mcp/ElicitationDialog.js'
import { ComputerUseApproval } from '../components/permissions/ComputerUseApproval/ComputerUseApproval.js'
import type { ElicitationRequestEvent } from '../services/mcp/elicitationHandler.js'
import { It2SetupPrompt } from '../utils/swarm/It2SetupPrompt.js'
import { AskUserQuestionDialog } from './AskUserQuestionDialog.js'
import { askUserQuestionPermissionDialog } from './askUserQuestionPermissionKind.js'
import { BashPermissionDialog } from './BashPermissionDialog.js'
import { bashPermissionDialog } from './bashPermissionKind.js'
import { computerUseApprovalDialog } from './computerUseKind.js'
import { openDialogs } from './openDialogs.js'
import { ConfirmEnterPlanModeDialog } from './ConfirmEnterPlanModeDialog.js'
import { ConfirmExitPlanModeDialog } from './ConfirmExitPlanModeDialog.js'
import type { DialogContract } from './dialogContract.js'
import { mcpUrlElicitationDialog } from './elicitationKind.js'
import { enterPlanModePermissionDialog } from './enterPlanModePermissionKind.js'
import { exitPlanModePermissionDialog } from './exitPlanModePermissionKind.js'
import { FileAccessPermissionDialog } from './FileAccessPermissionDialog.js'
import { filePermissionDialog } from './filePermissionKind.js'
import { it2SetupDialog } from './it2SetupKind.js'
import { MonitorPermissionDialog } from './MonitorPermissionDialog.js'
import { monitorPermissionDialog } from './monitorPermissionKind.js'
import { PermissionPromptDialog } from './PermissionPromptDialog.js'
import { PowerShellPermissionDialog } from './PermissionPromptForPowerShell.js'
import { permissionPromptDialog } from './permissionPromptKind.js'
import { powerShellPermissionDialog } from './powerShellPermissionKind.js'
import { SkillPermissionDialog } from './SkillPermissionDialog.js'
import { skillPermissionDialog } from './skillPermissionKind.js'
import { WebFetchPermissionDialog } from './WebFetchPermissionDialog.js'
import { webFetchPermissionDialog } from './webFetchPermissionKind.js'

export type DialogComponent = React.FunctionComponent<{
  payload: any
  answer: (result: any) => void
}>

// Always null, so the two adapters below stay null and the last two
// DIALOG_COMPONENTS entries are never added
const reviewArtifactPermissionComponent = null as DialogComponent | null
const reviewArtifactPermissionContract = null as DialogContract<
  unknown,
  unknown
> | null
const workflowPermissionComponent = null as DialogComponent | null
const workflowPermissionContract = null as DialogContract<
  unknown,
  unknown
> | null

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

const SkillPermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(SkillPermissionDialog, { payload, answer })

const PowerShellPermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(PowerShellPermissionDialog, { payload, answer })

const FilePermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(FileAccessPermissionDialog, { payload, answer })

const AskUserQuestionPermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(AskUserQuestionDialog, { payload, answer })

const EnterPlanModePermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(ConfirmEnterPlanModeDialog, { payload, answer })

const ExitPlanModePermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(ConfirmExitPlanModeDialog, { payload, answer })

const MonitorPermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(MonitorPermissionDialog, { payload, answer })

const BashPermission: DialogComponent = ({ payload, answer }) =>
  React.createElement(BashPermissionDialog, { payload, answer })

let ReviewArtifactPermission: DialogComponent | null = null
if (reviewArtifactPermissionComponent) {
  const Component = reviewArtifactPermissionComponent
  ReviewArtifactPermission = ({ payload, answer }) =>
    React.createElement(Component, { payload, answer })
}

let WorkflowPermission: DialogComponent | null = null
if (workflowPermissionComponent) {
  const Component = workflowPermissionComponent
  WorkflowPermission = ({ payload, answer }) =>
    React.createElement(Component, { payload, answer })
}

const PERMISSION_NOTIFICATION = 'Claude needs your permission'

/** Where a dialog kind is shown; kinds not listed are shown inline. */
export type DialogLayout = 'inline' | 'modal'

export const DIALOG_LAYOUTS: Record<string, DialogLayout> = {
  [exitPlanModePermissionDialog.kind]: 'modal',
}

/**
 * The system notification sent when a dialog of a kind stays unanswered; kinds
 * not listed send none.
 */
export const DIALOG_NOTIFICATIONS: Record<string, string> = {
  [permissionPromptDialog.kind]: PERMISSION_NOTIFICATION,
  [webFetchPermissionDialog.kind]: PERMISSION_NOTIFICATION,
  [skillPermissionDialog.kind]: PERMISSION_NOTIFICATION,
  [powerShellPermissionDialog.kind]: PERMISSION_NOTIFICATION,
  [filePermissionDialog.kind]: PERMISSION_NOTIFICATION,
  [askUserQuestionPermissionDialog.kind]: PERMISSION_NOTIFICATION,
  [enterPlanModePermissionDialog.kind]: 'Claude Code wants to enter plan mode',
  [exitPlanModePermissionDialog.kind]:
    'Claude Code needs your approval for the plan',
  [monitorPermissionDialog.kind]: PERMISSION_NOTIFICATION,
  [bashPermissionDialog.kind]: PERMISSION_NOTIFICATION,
  ...(reviewArtifactPermissionContract && {
    [reviewArtifactPermissionContract.kind]:
      'Claude needs your approval for a review artifact',
  }),
  ...(workflowPermissionContract && {
    [workflowPermissionContract.kind]: PERMISSION_NOTIFICATION,
  }),
}

export function useTopDialogLayout(): DialogLayout | undefined {
  return useSyncExternalStore(
    openDialogs.subscribe,
    getTopDialogLayout,
    getTopDialogLayout,
  )
}

/** The layout of the dialog on top, undefined when none is open. */
export function getTopDialogLayout(): DialogLayout | undefined {
  const topDialog = openDialogs.getState().open.at(-1)
  return topDialog ? (DIALOG_LAYOUTS[topDialog.kind] ?? 'inline') : undefined
}

export const DIALOG_COMPONENTS: Record<string, DialogComponent> = {
  [it2SetupDialog.kind]: It2Setup,
  [computerUseApprovalDialog.kind]: ComputerUse,
  [mcpUrlElicitationDialog.kind]: McpUrlElicitation,
  [permissionPromptDialog.kind]: PermissionPrompt,
  [webFetchPermissionDialog.kind]: WebFetchPermission,
  [skillPermissionDialog.kind]: SkillPermission,
  [powerShellPermissionDialog.kind]: PowerShellPermission,
  [filePermissionDialog.kind]: FilePermission,
  [askUserQuestionPermissionDialog.kind]: AskUserQuestionPermission,
  [enterPlanModePermissionDialog.kind]: EnterPlanModePermission,
  [exitPlanModePermissionDialog.kind]: ExitPlanModePermission,
  [monitorPermissionDialog.kind]: MonitorPermission,
  [bashPermissionDialog.kind]: BashPermission,
  ...(ReviewArtifactPermission &&
    reviewArtifactPermissionContract && {
      [reviewArtifactPermissionContract.kind]: ReviewArtifactPermission,
    }),
  ...(WorkflowPermission &&
    workflowPermissionContract && {
      [workflowPermissionContract.kind]: WorkflowPermission,
    }),
}
