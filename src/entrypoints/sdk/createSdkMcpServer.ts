/**
 * In-process MCP servers of the Agent SDK: tool() and createSdkMcpServer().
 */

import type {
  McpSdkServerConfigWithInstance,
  SdkMcpToolDefinition,
} from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type {
  CallToolResult,
  ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js'
import { globalRegistry } from 'zod/v4'

export function tool(
  name: string,
  description: string,
  inputSchema: any,
  handler: (args: any, extra: unknown) => Promise<CallToolResult>,
  extras?: {
    annotations?: ToolAnnotations
    searchHint?: string
    alwaysLoad?: boolean
  },
): SdkMcpToolDefinition<any> {
  const meta: Record<string, unknown> = {}
  if (extras?.searchHint) meta['anthropic/searchHint'] = extras.searchHint
  if (extras?.alwaysLoad) meta['anthropic/alwaysLoad'] = true
  return {
    name,
    description,
    inputSchema,
    handler,
    annotations: extras?.annotations,
    _meta: Object.keys(meta).length > 0 ? meta : undefined,
  }
}

export function createSdkMcpServer(options: {
  name: string
  version?: string
  tools?: Array<SdkMcpToolDefinition<any>>
  /**
   * Every tool of this server is kept out of tool search deferral, via
   * `_meta['anthropic/alwaysLoad']`.
   */
  alwaysLoad?: boolean
  /** Server instructions reported to the client on initialize. */
  instructions?: string
}): McpSdkServerConfigWithInstance {
  const server = new McpServer(
    { name: options.name, version: options.version ?? '1.0.0' },
    {
      capabilities: { tools: options.tools ? {} : undefined },
      instructions: options.instructions,
    },
  )
  if (options.tools) {
    options.tools.forEach(definition => {
      // Field descriptions of a schema built with another zod instance are
      // missing from this one's registry
      for (const field of Object.values(definition.inputSchema as object)) {
        if (!isZod4Schema(field)) continue
        const description = field.description
        if (description && !globalRegistry.has(field)) {
          globalRegistry.add(field, { description })
        }
      }
      server.registerTool(
        definition.name,
        {
          description: definition.description,
          inputSchema: definition.inputSchema as any,
          annotations: definition.annotations,
          _meta: options.alwaysLoad
            ? { 'anthropic/alwaysLoad': true, ...definition._meta }
            : definition._meta,
        },
        definition.handler as any,
      )
    })
  }
  return { type: 'sdk', name: options.name, instance: server }
}

function isZod4Schema(value: unknown): value is any {
  return typeof value === 'object' && value !== null && '_zod' in value
}
