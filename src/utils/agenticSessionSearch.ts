import { dirname, sep } from 'path'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import { query } from '../query.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import type { Tool, ToolUseContext } from '../Tool.js'
import { FileReadTool } from '../tools/FileReadTool/FileReadTool.js'
import { GrepTool } from '../tools/GrepTool/GrepTool.js'
import type { LogOption } from '../types/logs.js'
import type { Message } from '../types/message.js'
import { NOOP_AGENT_LIFECYCLE } from './agentLifecycle.js'
import { uniq } from './array.js'
import { NOOP_SET_CLASSIFIER_APPROVALS } from './classifierApprovals.js'
import { logForDebugging } from './debug.js'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from './fileStateCache.js'
import { NOOP_SESSION_HOOKS_REGISTRY } from './hooks/noopSessionHooksRegistry.js'
import { getLogDisplayTitle, logError } from './log.js'
import { createUserMessage } from './messages.js'
import { getMainLoopModel } from './model/model.js'
import { expandPath } from './path.js'
import { hasPermissionsToUseTool } from './permissions/permissions.js'
import { getSessionIdFromLog } from './sessionStorage.js'
import { jsonParse } from './slowOperations.js'
import { NOOP_TEAMMATE_COLORS } from './swarm/teammateColors.js'
import { asSystemPrompt } from './systemPromptType.js'
import { NOOP_TASK_REGISTRY } from './task/noopTaskRegistry.js'

const MAX_TURNS = 20
// Recent sessions listed in the prompt as hints; the match may be older
const MAX_LISTED_SESSIONS = 50
const SEARCH_TOOLS = [GrepTool, FileReadTool]

const SESSION_SEARCH_SYSTEM_PROMPT = `You are searching for past Claude Code conversation sessions on behalf of the user.

Session transcripts are stored as .jsonl files under the projects directory. Each line is a JSON message; user and assistant messages contain a "content" field with the conversation text. The filename (without .jsonl) is the session ID.

You have Grep and Read tools. Use Grep with files_with_matches mode to scan transcript content efficiently before reading individual files.

When you have identified the matching sessions, end with ONLY a JSON object on its own line:
{"session_ids": ["<uuid>", ...]}

Return session IDs ordered by relevance (most relevant first). Return an empty array if nothing matches.`

function formatRecentSessions(logs: LogOption[]): string {
  return logs
    .slice(0, MAX_LISTED_SESSIONS)
    .map(log => {
      const id = getSessionIdFromLog(log) ?? '?'
      const title = getLogDisplayTitle(log)
      const parts = [id, title]
      if (log.tag) parts.push(`[tag: ${log.tag}]`)
      if (log.gitBranch) parts.push(`[branch: ${log.gitBranch}]`)
      if (log.projectPath) parts.push(`[path: ${log.projectPath}]`)
      return parts.join(' ')
    })
    .join('\n')
}

/** Non-interactive tool context whose working directories are the transcript dirs. */
function createSearchToolUseContext(
  tools: Tool[],
  messages: Message[],
  abortController: AbortController,
  transcriptDirs: string[],
): ToolUseContext {
  const defaultState = getDefaultAppState()
  const additionalWorkingDirectories = new Map(
    transcriptDirs.map(dir => [dir, { path: dir, source: 'session' as const }]),
  )
  const appState = {
    ...defaultState,
    toolPermissionContext: {
      ...defaultState.toolPermissionContext,
      additionalWorkingDirectories,
    },
  }
  return {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: getMainLoopModel(),
      tools,
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
    abortController,
    readFileState: createFileStateCacheWithSizeLimit(
      READ_FILE_STATE_CACHE_SIZE,
    ),
    getAppState: () => appState,
    setAppState: () => {},
    getToolPermissionContext: () => appState.toolPermissionContext,
    getEffortValue: () => appState.effortValue,
    getAutoCompactWindow: () => appState.autoCompactWindow,
    getFastMode: () => appState.fastMode,
    getCacheBreakerPhrase: () => appState.cacheBreakerPhrase,
    getMcp: () => appState.mcp,
    getWebBrowser: () => appState.webBrowser,
    getComputerUseMcpState: () => appState.computerUseMcpState,
    setActiveGoal: () => {},
    setCacheBreakerPhrase: () => {},
    setEffortValue: () => {},
    setAutoCompactWindow: () => {},
    setBriefTranscript: () => {},
    setIsBriefOnly: () => {},
    setExpandedView: () => {},
    setPostTurnSummary: () => {},
    setStandaloneAgentContext: () => {},
    setToolPermissionContext: () => {},
    taskRegistry: NOOP_TASK_REGISTRY,
    sessionHooksRegistry: NOOP_SESSION_HOOKS_REGISTRY,
    setClassifierApprovals: NOOP_SET_CLASSIFIER_APPROVALS,
    getReplContexts: () => ({}),
    setReplContext: () => {},
    setWebBrowserSlice: () => {},
    agentLifecycle: NOOP_AGENT_LIFECYCLE,
    teammateColors: NOOP_TEAMMATE_COLORS,
    messages,
    turnStartIndex: 0,
    setInProgressToolUseIDs: () => {},
    addResponseLength: () => {},
    resetResponseLength: () => {},
    getFileHistoryState: () => undefined,
    applyFileHistoryOp: () => {},
    applyAttributionOp: () => {},
  } as unknown as ToolUseContext
}

/**
 * Permission check for the search agent: anything that would prompt is
 * denied, and allowed paths must stay inside the transcript directories.
 */
function createSearchCanUseTool(transcriptDirs: string[]): CanUseToolFn {
  const deny = (message: string) => ({
    behavior: 'deny' as const,
    message,
    decisionReason: {
      type: 'other' as const,
      reason: 'session_search_out_of_scope',
    },
  })
  return async (tool, input, ...rest) => {
    const decision = await hasPermissionsToUseTool(tool, input, ...rest)
    if (decision.behavior === 'ask') return deny(decision.message)
    if (decision.behavior === 'allow') {
      const rawPath = tool.getPath?.(input)
      const path = rawPath && expandPath(rawPath)
      if (
        path &&
        !transcriptDirs.some(dir => path === dir || path.startsWith(dir + sep))
      )
        return deny(`${path} is outside the session transcript directories`)
    }
    return decision
  }
}

function getFinalAssistantText(messages: Message[]): string {
  const last = messages.findLast(message => message.type === 'assistant')
  if (!last || last.type !== 'assistant') return ''
  return last.message.content
    .filter(block => block.type === 'text')
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

/**
 * Agentic session search: a Grep/Read agent searches the transcript
 * directories of the candidate sessions for the query and returns matching
 * session ids, ordered by relevance.
 */
export async function agenticSessionSearch(
  searchQuery: string,
  logs: LogOption[],
  signal?: AbortSignal,
): Promise<LogOption[]> {
  if (!searchQuery.trim() || logs.length === 0) return []
  const transcriptDirs = uniq(
    logs
      .map(log => log.fullPath && dirname(log.fullPath))
      .filter(dir => dir != null),
  ) as string[]
  if (transcriptDirs.length === 0) return []

  const recentSessions = formatRecentSessions(logs)
  const prompt = `Search query: "${searchQuery}"

Search ONLY these transcript directories (other paths are out of scope):
${transcriptDirs.join('\n')}

Recent sessions (id title metadata) — partial list, the match may not be here:
${recentSessions}

Find sessions whose transcript content matches the query by grepping the .jsonl files under the directories above.`
  const messages: Message[] = [createUserMessage({ content: prompt })]
  if (signal?.aborted) return []

  const abortController = new AbortController()
  const onAbort = () => abortController.abort()
  signal?.addEventListener('abort', onAbort)
  const toolUseContext = createSearchToolUseContext(
    SEARCH_TOOLS,
    messages,
    abortController,
    transcriptDirs,
  )
  logForDebugging(
    `Agentic search: querying ${logs.length} logs for "${searchQuery}" across ${transcriptDirs.length} dirs`,
  )

  const transcript: Message[] = [...messages]
  try {
    for await (const event of query({
      messages,
      systemPrompt: asSystemPrompt([SESSION_SEARCH_SYSTEM_PROMPT]),
      userContext: {},
      systemContext: {},
      canUseTool: createSearchCanUseTool(transcriptDirs),
      toolUseContext,
      querySource: 'session_search',
      maxTurns: MAX_TURNS,
    })) {
      if (
        event.type === 'stream_event' ||
        event.type === 'stream_request_start'
      )
        continue
      if (event.type === 'assistant' || event.type === 'user')
        transcript.push(event)
    }
  } catch (error) {
    if (abortController.signal.aborted) return []
    logError(error)
    return []
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }

  const finalText = getFinalAssistantText(transcript)
  logForDebugging(`Agentic search response: ${finalText}`)
  const idsJson = Array.from(
    finalText.matchAll(/"session_ids"\s*:\s*(\[[^\]]*\])/g),
  ).at(-1)?.[1]
  if (!idsJson) {
    logForDebugging('Agentic search: no session_ids array in final response')
    return []
  }
  let sessionIds: string[]
  try {
    sessionIds = uniq(jsonParse(idsJson) as string[])
  } catch (error) {
    logError(error)
    return []
  }

  const logsById = new Map<string, LogOption>()
  for (const log of logs) {
    const id = getSessionIdFromLog(log)
    if (id) logsById.set(id, log)
  }
  const found = sessionIds
    .map(id => logsById.get(id))
    .filter(log => log !== undefined)
  logForDebugging(
    `Agentic search found ${found.length}/${sessionIds.length} resumable sessions`,
  )
  return found
}
