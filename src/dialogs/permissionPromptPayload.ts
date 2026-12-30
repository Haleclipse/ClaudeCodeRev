/**
 * Payloads of the permission dialogs, built from the tool use being asked about.
 */
import type React from 'react'
import type { Tool } from '../Tool.js'
import type { AssistantMessage } from '../types/message.js'
import type { PermissionAskDecision } from '../utils/permissions/PermissionResult.js'
import type { PermissionUpdate } from '../utils/permissions/PermissionUpdateSchema.js'
import { shouldShowAlwaysAllowOptions } from '../utils/permissions/permissionsLoader.js'
import type { ThemeName } from '../utils/theme.js'

export type PermissionPromptPayload = {
  requestId: string
  toolName: string
  input: Record<string, unknown>
  description: string
  permissionResult: PermissionAskDecision
  userFacingName: string
  hasMcpSuffix: boolean
  renderedToolUseMessage: React.ReactNode
  messageId: string
  isMcp: boolean
  isAskCappedByOrg: boolean
  showAlwaysAllow: boolean
}

export type WebFetchPermissionPayload = PermissionPromptPayload & {
  hostname: string
}

export type PermissionDialogResult =
  | {
      behavior: 'allow'
      updatedInput: Record<string, unknown>
      permissionUpdates?: PermissionUpdate[]
      feedback?: string
    }
  | { behavior: 'deny'; feedback?: string }
  | { behavior: 'cancelled' }

export type PermissionPromptPayloadParams = {
  tool: Tool
  input: Record<string, unknown>
  description: string
  toolUseID: string
  permissionResult: PermissionAskDecision
  assistantMessage: AssistantMessage
  theme: ThemeName
}

export function buildPermissionPromptPayload(
  params: PermissionPromptPayloadParams,
): PermissionPromptPayload {
  const userFacingName = params.tool.userFacingName(params.input as never)
  const hasMcpSuffix = userFacingName.endsWith(' (MCP)')
  const name = hasMcpSuffix ? userFacingName.slice(0, -6) : userFacingName
  const renderedToolUseMessage = params.tool.renderToolUseMessage(
    params.input as never,
    { theme: params.theme, verbose: true },
  )
  return {
    requestId: params.toolUseID,
    toolName: params.tool.name,
    input: params.input,
    description: params.description,
    permissionResult: params.permissionResult,
    userFacingName: name,
    hasMcpSuffix,
    renderedToolUseMessage,
    messageId: params.assistantMessage.message.id,
    isMcp: params.tool.isMcp ?? false,
    isAskCappedByOrg: params.tool.mcpInfo?.effectiveMaxPermission === 'ask',
    showAlwaysAllow: shouldShowAlwaysAllowOptions(),
  }
}

export function buildWebFetchPermissionPayload(
  params: PermissionPromptPayloadParams,
): WebFetchPermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const url = params.input.url
  let hostname = ''
  if (typeof url === 'string') {
    try {
      hostname = new URL(url).hostname
    } catch {
      hostname = ''
    }
  }
  return { ...payload, hostname }
}
