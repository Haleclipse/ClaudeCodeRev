import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type ListToolsResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { createSkillState, setSkillState } from 'src/skills/loadSkillsDir.js'
import { getDefaultAppState } from 'src/state/AppStateStore.js'
import review from '../commands/review.js'
import type { Command } from '../commands.js'
import {
  findToolByName,
  getEmptyToolPermissionContext,
  type ToolUseContext,
} from '../Tool.js'
import { getTools } from '../tools.js'
import { createAbortController } from '../utils/abortController.js'
import { NOOP_AGENT_LIFECYCLE } from '../utils/agentLifecycle.js'
import { NOOP_SET_CLASSIFIER_APPROVALS } from '../utils/classifierApprovals.js'
import { logForDebugging } from '../utils/debug.js'
import { AbortError, ShellError } from '../utils/errors.js'
import { createFileStateCacheWithSizeLimit } from '../utils/fileStateCache.js'
import { NOOP_SESSION_HOOKS_REGISTRY } from '../utils/hooks/noopSessionHooksRegistry.js'
import { logError } from '../utils/log.js'
import { messageQueue } from '../utils/messageQueueManager.js'
import { createAssistantMessage } from '../utils/messages.js'
import { getMainLoopModel } from '../utils/model/model.js'
import { hasPermissionsToUseTool } from '../utils/permissions/permissions.js'
import { setCwd } from '../utils/Shell.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { NOOP_TEAMMATE_COLORS } from '../utils/swarm/teammateColors.js'
import { NOOP_TASK_REGISTRY } from '../utils/task/noopTaskRegistry.js'
import { getErrorParts } from '../utils/toolErrors.js'
import { zodToJsonSchema } from '../utils/zodToJsonSchema.js'

type ToolInput = Tool['inputSchema']

const MCP_COMMANDS: Command[] = [review]

export async function startMCPServer(
  cwd: string,
  debug: boolean,
  verbose: boolean,
): Promise<void> {
  setCwd(cwd)
  const server = createMCPServer(debug, verbose)
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

export function createMCPServer(debug: boolean, verbose: boolean): Server {
  // Start from fresh dynamic / conditional skill state
  setSkillState(createSkillState())
  // Use size-limited LRU cache for readFileState to prevent unbounded memory growth
  // 100 files and 25MB limit should be sufficient for MCP server operations
  const READ_FILE_STATE_CACHE_SIZE = 100
  const readFileStateCache = createFileStateCacheWithSizeLimit(
    READ_FILE_STATE_CACHE_SIZE,
  )
  const server = new Server(
    {
      name: 'claude/tengu',
      version: MACRO.VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  )

  server.setRequestHandler(
    ListToolsRequestSchema,
    async (): Promise<ListToolsResult> => {
      // TODO: Also re-expose any MCP tools
      const toolPermissionContext = getEmptyToolPermissionContext()
      const tools = getTools(toolPermissionContext)
      return {
        tools: await Promise.all(
          tools.map(async tool => ({
            ...tool,
            description: await tool.prompt({
              getToolPermissionContext: async () => toolPermissionContext,
              tools,
              agents: [],
            }),
            inputSchema: zodToJsonSchema(tool.inputSchema) as ToolInput,
            outputSchema: undefined,
          })),
        ),
      }
    },
  )

  server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params: { name, arguments: args } }): Promise<CallToolResult> => {
      const toolPermissionContext = getEmptyToolPermissionContext()
      // TODO: Also re-expose any MCP tools
      const tools = getTools(toolPermissionContext)
      const tool = findToolByName(tools, name)
      if (!tool) {
        throw new Error(`Tool ${name} not found`)
      }

      // Assume MCP servers do not read messages separately from the tool
      // call arguments.
      const toolUseContext: ToolUseContext = {
        abortController: createAbortController(),
        messageQueue,
        options: {
          commands: MCP_COMMANDS,
          tools,
          mainLoopModel: getMainLoopModel(),
          thinkingConfig: { type: 'disabled' },
          mcpClients: [],
          mcpResources: {},
          isNonInteractiveSession: true,
          debug,
          verbose,
          agentDefinitions: { activeAgents: [], allAgents: [] },
        },
        getAppState: () => getDefaultAppState(),
        setAppState: () => {},
        getToolPermissionContext: () =>
          getDefaultAppState().toolPermissionContext,
        getEffortValue: () => undefined,
        getAutoCompactWindow: () => undefined,
        getFastMode: () => false,
        getCacheBreakerPhrase: () => undefined,
        getMcp: () => getDefaultAppState().mcp,
        getWebBrowser: () => getDefaultAppState().webBrowser,
        getComputerUseMcpState: () => getDefaultAppState().computerUseMcpState,
        applyFlagSettings: () => {},
        setToolPermissionContext: () => {},
        taskRegistry: NOOP_TASK_REGISTRY,
        sessionHooksRegistry: NOOP_SESSION_HOOKS_REGISTRY,
        setClassifierApprovals: NOOP_SET_CLASSIFIER_APPROVALS,
        getReplContexts: () => ({}),
        setReplContext: () => {},
        setWebBrowserSlice: () => {},
        agentLifecycle: NOOP_AGENT_LIFECYCLE,
        teammateColors: NOOP_TEAMMATE_COLORS,
        messages: [],
        turnStartIndex: 0,
        readFileState: readFileStateCache,
        addResponseLength: () => {},
        resetResponseLength: () => {},
        getFileHistoryState: () => {
          return undefined
        },
        applyFileHistoryOp: () => {},
        applyAttributionOp: () => {},
      }

      // TODO: validate input types with zod
      try {
        if (!tool.isEnabled()) {
          const message = `Tool ${name} is not enabled`
          logForDebugging(`MCP server: ${message}`, { level: 'error' })
          return { isError: true, content: [{ type: 'text', text: message }] }
        }
        const validationResult = await tool.validateInput?.(
          (args as never) ?? {},
          toolUseContext,
        )
        if (validationResult && !validationResult.result) {
          const message = `Tool ${name} input is invalid: ${validationResult.message}`
          logForDebugging(`MCP server: ${message}`, { level: 'error' })
          return { isError: true, content: [{ type: 'text', text: message }] }
        }
        const finalResult = await tool.call(
          (args ?? {}) as never,
          toolUseContext,
          hasPermissionsToUseTool,
          createAssistantMessage({
            content: [],
          }),
        )

        return {
          content: [
            {
              type: 'text' as const,
              text:
                typeof finalResult === 'string'
                  ? finalResult
                  : jsonStringify(finalResult.data),
            },
          ],
        }
      } catch (error) {
        const parts =
          error instanceof Error ? getErrorParts(error) : [String(error)]
        const errorText = parts.filter(Boolean).join('\n').trim() || 'Error'
        // An abort or a failed shell command is an expected tool outcome
        if (error instanceof AbortError || error instanceof ShellError) {
          logForDebugging(`MCP server tool call '${name}' failed: ${errorText}`, {
            level: 'error',
          })
        } else {
          logError(error)
        }

        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: errorText,
            },
          ],
        }
      }
    },
  )

  return server
}
