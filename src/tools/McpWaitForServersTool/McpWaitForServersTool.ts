import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { z } from 'zod/v4'
import { getMcpClientsFromAccessor } from '../../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { normalizeNameForMCP } from '../../services/mcp/normalization.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import { logForDebugging } from '../../utils/debug.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { getMainLoopModel } from '../../utils/model/model.js'
import { sleep } from '../../utils/sleep.js'
import { modelSupportsToolReference } from '../../utils/toolSearch.js'
import { getPrompt, WAIT_FOR_MCP_SERVERS_TOOL_NAME } from './prompt.js'

function userFacingName(): string {
  return 'MCP Wait For Servers'
}

function renderToolUseMessage(input: Partial<Input>): string {
  const servers = input.servers?.join(', ')
  return servers
    ? `Wait for MCP servers to connect: ${servers}`
    : 'Wait for pending MCP servers to connect'
}

export function getPendingMcpServerNames(): string[] {
  return (getMcpClientsFromAccessor() ?? [])
    .filter(client => client.type === 'pending')
    .map(client => client.name)
}

// Behind tengu_ashen_kelp, for models without tool_reference support, while
// some MCP server is still connecting
export function isWaitForMcpServersEnabled(model: string): boolean {
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_ashen_kelp', false)) {
    return false
  }
  if (modelSupportsToolReference(model)) return false
  return getPendingMcpServerNames().length > 0
}

const MAX_WAIT_MS = 5000

export const inputSchema = lazySchema(() =>
  z.object({
    servers: z
      .array(z.string())
      .optional()
      .describe('Server names to wait for (default: all pending)'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>
type Input = z.infer<InputSchema>

export const outputSchema = lazySchema(() =>
  z.object({
    ready: z.boolean(),
    connected: z.array(z.string()),
    failed: z.array(z.string()),
    stillPending: z.array(z.string()),
    needsAuth: z.array(z.string()),
    disabled: z.array(z.string()),
    unknown: z.array(z.string()),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

export const McpWaitForServersTool = buildTool({
  isEnabled() {
    return isWaitForMcpServersEnabled(getMainLoopModel())
  },
  isConcurrencySafe() {
    return false
  },
  isReadOnly() {
    return true
  },
  name: WAIT_FOR_MCP_SERVERS_TOOL_NAME,
  maxResultSizeChars: 10_000,
  async description() {
    return getPrompt()
  },
  async prompt() {
    return getPrompt()
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  async checkPermissions(input) {
    return { behavior: 'allow', updatedInput: input }
  },
  async call(input, context) {
    const {
        options: { refreshMcpClients, mcpClients },
        abortController,
        getMcp,
      } = context,
      getClients = () =>
        refreshMcpClients?.() ?? getMcp?.().clients ?? mcpClients,
      requested = input.servers?.length
        ? input.servers
        : getPendingMcpServerNames(),
      requestedNames = new Set(requested.map(normalizeNameForMCP)),
      getRequestedClients = () =>
        getClients().filter(
          client =>
            requested.includes(client.name) ||
            requestedNames.has(normalizeNameForMCP(client.name)),
        ),
      startedAt = Date.now(),
      deadline = startedAt + MAX_WAIT_MS
    while (
      getRequestedClients().some(client => client.type === 'pending') &&
      Date.now() < deadline &&
      !abortController.signal.aborted
    ) {
      await sleep(50, abortController.signal)
    }
    const waitMs = Date.now() - startedAt
    const clients = getRequestedClients()
    const connected: string[] = []
    const failed: string[] = []
    const stillPending: string[] = []
    const needsAuth: string[] = []
    const disabled: string[] = []
    for (const client of clients) {
      switch (client.type) {
        case 'connected':
          connected.push(client.name)
          break
        case 'failed':
          failed.push(client.name)
          break
        case 'pending':
          stillPending.push(client.name)
          break
        case 'needs-auth':
          needsAuth.push(client.name)
          break
        case 'disabled':
          disabled.push(client.name)
          break
        default:
      }
    }
    const foundNames = new Set(
      clients.map(client => normalizeNameForMCP(client.name)),
    )
    const unknown = requested.filter(
      name => !foundNames.has(normalizeNameForMCP(name)),
    )
    const ready =
      stillPending.length === 0 &&
      failed.length === 0 &&
      needsAuth.length === 0 &&
      disabled.length === 0 &&
      unknown.length === 0
    logForDebugging(
      `[WaitForMcpServers] waited=${waitMs}ms connected=${connected.join(',')} failed=${failed.join(',')} pending=${stillPending.join(',')} needsAuth=${needsAuth.join(',')} disabled=${disabled.join(',')} unknown=${unknown.join(',')}`,
    )
    logEvent('tengu_mcp_pending_call', {
      requestedCount: requested.length,
      connectedCount: connected.length,
      failedCount: failed.length,
      pendingCount: stillPending.length,
      needsAuthCount: needsAuth.length,
      disabledCount: disabled.length,
      unknownCount: unknown.length,
      waitMs,
      matched: ready,
      matchType:
        'wait' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      success: ready,
    })
    return {
      data: {
        ready,
        connected,
        failed,
        stillPending,
        needsAuth,
        disabled,
        unknown,
      },
    }
  },
  renderToolUseMessage,
  userFacingName,
  mapToolResultToToolResultBlockParam(
    content: Output,
    toolUseID: string,
  ): ToolResultBlockParam {
    const lines = [
      `ready: ${content.ready}`,
      content.connected.length
        ? `Connected (their tools are now available — call them directly): ${content.connected.join(', ')}`
        : '',
      content.failed.length
        ? `Failed to connect: ${content.failed.join(', ')}`
        : '',
      content.stillPending.length
        ? `Still connecting (try again or proceed without): ${content.stillPending.join(', ')}`
        : '',
      content.needsAuth.length
        ? `Needs authentication (ask the user to run /mcp): ${content.needsAuth.join(', ')}`
        : '',
      content.disabled.length
        ? `Disabled (ask the user to enable via /mcp): ${content.disabled.join(', ')}`
        : '',
      content.unknown.length
        ? `Unknown (no MCP server with this name is configured): ${content.unknown.join(', ')}`
        : '',
    ].filter(Boolean)
    return {
      type: 'tool_result',
      tool_use_id: toolUseID,
      content: lines.join('\n'),
      is_error: !content.ready,
    }
  },
} satisfies ToolDef<InputSchema, Output>)
