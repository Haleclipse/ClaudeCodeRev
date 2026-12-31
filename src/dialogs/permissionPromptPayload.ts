/**
 * Payloads of the permission dialogs, built from the tool use being asked about.
 */
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type React from 'react'
import type { WorkerBadgeProps } from '../components/permissions/WorkerBadge.js'
import type { Tool, ToolPermissionContext } from '../Tool.js'
import {
  AskUserQuestionTool,
  type Question,
} from '../tools/AskUserQuestionTool/AskUserQuestionTool.js'
import type { AllowedPrompt } from '../tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import type { AssistantMessage } from '../types/message.js'
import { isENOENT } from '../utils/errors.js'
import { readFileSync } from '../utils/fileRead.js'
import { getBashPromptAllowDescriptions } from '../utils/permissions/bashClassifier.js'
import type { PermissionAskDecision } from '../utils/permissions/PermissionResult.js'
import type { PermissionUpdate } from '../utils/permissions/PermissionUpdateSchema.js'
import { shouldShowAlwaysAllowOptions } from '../utils/permissions/permissionsLoader.js'
import { getPlan, getPlanFilePath } from '../utils/plans.js'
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
  workerBadge?: WorkerBadgeProps
}

export type WebFetchPermissionPayload = PermissionPromptPayload & {
  hostname: string
}

export type AskUserQuestionPermissionPayload = PermissionPromptPayload & {
  questions: Question[]
  metadataSource?: string
}

export type MonitorPermissionPayload = PermissionPromptPayload & {
  command?: string
  mcp?: { server: string; tool: string }
  intervalMs: number
  monitorDescription?: string
}

export type WorkflowPermissionPayload = PermissionPromptPayload & {
  script: string
  workflowName?: string
  args: unknown
}

export type ReviewArtifactPermissionPayload = PermissionPromptPayload & {
  filePath: string
  artifactTitle: string
  artifactOptions: { label: string; description: string; value: string }[]
  fileContent: string
}

export type SkillPermissionPayload = PermissionPromptPayload & {
  skill: string
  skillDescription?: string
}

export type PowerShellPermissionPayload = PermissionPromptPayload & {
  command: string
}

export type BashPermissionPayload = PermissionPromptPayload & {
  command: string
  classifierState: 'pending' | 'no-match' | 'error' | 'none'
  existingAllowDescriptions: readonly string[]
}

export type ExitPlanModePermissionPayload = PermissionPromptPayload & {
  plan: string
  planFilePath: string
  allowedPrompts?: AllowedPrompt[]
  /** Token counts of the reply that asked, for the context use percentage */
  usage?: {
    input_tokens: number
    cache_creation_input_tokens?: number | null
    cache_read_input_tokens?: number | null
  }
}

export type PermissionDialogResult =
  | {
      behavior: 'allow'
      updatedInput: Record<string, unknown>
      permissionUpdates?: PermissionUpdate[]
      feedback?: string
      contentBlocks?: ContentBlockParam[]
    }
  | { behavior: 'deny'; feedback?: string; contentBlocks?: ContentBlockParam[] }
  | { behavior: 'cancelled' }

export type PermissionPromptPayloadParams = {
  tool: Tool
  input: Record<string, unknown>
  description: string
  toolUseID: string
  permissionResult: PermissionAskDecision
  assistantMessage: AssistantMessage
  theme: ThemeName
  workerBadge?: WorkerBadgeProps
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
    workerBadge: params.workerBadge,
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

export function buildAskUserQuestionPermissionPayload(
  params: PermissionPromptPayloadParams,
): AskUserQuestionPermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const result = AskUserQuestionTool.inputSchema.safeParse(params.input)
  const questions = result.success ? (result.data.questions ?? []) : []
  const metadataSource = result.success
    ? result.data.metadata?.source
    : undefined
  return { ...payload, questions, metadataSource }
}

export function buildMonitorPermissionPayload(
  params: PermissionPromptPayloadParams,
): MonitorPermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const command =
    typeof params.input.command === 'string' ? params.input.command : undefined
  const rawMcp = params.input.mcp
  const mcp =
    rawMcp !== null &&
    typeof rawMcp === 'object' &&
    'server' in rawMcp &&
    typeof rawMcp.server === 'string' &&
    'tool' in rawMcp &&
    typeof rawMcp.tool === 'string'
      ? { server: rawMcp.server, tool: rawMcp.tool }
      : undefined
  const intervalMs =
    typeof params.input.interval_ms === 'number'
      ? params.input.interval_ms
      : 30000
  const monitorDescription =
    typeof params.input.description === 'string'
      ? params.input.description
      : undefined
  return { ...payload, command, mcp, intervalMs, monitorDescription }
}

export function buildWorkflowPermissionPayload(
  params: PermissionPromptPayloadParams,
): WorkflowPermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const script =
    typeof params.input.script === 'string' ? params.input.script : ''
  const workflowName =
    typeof params.input.name === 'string' && params.input.name !== ''
      ? params.input.name
      : undefined
  const args = params.input.args
  return { ...payload, script, workflowName, args }
}

export function buildReviewArtifactPermissionPayload(
  params: PermissionPromptPayloadParams,
): ReviewArtifactPermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const filePath =
    typeof params.input.filePath === 'string' ? params.input.filePath : ''
  const artifactTitle =
    typeof params.input.title === 'string' ? params.input.title : ''
  const rawOptions = Array.isArray(params.input.options)
    ? params.input.options
    : []
  const artifactOptions = rawOptions
    .filter(
      (option): option is { label: string; description: string; value: string } =>
        option !== null &&
        typeof option === 'object' &&
        'label' in option &&
        typeof option.label === 'string' &&
        'description' in option &&
        typeof option.description === 'string' &&
        'value' in option &&
        typeof option.value === 'string',
    )
    .map(option => ({
      label: option.label,
      description: option.description,
      value: option.value,
    }))
  let fileContent
  try {
    fileContent = readFileSync(filePath)
  } catch (error) {
    fileContent = isENOENT(error)
      ? `(File not found: ${filePath})`
      : `(Error reading file: ${String(error)})`
  }
  return { ...payload, filePath, artifactTitle, artifactOptions, fileContent }
}

export function buildSkillPermissionPayload(
  params: PermissionPromptPayloadParams,
): SkillPermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const metadata = params.permissionResult.metadata as unknown
  const command =
    metadata !== null &&
    typeof metadata === 'object' &&
    'command' in metadata &&
    metadata.command !== null &&
    typeof metadata.command === 'object'
      ? (metadata.command as { name?: unknown; description?: unknown })
      : undefined
  const commandName =
    command !== undefined && typeof command.name === 'string'
      ? command.name
      : undefined
  const skillDescription =
    command !== undefined && typeof command.description === 'string'
      ? command.description
      : undefined
  const inputSkill =
    typeof params.input.skill === 'string' ? params.input.skill : undefined
  const skill = inputSkill ?? commandName ?? ''
  return { ...payload, skill, skillDescription }
}

export function buildPowerShellPermissionPayload(
  params: PermissionPromptPayloadParams,
): PowerShellPermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const command =
    typeof params.input.command === 'string' ? params.input.command : ''
  return { ...payload, command }
}

export function buildExitPlanModePermissionPayload(
  params: PermissionPromptPayloadParams,
): ExitPlanModePermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const plan = getPlan() ?? ''
  const planFilePath = getPlanFilePath()
  const allowedPrompts = Array.isArray(params.input.allowedPrompts)
    ? (params.input.allowedPrompts as AllowedPrompt[])
    : undefined
  const replyUsage = params.assistantMessage.message.usage
  const usage =
    replyUsage && typeof replyUsage.input_tokens === 'number'
      ? {
          input_tokens: replyUsage.input_tokens,
          cache_creation_input_tokens: replyUsage.cache_creation_input_tokens,
          cache_read_input_tokens: replyUsage.cache_read_input_tokens,
        }
      : undefined
  return { ...payload, plan, planFilePath, allowedPrompts, usage }
}

export function buildBashPermissionPayload(
  params: PermissionPromptPayloadParams & {
    classifierState: BashPermissionPayload['classifierState']
    toolPermissionContext: ToolPermissionContext
  },
): BashPermissionPayload {
  const payload = buildPermissionPromptPayload(params)
  const command =
    typeof params.input.command === 'string' ? params.input.command : ''
  const existingAllowDescriptions = getBashPromptAllowDescriptions(
    params.toolPermissionContext,
  )
  return {
    ...payload,
    command,
    classifierState: params.classifierState,
    existingAllowDescriptions,
  }
}
