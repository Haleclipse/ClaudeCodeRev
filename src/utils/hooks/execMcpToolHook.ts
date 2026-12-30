import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import type { HookEvent } from 'src/entrypoints/agentSdkTypes.js'
import { getMcpClientsFromAccessor } from '../../bootstrap/state.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
import { createCombinedAbortSignal } from '../combinedAbortSignal.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import type { McpToolHook } from '../settings/types.js'
import { jsonStringify } from '../slowOperations.js'
import { TOOL_HOOK_EXECUTION_TIMEOUT_MS } from './hookTimeouts.js'

/**
 * Replace `${a.b.c}` references in every string of `input` with the value at
 * that path of `hookInput` (empty string when missing, JSON for objects).
 */
function interpolateHookInput(input: unknown, hookInput: unknown): unknown {
  const lookup = (path: string): unknown => {
    let value: unknown = hookInput
    for (const key of path.split('.')) {
      if (value == null || typeof value !== 'object') return undefined
      value = (value as Record<string, unknown>)[key]
    }
    return value
  }

  const interpolate = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return node.replace(
        /\$\{([a-zA-Z_][a-zA-Z0-9_.]*)\}/g,
        (_match, path: string) => {
          const value = lookup(path)
          if (value === undefined || value === null) return ''
          return typeof value === 'object' ? jsonStringify(value) : String(value)
        },
      )
    }
    if (Array.isArray(node)) return node.map(interpolate)
    if (node !== null && typeof node === 'object') {
      const result: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(node)) {
        result[key] = interpolate(value)
      }
      return result
    }
    return node
  }

  return interpolate(input)
}

/**
 * Execute an mcp_tool hook: call `hook.tool` on the connected MCP server
 * `hook.server`, with `hook.input` interpolated from the hook input.
 */
export async function execMcpToolHook(
  hook: McpToolHook,
  hookEvent: HookEvent,
  hookInput: unknown,
  mcpClients: MCPServerConnection[] | undefined,
  signal?: AbortSignal,
  defaultTimeoutMs: number = TOOL_HOOK_EXECUTION_TIMEOUT_MS,
): Promise<{
  ok: boolean
  body: string
  error?: string
  aborted?: boolean
}> {
  const clients = mcpClients ?? getMcpClientsFromAccessor()
  if (clients === undefined) {
    const msg = `mcp_tool hooks are not available for the '${hookEvent}' hook event (no MCP client context)`
    logForDebugging(`Hooks: mcp_tool hook skipped — ${msg}`, {
      level: 'warn',
    })
    return { ok: false, body: '', error: msg }
  }

  const connection = clients.find(c => c.name === hook.server)
  if (!connection || connection.type !== 'connected') {
    const msg = `MCP server '${hook.server}' not connected`
    logForDebugging(`Hooks: mcp_tool hook skipped — ${msg}`, {
      level: 'warn',
    })
    return { ok: false, body: '', error: msg }
  }

  const args = hook.input
    ? (interpolateHookInput(hook.input, hookInput) as Record<string, unknown>)
    : {}

  const timeoutMs = hook.timeout ? hook.timeout * 1000 : defaultTimeoutMs

  const { signal: combinedSignal, cleanup } = createCombinedAbortSignal(
    signal,
    { timeoutMs },
  )

  try {
    logForDebugging(
      `Hooks: mcp_tool calling ${hook.server}/${hook.tool} with ${Object.keys(args).length} arg(s)`,
    )
    const result = await connection.client.callTool(
      { name: hook.tool, arguments: args },
      CallToolResultSchema,
      { signal: combinedSignal, timeout: timeoutMs },
    )
    cleanup()

    const body = Array.isArray(result.content)
      ? result.content
          .map(block => (block.type === 'text' ? block.text : `[${block.type}]`))
          .join('\n')
      : ''
    if (result.isError) {
      return { ok: false, body, error: body || 'MCP tool returned an error' }
    }
    return { ok: true, body }
  } catch (e) {
    cleanup()
    if (combinedSignal.aborted) {
      return { ok: false, body: '', aborted: true }
    }
    const errorMsg = errorMessage(e)
    logForDebugging(`Hooks: mcp_tool hook error: ${errorMsg}`, {
      level: 'error',
    })
    return { ok: false, body: '', error: errorMsg }
  }
}
