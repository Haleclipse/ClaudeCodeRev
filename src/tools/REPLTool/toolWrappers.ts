import { randomUUID } from 'crypto'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../../services/analytics/metadata.js'
import { resyncFileStateAfterPostToolUse } from '../../services/tools/postToolUseFileSync.js'
import {
  resolveHookPermissionDecision,
  runPostToolUseFailureHooks,
  runPostToolUseHooks,
  runPreToolUseHooks,
} from '../../services/tools/toolHooks.js'
import { checkToolIsolationLatch } from '../../services/tools/toolIsolationLatch.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import type { AssistantMessage } from '../../types/message.js'
import { logForDebugging } from '../../utils/debug.js'
import { isAbortError, ShellError } from '../../utils/errors.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { SandboxManager } from '../../utils/sandbox/sandbox-adapter.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { formatError, formatZodValidationError } from '../../utils/toolErrors.js'
import { BASH_TOOL_NAME } from '../BashTool/toolName.js'
import type { ReplProgressCallback } from './types.js'

type InnerCall = { id: string; name: string; input: unknown }

type ToolWrapper = (
  input: any,
  options?: { toolUseID?: string },
) => Promise<unknown>

function errorResult(toolName: string, error: string): { error: string } {
  return { error }
}

export function createToolWrappers(
  tools: readonly Tool[],
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  parentMessage: AssistantMessage,
  onProgress?: ReplProgressCallback,
): Record<string, ToolWrapper> {
  const wrappers: Record<string, ToolWrapper> = {}
  const calls: InnerCall[] = []
  const allTools = [...toolUseContext.options.tools, ...tools]
  for (const tool of tools) {
    wrappers[tool.name] = createToolWrapper(
      tool,
      toolUseContext,
      canUseTool,
      parentMessage,
      calls,
      allTools,
      onProgress,
    )
  }
  return wrappers
}

function createToolWrapper(
  tool: Tool,
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  parentMessage: AssistantMessage,
  calls: InnerCall[],
  allTools: Tool[],
  onProgress?: ReplProgressCallback,
): ToolWrapper {
  const wrapper: ToolWrapper = async (input, options) => {
    const toolUseId = options?.toolUseID ?? `repl_${randomUUID()}`
    const fail = (error: string) => {
      calls.push({ id: toolUseId, name: tool.name, input })
      onProgress?.({
        type: 'progress',
        toolUseID: toolUseId,
        data: {
          type: 'repl_tool_call',
          toolName: tool.name,
          toolInput: input,
          toolUseId,
          phase: 'error',
          error,
        },
      })
      return errorResult(tool.name, error)
    }
    onProgress?.({
      type: 'progress',
      toolUseID: toolUseId,
      data: {
        type: 'repl_tool_call',
        toolName: tool.name,
        toolInput: input,
        toolUseId,
        phase: 'start',
      },
    })
    let finalInput = input
    let toolStartTime: number | undefined
    try {
      const parsed = tool.inputSchema.safeParse(input)
      if (!parsed.success) {
        return fail(formatZodValidationError(tool.name, parsed.error))
      }
      const parsedInput = parsed.data
      const isolation = checkToolIsolationLatch(tool, toolUseContext)
      if (isolation.denyMessage) {
        logEvent('tengu_tool_use_isolation_latch_denied', {
          toolName: sanitizeToolNameForAnalytics(tool.name),
          toolUseID:
            toolUseId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          isMcp: tool.isMcp ?? false,
          isolationLatch:
            isolation.activeLatch as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          isolationClassifiedAs:
            isolation.classifiedAs as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          replInnerCall: true,
        })
        return fail(isolation.denyMessage)
      }
      let hookedInput = parsedInput
      let hookPermissionResult
      let stopReason
      for await (const result of runPreToolUseHooks(
        toolUseContext,
        tool,
        parsedInput,
        toolUseId,
        parentMessage.message.id,
        parentMessage.requestId,
        undefined,
        undefined,
      )) {
        if (result.type === 'hookPermissionResult') {
          hookPermissionResult = result.hookPermissionResult
        }
        if (result.type === 'hookUpdatedInput') {
          hookedInput = result.updatedInput
        }
        if (result.type === 'stopReason') {
          stopReason = result.stopReason
        }
        if (result.type === 'stop') {
          return fail(stopReason ?? 'Blocked by PreToolUse hook')
        }
      }
      const permissionContext: ToolUseContext = {
        ...toolUseContext,
        options: {
          ...toolUseContext.options,
          tools: allTools,
        },
        messages: [
          ...toolUseContext.messages,
          ...calls.map(call =>
            createAssistantMessage({
              content: [
                {
                  type: 'tool_use',
                  id: call.id,
                  name: call.name,
                  input: call.input,
                },
              ],
              isVirtual: true,
            }),
          ),
        ],
      }
      const resolved = await resolveHookPermissionDecision(
        hookPermissionResult,
        tool,
        hookedInput,
        permissionContext,
        canUseTool,
        parentMessage,
        toolUseId,
      )
      const decision = resolved.decision
      hookedInput = resolved.input
      if (decision.behavior !== 'allow') {
        toolUseContext.onPermissionDenial?.(tool, toolUseId, hookedInput)
        const reason =
          decision.behavior === 'deny'
            ? (decision.message ?? 'Permission denied')
            : 'Permission denied'
        return fail(`Permission denied for ${tool.name}: ${reason}`)
      }
      finalInput = decision.updatedInput ?? hookedInput
      if (
        tool.name === BASH_TOOL_NAME &&
        finalInput &&
        typeof finalInput === 'object' &&
        '_simulatedSedEdit' in finalInput
      ) {
        const { _simulatedSedEdit, ...rest } = finalInput
        finalInput = rest
      }
      toolStartTime = Date.now()
      const callResult = await tool.call(
        finalInput,
        {
          ...toolUseContext,
          toolUseId,
          userModified: decision.userModified ?? false,
          fileReadingLimits: {
            maxTokens: Infinity,
            maxSizeBytes: 256 * 1024 * 1024,
          },
          globLimits: { maxResults: 25000 },
        },
        canUseTool,
        parentMessage,
      )
      const durationMs = Date.now() - toolStartTime
      let ranPostToolUseHooks = false
      for await (const hookResult of runPostToolUseHooks(
        toolUseContext,
        tool,
        toolUseId,
        parentMessage.message.id,
        finalInput,
        callResult.data,
        parentMessage.requestId,
        undefined,
        undefined,
        durationMs,
      )) {
        ranPostToolUseHooks = true
        // A replacement that does not fit the output shape is ignored
        if (
          'updatedToolOutput' in hookResult &&
          tool.outputSchema?.safeParse(hookResult.updatedToolOutput)
            ?.success !== false
        ) {
          callResult.data = hookResult.updatedToolOutput
        }
      }
      if (ranPostToolUseHooks) {
        resyncFileStateAfterPostToolUse(
          tool.name,
          toolUseId,
          finalInput,
          toolUseContext.readFileState,
        )
      }
      let result = callResult.data
      if (tool.isMcp && Array.isArray(callResult.data)) {
        const texts = callResult.data
          .filter(
            v =>
              v != null &&
              typeof v === 'object' &&
              'type' in v &&
              v.type === 'text' &&
              'text' in v &&
              typeof v.text === 'string',
          )
          .map(v => v.text)
        if (texts.length === callResult.data.length && texts.length > 0) {
          const joined = texts.join('\n')
          try {
            result = jsonParse(joined)
          } catch {
            result = joined
          }
        }
      }
      calls.push({ id: toolUseId, name: tool.name, input: finalInput })
      onProgress?.({
        type: 'progress',
        toolUseID: toolUseId,
        data: {
          type: 'repl_tool_call',
          toolName: tool.name,
          toolInput: finalInput,
          toolUseId,
          phase: 'complete',
          result,
        },
      })
      // The script gets a placeholder for image and PDF data; the REPL result
      // carries the content itself, collected from the progress events
      const returned = result as
        | { type?: unknown; file?: { base64?: unknown; type?: unknown } }
        | null
        | undefined
      if (
        returned != null &&
        typeof returned === 'object' &&
        returned.file != null &&
        typeof returned.file === 'object' &&
        typeof returned.file.base64 === 'string' &&
        returned.file.base64.length > 0
      ) {
        const size = returned.file.base64.length
        if (
          returned.type === 'image' &&
          typeof returned.file.type === 'string'
        ) {
          return {
            ...returned,
            file: {
              ...returned.file,
              base64: `[${size} base64 chars — rendered as image in REPL result]`,
            },
          }
        }
        if (returned.type === 'pdf') {
          return {
            ...returned,
            file: {
              ...returned.file,
              base64: `[${size} base64 chars — rendered as document in REPL result]`,
            },
          }
        }
      }
      return result
    } catch (error) {
      const errorMessage = formatError(error)
      const isInterrupt = isAbortError(error)
      for await (const _ of runPostToolUseFailureHooks(
        toolUseContext,
        tool,
        toolUseId,
        parentMessage.message.id,
        finalInput,
        errorMessage,
        isInterrupt,
        parentMessage.requestId,
        undefined,
        undefined,
        toolStartTime !== undefined ? Date.now() - toolStartTime : undefined,
      )) {
      }
      onProgress?.({
        type: 'progress',
        toolUseID: toolUseId,
        data: {
          type: 'repl_tool_call',
          toolName: tool.name,
          toolInput: finalInput,
          toolUseId,
          phase: 'error',
          error: errorMessage,
        },
      })
      if (
        tool.name === BASH_TOOL_NAME &&
        error instanceof ShellError &&
        error.hadSandboxViolation &&
        input?.dangerouslyDisableSandbox !== true &&
        SandboxManager.isSandboxingEnabled() &&
        SandboxManager.areUnsandboxedCommandsAllowed()
      ) {
        logForDebugging(
          'REPL Bash sandbox violation — auto-retrying unsandboxed',
        )
        return wrapper(
          { ...input, dangerouslyDisableSandbox: true },
          { toolUseID: toolUseId },
        )
      }
      calls.push({ id: toolUseId, name: tool.name, input: finalInput })
      return errorResult(tool.name, errorMessage)
    }
  }
  return wrapper
}
