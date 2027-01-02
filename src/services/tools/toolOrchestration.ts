import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import {
  findToolByName,
  type ToolEvent,
  type ToolUseContext,
} from '../../Tool.js'
import {
  addPermissionLayers,
  type PermissionLayer,
} from '../../utils/contextLayers.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import { all } from '../../utils/generators.js'
import {
  isToolEvent,
  type MessageUpdateLazy,
  runToolUse,
} from './toolExecution.js'

function getMaxToolUseConcurrency(): number {
  const parsed = parseInt(process.env.CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY || '', 10)
  return parsed > 0 ? parsed : 10
}

export type MessageUpdate = {
  message?: Message
  newContext: ToolUseContext
}

export async function* runTools(
  toolUseMessages: ToolUseBlock[],
  assistantMessages: AssistantMessage[],
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdate | ToolEvent, void> {
  let currentContext = toolUseContext
  for (const { isConcurrencySafe, blocks } of partitionToolCalls(
    toolUseMessages,
    currentContext,
  )) {
    if (isConcurrencySafe) {
      const queuedContextLayers: Record<string, PermissionLayer[]> = {}
      // Run read-only batch concurrently
      for await (const update of runToolsConcurrently(
        blocks,
        assistantMessages,
        canUseTool,
        currentContext,
      )) {
        if (isToolEvent(update)) {
          yield update
          continue
        }
        if (update.contextLayers) {
          const { toolUseID, layers } = update.contextLayers
          if (!queuedContextLayers[toolUseID]) {
            queuedContextLayers[toolUseID] = []
          }
          queuedContextLayers[toolUseID].push(...layers)
        }
        yield {
          message: update.message,
          newContext: currentContext,
        }
      }
      for (const block of blocks) {
        const layers = queuedContextLayers[block.id]
        if (!layers || layers.length === 0) {
          continue
        }
        currentContext = addPermissionLayers(currentContext, layers)
      }
      yield { newContext: currentContext }
    } else {
      // Run non-read-only batch serially
      for await (const update of runToolsSerially(
        blocks,
        assistantMessages,
        canUseTool,
        currentContext,
      )) {
        if (isToolEvent(update)) {
          yield update
          continue
        }
        if (update.newContext) {
          currentContext = update.newContext
        }
        yield {
          message: update.message,
          newContext: currentContext,
        }
      }
    }
  }
}

type Batch = { isConcurrencySafe: boolean; blocks: ToolUseBlock[] }

/**
 * Partition tool calls into batches where each batch is either:
 * 1. A single non-read-only tool, or
 * 2. Multiple consecutive read-only tools
 */
function partitionToolCalls(
  toolUseMessages: ToolUseBlock[],
  toolUseContext: ToolUseContext,
): Batch[] {
  return toolUseMessages.reduce((acc: Batch[], toolUse) => {
    const tool = findToolByName(
      toolUseContext.options.tools,
      toolUse.name,
      toolUseContext.options.toolAliases,
    )
    const parsedInput = tool?.inputSchema.safeParse(toolUse.input)
    const isConcurrencySafe = parsedInput?.success
      ? (() => {
          try {
            return Boolean(tool?.isConcurrencySafe(parsedInput.data))
          } catch {
            // If isConcurrencySafe throws (e.g., due to shell-quote parse failure),
            // treat as not concurrency-safe to be conservative
            return false
          }
        })()
      : false
    if (isConcurrencySafe && acc.at(-1)?.isConcurrencySafe) {
      acc.at(-1)!.blocks.push(toolUse)
    } else {
      acc.push({ isConcurrencySafe, blocks: [toolUse] })
    }
    return acc
  }, [])
}

async function* runToolsSerially(
  toolUseMessages: ToolUseBlock[],
  assistantMessages: AssistantMessage[],
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdate | ToolEvent, void> {
  let currentContext = toolUseContext

  for (const toolUse of toolUseMessages) {
    for await (const update of runToolUse(
      toolUse,
      assistantMessages.find(_ =>
        _.message.content.some(
          _ => _.type === 'tool_use' && _.id === toolUse.id,
        ),
      )!,
      canUseTool,
      currentContext,
    )) {
      if (isToolEvent(update)) {
        yield update
        continue
      }
      if (update.contextLayers) {
        currentContext = addPermissionLayers(
          currentContext,
          update.contextLayers.layers,
        )
      }
      yield {
        message: update.message,
        newContext: currentContext,
      }
    }
    yield {
      type: 'set_in_progress_tool_use_ids',
      op: { action: 'remove', ids: [toolUse.id] },
    }
  }
}

async function* runToolsConcurrently(
  toolUseMessages: ToolUseBlock[],
  assistantMessages: AssistantMessage[],
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdateLazy | ToolEvent, void> {
  yield* all(
    toolUseMessages.map(async function* (toolUse) {
      yield* runToolUse(
        toolUse,
        assistantMessages.find(_ =>
          _.message.content.some(
            _ => _.type === 'tool_use' && _.id === toolUse.id,
          ),
        )!,
        canUseTool,
        toolUseContext,
      )
      yield {
        type: 'set_in_progress_tool_use_ids' as const,
        op: { action: 'remove' as const, ids: [toolUse.id] },
      }
    }),
    getMaxToolUseConcurrency(),
  )
}
