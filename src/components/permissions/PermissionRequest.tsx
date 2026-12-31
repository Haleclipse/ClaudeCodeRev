import * as React from 'react'
import { useEffect, useMemo, useRef } from 'react'
import { ExitPlanModeV2Tool } from 'src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { useNotifyAfterTimeout } from '../../hooks/useNotifyAfterTimeout.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import type { AnyObject, Tool, ToolUseContext } from '../../Tool.js'
import type { AssistantMessage } from '../../types/message.js'
import { logError } from '../../utils/log.js'
import type { PermissionDecision } from '../../utils/permissions/PermissionResult.js'
import { formatZodValidationError } from '../../utils/toolErrors.js'
import { ExitPlanModePermissionRequest } from './ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.js'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { z } from 'zod/v4'
import type { PermissionUpdate } from '../../utils/permissions/PermissionUpdateSchema.js'
import type { WorkerBadgeProps } from './WorkerBadge.js'

export type PermissionRequestProps<Input extends AnyObject = AnyObject> = {
  toolUseConfirm: ToolUseConfirm<Input>
  toolUseContext: ToolUseContext
  onDone(): void
  onReject(): void
  verbose: boolean
  workerBadge: WorkerBadgeProps | undefined
  /**
   * Register JSX to render in a sticky footer below the scrollable area.
   * Fullscreen mode only (non-fullscreen has no sticky area — terminal
   * scrollback moves everything together). Call with null to clear.
   *
   * Used by ExitPlanModePermissionRequest to keep response options visible
   * while the user scrolls through a long plan. The callback is stable —
   * JSX passed should use refs for callbacks that close over component state
   * to avoid stale closures (React reconciles the JSX, preserving Select's
   * internal focus/input state).
   */
  setStickyFooter?: (jsx: React.ReactNode | null) => void
}

export type ToolUseConfirm<Input extends AnyObject = AnyObject> = {
  assistantMessage: AssistantMessage
  tool: Tool<Input>
  description: string
  input: z.infer<Input>
  toolUseContext: ToolUseContext
  toolUseID: string
  permissionResult: PermissionDecision
  permissionPromptStartTimeMs: number
  /**
   * Called when user interacts with the permission dialog (e.g., arrow keys, tab, typing).
   * This prevents async auto-approval mechanisms (like the bash classifier) from
   * dismissing the dialog while the user is actively engaging with it.
   */
  classifierCheckInProgress?: boolean
  classifierAutoApproved?: boolean
  classifierMatchedRule?: string
  workerBadge?: WorkerBadgeProps
  onUserInteraction(): void
  onAbort(): void
  onDismissCheckmark?(): void
  onAllow(
    updatedInput: z.infer<Input>,
    permissionUpdates: PermissionUpdate[],
    feedback?: string,
    contentBlocks?: ContentBlockParam[],
  ): void
  onReject(feedback?: string, contentBlocks?: ContentBlockParam[]): void
  recheckPermission(): Promise<void>
}

// The queue's dialog. ExitPlanMode is the only tool it serves; the other tools
// are asked through the dialog channel.
export function PermissionRequest({
  toolUseConfirm,
  toolUseContext,
  onDone,
  onReject,
  verbose,
  workerBadge,
  setStickyFooter,
}: PermissionRequestProps): React.ReactNode {
  const { tool, input } = toolUseConfirm
  // Malformed tool input must not reach the permission UI (it assumes a
  // schema-valid input and can crash rendering it).
  const inputValidation = useMemo(
    () => tool.inputSchema.safeParse(input),
    [input, tool.inputSchema],
  )
  const isExitPlanMode = toolUseConfirm.tool === ExitPlanModeV2Tool
  const ready = inputValidation.success && isExitPlanMode
  const rejected = useRef(false)

  // Handle Ctrl+C (app:interrupt) to reject
  useKeybinding(
    'app:interrupt',
    () => {
      onDone()
      onReject()
      toolUseConfirm.onReject()
    },
    { context: 'Confirmation', isActive: ready },
  )

  const notificationMessage = ready
    ? 'Claude Code needs your approval for the plan'
    : ''
  useNotifyAfterTimeout(notificationMessage, 'permission_prompt')

  // Invalid input or another tool: reject the tool use once and close the
  // dialog instead of rendering it.
  useEffect(() => {
    if (ready || rejected.current) return
    rejected.current = true
    const message = !inputValidation.success
      ? `Permission dialog opened with invalid input — upstream should have validated. ${formatZodValidationError(tool.name, inputValidation.error)}`
      : `PermissionRequest received unexpected tool ${tool.name} — only ExitPlanModeV2Tool is queue-path after CC-1990 PR-N-4.`
    logError(new Error(message))
    toolUseConfirm.onReject(message)
    onDone()
  }, [ready, inputValidation, tool, toolUseConfirm, onDone])

  if (!ready) {
    return null
  }

  return (
    <ExitPlanModePermissionRequest
      toolUseContext={toolUseContext}
      toolUseConfirm={toolUseConfirm}
      onDone={onDone}
      onReject={onReject}
      verbose={verbose}
      workerBadge={workerBadge}
      setStickyFooter={setStickyFooter}
    />
  )
}
