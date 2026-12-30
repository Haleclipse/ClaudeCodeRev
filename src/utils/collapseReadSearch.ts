import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { isTinyMemoryEnabled } from '../memdir/paths.js'
import { findToolByName, type Tools } from '../Tool.js'
import {
  AGENT_TOOL_NAME,
  LEGACY_AGENT_TOOL_NAME,
} from '../tools/AgentTool/constants.js'
import { extractBashCommentLabel } from '../tools/BashTool/commentLabel.js'
import { FILE_EDIT_TOOL_NAME } from '../tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from '../tools/FileWriteTool/prompt.js'
import { REPL_TOOL_NAME } from '../tools/REPLTool/constants.js'
import { getReplPrimitiveTools } from '../tools/REPLTool/primitiveTools.js'
import {
  type BranchAction,
  type CommitKind,
  detectGitOperation,
  type PrAction,
} from '../tools/shared/gitOperationTracking.js'
import { TOOL_SEARCH_TOOL_NAME } from '../tools/ToolSearchTool/prompt.js'
import type {
  CollapsedReadSearchGroup,
  CollapsibleMessage,
  RenderableMessage,
  StopHookInfo,
  SystemStopHookSummaryMessage,
} from '../types/message.js'
import { uniq } from './array.js'
import { countEditLines, EDIT_TOOL_NAMES } from './editDiffStats.js'
import { getDisplayPath } from './file.js'
import { isFullscreenEnvEnabled } from './fullscreen.js'
import {
  isAutoManagedMemoryFile,
  isAutoManagedMemoryPattern,
  isMemoryDirectory,
  isShellCommandTargetingMemory,
} from './memoryFileDetection.js'
import { SHELL_TOOL_NAMES } from './shell/shellToolUtils.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const teamMemOps = feature('TEAMMEM')
  ? (require('./teamMemoryOps.js') as typeof import('./teamMemoryOps.js'))
  : null
const SNIP_TOOL_NAME = feature('HISTORY_SNIP')
  ? (
      require('../tools/SnipTool/prompt.js') as typeof import('../tools/SnipTool/prompt.js')
    ).SNIP_TOOL_NAME
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

// Per-agent tool counts carried on Agent tool results (AgentTool toolStats).
type AgentToolStats = {
  readCount: number
  searchCount: number
  bashCount: number
  editFileCount: number
  linesAdded: number
  linesRemoved: number
  otherToolCount: number
}

/**
 * Result of checking if a tool use is a search or read operation.
 */
export type SearchOrReadResult = {
  isCollapsible: boolean
  isSearch: boolean
  isRead: boolean
  isList: boolean
  isREPL: boolean
  /** True if this is a Write/Edit targeting a memory file */
  isMemoryWrite: boolean
  /**
   * True for meta-operations that should be absorbed into a collapse group
   * without incrementing any count (Snip, ToolSearch). They remain visible
   * in verbose mode via the groupMessages iteration.
   */
  isAbsorbedSilently: boolean
  /** MCP server name when this is an MCP tool */
  mcpServerName?: string
  /** Bash command that is NOT a search/read (under fullscreen mode) */
  isBash?: boolean
}

/**
 * Extract the primary file/directory path from a tool_use input.
 * Handles both `file_path` (Read/Write/Edit) and `path` (Grep/Glob).
 */
function getFilePathFromToolInput(toolInput: unknown): string | undefined {
  const input = toolInput as
    | { file_path?: string; path?: string; pattern?: string; glob?: string }
    | undefined
  return input?.file_path ?? input?.path
}

/**
 * Check if a search tool use targets memory files by examining its path, pattern, and glob.
 */
function isMemorySearch(toolInput: unknown): boolean {
  const input = toolInput as
    | { path?: string; pattern?: string; glob?: string; command?: string }
    | undefined
  if (!input) {
    return false
  }
  // Check if the search path targets a memory file or directory (Grep/Glob tools)
  if (input.path) {
    if (isAutoManagedMemoryFile(input.path) || isMemoryDirectory(input.path)) {
      return true
    }
  }
  // Check glob patterns that indicate memory file access
  if (input.glob && isAutoManagedMemoryPattern(input.glob)) {
    return true
  }
  // For shell commands (bash grep/rg, PowerShell Select-String, etc.),
  // check if the command targets memory paths
  if (input.command && isShellCommandTargetingMemory(input.command)) {
    return true
  }
  return false
}

/**
 * Check if a Write or Edit tool use targets a memory file and should be collapsed.
 */
function isMemoryWriteOrEdit(toolName: string, toolInput: unknown): boolean {
  if (toolName !== FILE_WRITE_TOOL_NAME && toolName !== FILE_EDIT_TOOL_NAME) {
    return false
  }
  const filePath = getFilePathFromToolInput(toolInput)
  return filePath !== undefined && isAutoManagedMemoryFile(filePath)
}

// ~5 lines × ~60 cols. Generous static cap — the renderer lets Ink wrap.
const MAX_HINT_CHARS = 300

/**
 * Format a bash command for the ⎿ hint. Drops blank lines, collapses runs of
 * inline whitespace, then caps total length. Newlines are preserved so the
 * renderer can indent continuation lines under ⎿.
 */
function commandAsHint(command: string): string {
  const cleaned =
    '$ ' +
    command
      .split('\n')
      .map(l => l.replace(/\s+/g, ' ').trim())
      .filter(l => l !== '')
      .join('\n')
  return cleaned.length > MAX_HINT_CHARS
    ? cleaned.slice(0, MAX_HINT_CHARS - 1) + '…'
    : cleaned
}

/**
 * Checks if a tool is a search/read operation using the tool's isSearchOrReadCommand method.
 * Also treats Write/Edit of memory files as collapsible.
 * Returns detailed information about whether it's a search or read operation.
 */
export function getToolSearchOrReadInfo(
  toolName: string,
  toolInput: unknown,
  tools: Tools,
): SearchOrReadResult {
  // REPL is absorbed silently — its inner tool calls are emitted as virtual
  // messages (isVirtual: true) via newMessages and flow through this function
  // as regular Read/Grep/Bash messages. The REPL wrapper itself contributes
  // no counts and doesn't break the group, so consecutive REPL calls merge.
  if (toolName === REPL_TOOL_NAME) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: true,
      isMemoryWrite: false,
      isAbsorbedSilently: true,
    }
  }

  // Memory file writes/edits are collapsible
  if (isMemoryWriteOrEdit(toolName, toolInput)) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: true,
      isAbsorbedSilently: false,
    }
  }

  // Meta-operations absorbed silently: Snip (context cleanup) and ToolSearch
  // (lazy tool schema loading). Neither should break a collapse group or
  // contribute to its count, but both stay visible in verbose mode.
  if (
    (feature('HISTORY_SNIP') && toolName === SNIP_TOOL_NAME) ||
    (isFullscreenEnvEnabled() && toolName === TOOL_SEARCH_TOOL_NAME)
  ) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isAbsorbedSilently: true,
    }
  }

  // Fallback to REPL primitives: in REPL mode, Bash/Read/Grep/etc. are
  // stripped from the execution tools list, but REPL emits them as virtual
  // messages. Without the fallback they'd return isCollapsible: false and
  // vanish from the summary line.
  const tool =
    findToolByName(tools, toolName) ??
    findToolByName(getReplPrimitiveTools(), toolName)
  // MCP tool calls are always collapsible, grouped by server
  if (tool?.isMcp) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isAbsorbedSilently: false,
      mcpServerName: tool.mcpInfo?.serverName,
    }
  }
  if (!tool?.isSearchOrReadCommand) {
    return {
      isCollapsible: false,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isAbsorbedSilently: false,
    }
  }
  // The tool's isSearchOrReadCommand method handles its own input validation via safeParse,
  // so passing the raw input is safe. The type assertion is necessary because Tool[] uses
  // the default generic which expects { [x: string]: any }, but we receive unknown at runtime.
  const result = tool.isSearchOrReadCommand(
    toolInput as { [x: string]: unknown },
  )
  const isList = result.isList ?? false
  const isCollapsible = result.isSearch || result.isRead || isList
  const isShellTool = SHELL_TOOL_NAMES.includes(toolName)
  // Under fullscreen mode, non-search/read shell commands are also collapsible
  // as their own category — "Ran N bash commands" instead of breaking the group.
  return {
    isCollapsible:
      isCollapsible || (isFullscreenEnvEnabled() ? isShellTool : false),
    isSearch: result.isSearch,
    isRead: result.isRead,
    isList,
    isREPL: false,
    isMemoryWrite: false,
    isAbsorbedSilently: false,
    isBash: isFullscreenEnvEnabled()
      ? !isCollapsible && isShellTool
      : undefined,
  }
}

/**
 * Check if a tool_use content block is a search/read operation.
 * Returns { isSearch, isRead, isREPL } if it's a collapsible search/read, null otherwise.
 */
export function getSearchOrReadFromContent(
  content: { type: string; name?: string; input?: unknown } | undefined,
  tools: Tools,
): {
  isSearch: boolean
  isRead: boolean
  isList: boolean
  isREPL: boolean
  isMemoryWrite: boolean
  isAbsorbedSilently: boolean
  mcpServerName?: string
  isBash?: boolean
} | null {
  if (content?.type === 'tool_use' && content.name) {
    const info = getToolSearchOrReadInfo(content.name, content.input, tools)
    if (info.isCollapsible || info.isREPL) {
      return {
        isSearch: info.isSearch,
        isRead: info.isRead,
        isList: info.isList,
        isREPL: info.isREPL,
        isMemoryWrite: info.isMemoryWrite,
        isAbsorbedSilently: info.isAbsorbedSilently,
        mcpServerName: info.mcpServerName,
        isBash: info.isBash,
      }
    }
  }
  return null
}

type CollapsibleToolInfo = {
  name: string
  input: unknown
  isSearch: boolean
  isRead: boolean
  isList: boolean
  isREPL: boolean
  isMemoryWrite: boolean
  isAbsorbedSilently: boolean
  mcpServerName?: string
  isBash?: boolean
  toolUseIds: string[]
  toolUseCount: number
  /** The paths of a plain read; null for any other kind of use */
  readPaths: ReadPathInfo[] | null
}

type ReadPathInfo = {
  path: string
  isTeamMem: boolean
  isAutoManagedMemory: boolean
}

// Classifications by tool list, then by message
const toolInfoCache = new WeakMap<
  Tools,
  WeakMap<RenderableMessage, CollapsibleToolInfo | null>
>()

/** getCollapsibleToolInfo, computed once per tool list and message. */
function getCachedCollapsibleToolInfo(
  msg: RenderableMessage,
  tools: Tools,
): CollapsibleToolInfo | null {
  let byMessage = toolInfoCache.get(tools)
  if (!byMessage) {
    byMessage = new WeakMap()
    toolInfoCache.set(tools, byMessage)
  }
  const cached = byMessage.get(msg)
  if (cached !== undefined) return cached
  const info = getCollapsibleToolInfo(msg, tools)
  byMessage.set(msg, info)
  return info
}

/**
 * Get the tool name, input, search/read info, tool_use ids and, for plain
 * reads, the file paths of a message that is a collapsible tool use.
 * Returns null if the message is not a collapsible tool use.
 */
function getCollapsibleToolInfo(
  msg: RenderableMessage,
  tools: Tools,
): CollapsibleToolInfo | null {
  let info:
    | Omit<CollapsibleToolInfo, 'toolUseIds' | 'toolUseCount' | 'readPaths'>
    | null = null
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    const searchOrRead = getSearchOrReadFromContent(content, tools)
    if (searchOrRead && content?.type === 'tool_use') {
      info = { name: content.name, input: content.input, ...searchOrRead }
    }
  } else if (msg.type === 'grouped_tool_use') {
    // For grouped tool uses, check the first message's input
    const firstContent = msg.messages[0]?.message.content[0]
    const searchOrRead = getSearchOrReadFromContent(
      firstContent
        ? { type: 'tool_use', name: msg.toolName, input: firstContent.input }
        : undefined,
      tools,
    )
    if (searchOrRead && firstContent?.type === 'tool_use') {
      info = {
        name: msg.toolName,
        input: firstContent.input,
        ...searchOrRead,
      }
    }
  }
  if (!info) return null

  const isPlainRead =
    !info.isMemoryWrite &&
    !info.isAbsorbedSilently &&
    !info.mcpServerName &&
    !(isFullscreenEnvEnabled() && info.isBash) &&
    !info.isList &&
    !info.isSearch
  let readPaths: ReadPathInfo[] | null = null
  if (isPlainRead) {
    readPaths = getFilePathsFromReadMessage(msg).map(path => ({
      path,
      isTeamMem: teamMemOps?.isTeamMemFile(path) ?? false,
      isAutoManagedMemory: isAutoManagedMemoryFile(path),
    }))
  }
  return {
    ...info,
    toolUseIds: getToolUseIdsFromMessage(msg),
    toolUseCount: countToolUses(msg),
    readPaths,
  }
}

/**
 * Check if a message is assistant text that should break a group.
 */
function isTextBreaker(msg: RenderableMessage): boolean {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    if (content?.type === 'text' && content.text.trim().length > 0) {
      return true
    }
  }
  return false
}

function isPreToolHookSummary(
  msg: RenderableMessage,
): msg is SystemStopHookSummaryMessage {
  return (
    msg.type === 'system' &&
    msg.subtype === 'stop_hook_summary' &&
    msg.hookLabel === 'PreToolUse'
  )
}

/** Every recalled memory is a tiny-memory synthesis ("<synthesis:" path). */
function isAllMemorySyntheses(memories: { path: string }[]): boolean {
  return (
    memories.length > 0 && memories.every(m => m.path.startsWith('<synthesis:'))
  )
}

/**
 * Check if a message should be skipped (not break the group, just passed through).
 * This includes thinking blocks, redacted thinking, attachments, etc.
 */
function shouldSkipMessage(msg: RenderableMessage): boolean {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    // Skip thinking blocks and other non-text, non-tool content
    if (content?.type === 'thinking' || content?.type === 'redacted_thinking') {
      return true
    }
  }
  // Skip attachment messages
  if (msg.type === 'attachment') {
    return true
  }
  // Skip system messages
  if (msg.type === 'system') {
    return true
  }
  return false
}

/**
 * Type predicate: Check if a message starts with a tool use; whether it
 * collapses is for getCollapsibleToolInfo to say.
 */
function isCollapsibleToolUse(
  msg: RenderableMessage,
): msg is CollapsibleMessage {
  if (msg.type === 'assistant') {
    return msg.message.content[0]?.type === 'tool_use'
  }
  if (msg.type === 'grouped_tool_use') {
    return msg.messages[0]?.message.content[0]?.type === 'tool_use'
  }
  return false
}

/**
 * Type predicate: Check if a message is a tool result for collapsible tools.
 * Returns true if ALL tool results in the message are for tracked collapsible tools.
 */
function isCollapsibleToolResult(
  msg: RenderableMessage,
  collapsibleToolUseIds: Set<string>,
): msg is CollapsibleMessage {
  if (msg.type === 'user') {
    const toolResults = msg.message.content.filter(
      (c): c is { type: 'tool_result'; tool_use_id: string } =>
        c.type === 'tool_result',
    )
    // Only return true if there are tool results AND all of them are for collapsible tools
    return (
      toolResults.length > 0 &&
      toolResults.every(r => collapsibleToolUseIds.has(r.tool_use_id))
    )
  }
  return false
}

/**
 * Get all tool use IDs from a single message (handles grouped tool uses).
 */
function getToolUseIdsFromMessage(msg: RenderableMessage): string[] {
  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    if (content?.type === 'tool_use') {
      return [content.id]
    }
  }
  if (msg.type === 'grouped_tool_use') {
    return msg.messages
      .map(m => {
        const content = m.message.content[0]
        return content.type === 'tool_use' ? content.id : ''
      })
      .filter(Boolean)
  }
  return []
}

/**
 * Get all tool use IDs from a collapsed read/search group.
 */
export function getToolUseIdsFromCollapsedGroup(
  message: CollapsedReadSearchGroup,
): string[] {
  const ids: string[] = []
  for (const msg of message.messages) {
    ids.push(...getToolUseIdsFromMessage(msg))
  }
  return ids
}

/**
 * Check if any tool in a collapsed group is in progress.
 */
export function hasAnyToolInProgress(
  message: CollapsedReadSearchGroup,
  inProgressToolUseIDs: Set<string>,
): boolean {
  return getToolUseIdsFromCollapsedGroup(message).some(id =>
    inProgressToolUseIDs.has(id),
  )
}

/**
 * Get the underlying NormalizedMessage for display (timestamp/model).
 * Handles nested GroupedToolUseMessage within collapsed groups.
 * Returns a NormalizedAssistantMessage or NormalizedUserMessage (never GroupedToolUseMessage).
 */
export function getDisplayMessageFromCollapsed(
  message: CollapsedReadSearchGroup,
): Exclude<CollapsibleMessage, { type: 'grouped_tool_use' }> {
  const firstMsg = message.displayMessage
  if (firstMsg.type === 'grouped_tool_use') {
    return firstMsg.displayMessage
  }
  return firstMsg
}

/**
 * Count the number of tool uses in a message (handles grouped tool uses).
 */
function countToolUses(msg: RenderableMessage): number {
  if (msg.type === 'grouped_tool_use') {
    return msg.messages.length
  }
  return 1
}

/**
 * Extract file paths from read tool inputs in a message.
 * Returns an array of file paths (may have duplicates if same file is read multiple times in one grouped message).
 */
function getFilePathsFromReadMessage(msg: RenderableMessage): string[] {
  const paths: string[] = []

  if (msg.type === 'assistant') {
    const content = msg.message.content[0]
    if (content?.type === 'tool_use') {
      const input = content.input as { file_path?: string } | undefined
      if (input?.file_path) {
        paths.push(input.file_path)
      }
    }
  } else if (msg.type === 'grouped_tool_use') {
    for (const m of msg.messages) {
      const content = m.message.content[0]
      if (content?.type === 'tool_use') {
        const input = content.input as { file_path?: string } | undefined
        if (input?.file_path) {
          paths.push(input.file_path)
        }
      }
    }
  }

  return paths
}

/**
 * Scan a bash tool result for commit SHAs and PR URLs and push them into the
 * group accumulator. Called only for results whose tool_use_id was recorded
 * in bashCommands (non-search/read bash).
 */
function scanBashResultForGitOps(
  msg: CollapsibleMessage,
  group: GroupAccumulator,
): void {
  if (msg.type !== 'user') return
  const out = msg.toolUseResult as
    | { stdout?: string; stderr?: string }
    | undefined
  if (!out?.stdout && !out?.stderr) return
  // git push writes the ref update to stderr — scan both streams.
  const combined = (out.stdout ?? '') + '\n' + (out.stderr ?? '')
  for (const c of msg.message.content) {
    if (c.type !== 'tool_result') continue
    const command = group.bashCommands?.get(c.tool_use_id)
    if (!command) continue
    const { commit, push, branch, pr } = detectGitOperation(command, combined)
    if (commit) group.commits?.push(commit)
    if (push) group.pushes?.push(push)
    if (branch) group.branches?.push(branch)
    if (pr) group.prs?.push(pr)
    if (commit || push || branch || pr) {
      group.gitOpBashCount = (group.gitOpBashCount ?? 0) + 1
    }
  }
}

type GroupAccumulator = {
  messages: CollapsibleMessage[]
  searchCount: number
  readFilePaths: Set<string>
  // Count of read operations that don't have file paths (e.g., Bash cat commands)
  readOperationCount: number
  // Count of directory-listing operations (ls, tree, du)
  listCount: number
  toolUseIds: Set<string>
  // Memory file operation counts (tracked separately from regular counts)
  memorySearchCount: number
  memoryReadFilePaths: Set<string>
  memoryWriteCount: number
  // Team memory file operation counts (tracked separately)
  teamMemorySearchCount?: number
  teamMemoryReadFilePaths?: Set<string>
  teamMemoryWriteCount?: number
  // Non-memory search patterns for display beneath the collapsed summary
  nonMemSearchArgs: string[]
  /** Most recently added non-memory operation, pre-formatted for display */
  latestDisplayHint: string | undefined
  // MCP tool calls (tracked separately so display says "Called slack" not "Read N files")
  mcpCallCount?: number
  mcpServerNames?: Set<string>
  // Bash commands that aren't search/read (tracked separately for "Ran N bash commands")
  bashCount?: number
  // Bash tool_use_id → command string, so tool results can be scanned for
  // commit SHAs / PR URLs (surfaced as "committed abc123, created PR #42")
  bashCommands?: Map<string, string>
  commits?: { sha: string; kind: CommitKind }[]
  pushes?: { branch: string }[]
  branches?: { ref: string; action: BranchAction }[]
  prs?: { number: number; url?: string; action: PrAction }[]
  gitOpBashCount?: number
  // PreToolUse hook timing absorbed from hook summary messages
  hookTotalMs: number
  hookCount: number
  hookInfos: StopHookInfo[]
  // relevant_memories attachments absorbed into this group (auto-injected
  // memories, not explicit Read calls). Paths mirrored into readFilePaths +
  // memoryReadFilePaths so the inline "recalled N memories" text is accurate.
  relevantMemories?: { path: string; content: string; mtimeMs: number }[]
}

function createEmptyGroup(): GroupAccumulator {
  const group: GroupAccumulator = {
    messages: [],
    searchCount: 0,
    readFilePaths: new Set(),
    readOperationCount: 0,
    listCount: 0,
    toolUseIds: new Set(),
    memorySearchCount: 0,
    memoryReadFilePaths: new Set(),
    memoryWriteCount: 0,
    nonMemSearchArgs: [],
    latestDisplayHint: undefined,
    hookTotalMs: 0,
    hookCount: 0,
    hookInfos: [],
  }
  if (feature('TEAMMEM')) {
    group.teamMemorySearchCount = 0
    group.teamMemoryReadFilePaths = new Set()
    group.teamMemoryWriteCount = 0
  }
  group.mcpCallCount = 0
  group.mcpServerNames = new Set()
  if (isFullscreenEnvEnabled()) {
    group.bashCount = 0
    group.bashCommands = new Map()
    group.commits = []
    group.pushes = []
    group.branches = []
    group.prs = []
    group.gitOpBashCount = 0
  }
  return group
}

function createCollapsedGroup(
  group: GroupAccumulator,
): CollapsedReadSearchGroup {
  const firstMsg = group.messages[0]!
  // When file-path-based reads exist, use unique file count (Set.size) only.
  // Adding bash operation count on top would double-count — e.g. Read(README.md)
  // followed by Bash(wc -l README.md) should still show as 1 file, not 2.
  // Fall back to operation count only when there are no file-path reads (bash-only).
  const totalReadCount =
    group.readFilePaths.size > 0
      ? group.readFilePaths.size
      : group.readOperationCount
  // memoryReadFilePaths ⊆ readFilePaths (both populated from Read tool calls),
  // so this count is safe to subtract from totalReadCount at readCount below.
  // Absorbed relevant_memories attachments are NOT in readFilePaths — added
  // separately after the subtraction so readCount stays correct.
  const toolMemoryReadCount = group.memoryReadFilePaths.size
  const memoryReadCount =
    toolMemoryReadCount + (group.relevantMemories?.length ?? 0)
  // Non-memory read file paths: exclude memory and team memory paths
  const teamMemReadPaths = feature('TEAMMEM')
    ? group.teamMemoryReadFilePaths
    : undefined
  const nonMemReadFilePaths = [...group.readFilePaths].filter(
    p =>
      !group.memoryReadFilePaths.has(p) && !(teamMemReadPaths?.has(p) ?? false),
  )
  const teamMemSearchCount = feature('TEAMMEM')
    ? (group.teamMemorySearchCount ?? 0)
    : 0
  const teamMemReadCount = feature('TEAMMEM')
    ? (group.teamMemoryReadFilePaths?.size ?? 0)
    : 0
  const teamMemWriteCount = feature('TEAMMEM')
    ? (group.teamMemoryWriteCount ?? 0)
    : 0
  const result: CollapsedReadSearchGroup = {
    type: 'collapsed_read_search',
    // Subtract memory + team memory counts so regular counts only reflect non-memory operations
    searchCount: Math.max(
      0,
      group.searchCount - group.memorySearchCount - teamMemSearchCount,
    ),
    readCount: Math.max(
      0,
      totalReadCount - toolMemoryReadCount - teamMemReadCount,
    ),
    listCount: group.listCount,
    // REPL operations are intentionally not collapsed (see isCollapsible: false at line 32),
    // so replCount in collapsed groups is always 0. The replCount field is kept for
    // sub-agent progress display in AgentTool/UI.tsx which has a separate code path.
    replCount: 0,
    memorySearchCount: group.memorySearchCount,
    memoryReadCount,
    memoryWriteCount: group.memoryWriteCount,
    readFilePaths: nonMemReadFilePaths,
    searchArgs: group.nonMemSearchArgs,
    latestDisplayHint: group.latestDisplayHint,
    messages: group.messages,
    displayMessage: firstMsg,
    uuid: `collapsed-${firstMsg.uuid}` as UUID,
    timestamp: firstMsg.timestamp,
  }
  if (feature('TEAMMEM')) {
    result.teamMemorySearchCount = teamMemSearchCount
    result.teamMemoryReadCount = teamMemReadCount
    result.teamMemoryWriteCount = teamMemWriteCount
  }
  if ((group.mcpCallCount ?? 0) > 0) {
    result.mcpCallCount = group.mcpCallCount
    result.mcpServerNames = [...(group.mcpServerNames ?? [])]
  }
  if (isFullscreenEnvEnabled()) {
    if ((group.bashCount ?? 0) > 0) {
      result.bashCount = group.bashCount
      result.gitOpBashCount = group.gitOpBashCount
    }
    if ((group.commits?.length ?? 0) > 0) result.commits = group.commits
    if ((group.pushes?.length ?? 0) > 0) result.pushes = group.pushes
    if ((group.branches?.length ?? 0) > 0) result.branches = group.branches
    if ((group.prs?.length ?? 0) > 0) result.prs = group.prs
  }
  if (group.hookCount > 0) {
    result.hookTotalMs = group.hookTotalMs
    result.hookCount = group.hookCount
    result.hookInfos = group.hookInfos
  }
  if (group.relevantMemories && group.relevantMemories.length > 0) {
    result.relevantMemories = group.relevantMemories
  }
  return result
}

/**
 * Collapse consecutive Read/Search operations into summary groups.
 *
 * Rules:
 * - Groups consecutive search/read tool uses (Grep, Glob, Read, and Bash search/read commands)
 * - Includes their corresponding tool results in the group
 * - Breaks groups when assistant text appears
 */
export function collapseReadSearchGroups(
  messages: RenderableMessage[],
  tools: Tools,
): RenderableMessage[] {
  const result: RenderableMessage[] = []
  let currentGroup = createEmptyGroup()
  let deferredSkippable: RenderableMessage[] = []

  function flushGroup(): void {
    if (currentGroup.messages.length === 0) {
      return
    }
    result.push(createCollapsedGroup(currentGroup))
    // Show one line per distinct PermissionRequest hook decision of the group
    const seenHookDecisions = new Set<string>()
    for (const deferred of deferredSkippable) {
      if (
        deferred.type === 'attachment' &&
        deferred.attachment.type === 'hook_permission_decision'
      ) {
        const key = `${deferred.attachment.decision}:${deferred.attachment.hookEvent}`
        if (seenHookDecisions.has(key)) continue
        seenHookDecisions.add(key)
      }
      result.push(deferred)
    }
    deferredSkippable = []
    currentGroup = createEmptyGroup()
  }

  for (const msg of messages) {
    const toolInfo = isCollapsibleToolUse(msg)
      ? getCachedCollapsibleToolInfo(msg, tools)
      : null
    if (toolInfo) {
      // This is a collapsible tool use
      const count = toolInfo.toolUseCount
      if (toolInfo.isMemoryWrite) {
        // Memory file write/edit — check if it's team memory
        if (
          feature('TEAMMEM') &&
          teamMemOps?.isTeamMemoryWriteOrEdit(toolInfo.name, toolInfo.input)
        ) {
          currentGroup.teamMemoryWriteCount =
            (currentGroup.teamMemoryWriteCount ?? 0) + count
        } else {
          currentGroup.memoryWriteCount += count
        }
      } else if (toolInfo.isAbsorbedSilently) {
        // Snip/ToolSearch absorbed silently — no count, no summary text.
        // Hidden from the default view but still shown in verbose mode
        // (Ctrl+O) via the groupMessages iteration in CollapsedReadSearchContent.
      } else if (toolInfo.mcpServerName) {
        // MCP calls — counted separately so the summary says
        // "Called slack N times" instead of "Read N files".
        currentGroup.mcpCallCount = (currentGroup.mcpCallCount ?? 0) + count
        currentGroup.mcpServerNames?.add(toolInfo.mcpServerName)
        const input = toolInfo.input as { query?: string } | undefined
        if (input?.query) {
          currentGroup.latestDisplayHint = `"${input.query}"`
        }
      } else if (isFullscreenEnvEnabled() && toolInfo.isBash) {
        // Non-search/read Bash command — counted separately so the summary
        // says "Ran N bash commands" instead of breaking the group.
        currentGroup.bashCount = (currentGroup.bashCount ?? 0) + count
        const input = toolInfo.input as { command?: string } | undefined
        if (input?.command) {
          // Prefer the stripped `# comment` if present (it's what Claude wrote
          // for the human — same trigger as the comment-as-label tool-use render).
          currentGroup.latestDisplayHint =
            extractBashCommentLabel(input.command) ??
            commandAsHint(input.command)
          // Remember tool_use_id → command so the result (arriving next) can
          // be scanned for commit SHA / PR URL.
          for (const id of toolInfo.toolUseIds) {
            currentGroup.bashCommands?.set(id, input.command)
          }
        }
      } else if (toolInfo.isList) {
        // Directory-listing bash commands (ls, tree, du) — counted separately
        // so the summary says "Listed N directories" instead of "Read N files".
        currentGroup.listCount += count
        const input = toolInfo.input as { command?: string } | undefined
        if (input?.command) {
          currentGroup.latestDisplayHint = commandAsHint(input.command)
        }
      } else if (toolInfo.isSearch) {
        // Use the isSearch flag from the tool to properly categorize bash search commands
        currentGroup.searchCount += count
        // Check if the search targets memory files (via path or glob pattern)
        if (
          feature('TEAMMEM') &&
          teamMemOps?.isTeamMemorySearch(toolInfo.input)
        ) {
          currentGroup.teamMemorySearchCount =
            (currentGroup.teamMemorySearchCount ?? 0) + count
        } else if (isMemorySearch(toolInfo.input)) {
          currentGroup.memorySearchCount += count
        } else {
          // Regular (non-memory) search — collect pattern for display
          const input = toolInfo.input as { pattern?: string } | undefined
          if (input?.pattern) {
            currentGroup.nonMemSearchArgs.push(input.pattern)
            currentGroup.latestDisplayHint = `"${input.pattern}"`
          }
        }
      } else {
        // For reads, track unique file paths instead of counting operations
        const reads = toolInfo.readPaths ?? []
        for (const read of reads) {
          currentGroup.readFilePaths.add(read.path)
          if (read.isTeamMem) {
            currentGroup.teamMemoryReadFilePaths?.add(read.path)
          } else if (read.isAutoManagedMemory) {
            currentGroup.memoryReadFilePaths.add(read.path)
          } else {
            // Non-memory file read — update display hint
            currentGroup.latestDisplayHint = getDisplayPath(read.path)
          }
        }
        // If no file paths found (e.g., Bash read commands like ls, cat), count the operations
        if (reads.length === 0) {
          currentGroup.readOperationCount += count
          // Use the Bash command as the display hint (truncated for readability)
          const input = toolInfo.input as { command?: string } | undefined
          if (input?.command) {
            currentGroup.latestDisplayHint = commandAsHint(input.command)
          }
        }
      }

      // Track tool use IDs for matching results
      for (const id of toolInfo.toolUseIds) {
        currentGroup.toolUseIds.add(id)
      }

      currentGroup.messages.push(msg as CollapsibleMessage)
    } else if (isCollapsibleToolResult(msg, currentGroup.toolUseIds)) {
      currentGroup.messages.push(msg)
      // Scan bash results for commit SHAs / PR URLs to surface in the summary
      if (isFullscreenEnvEnabled() && currentGroup.bashCommands?.size) {
        scanBashResultForGitOps(msg, currentGroup)
      }
    } else if (currentGroup.messages.length > 0 && isPreToolHookSummary(msg)) {
      // Absorb PreToolUse hook summaries into the group instead of deferring
      currentGroup.hookCount += msg.hookCount
      currentGroup.hookTotalMs +=
        msg.totalDurationMs ??
        msg.hookInfos.reduce((sum, h) => sum + (h.durationMs ?? 0), 0)
      currentGroup.hookInfos.push(...msg.hookInfos)
    } else if (
      currentGroup.messages.length > 0 &&
      msg.type === 'attachment' &&
      msg.attachment.type === 'relevant_memories' &&
      !(isTinyMemoryEnabled() && isAllMemorySyntheses(msg.attachment.memories))
    ) {
      // Absorb auto-injected memory attachments so "recalled N memories"
      // renders inline with "ran N bash commands" instead of as a separate
      // ⏺ block. Do NOT add paths to readFilePaths/memoryReadFilePaths —
      // that would poison the readOperationCount fallback (bash-only reads
      // have no paths; adding memory paths makes readFilePaths.size > 0 and
      // suppresses the fallback). createCollapsedGroup adds .length to
      // memoryReadCount after the readCount subtraction instead.
      currentGroup.relevantMemories ??= []
      currentGroup.relevantMemories.push(...msg.attachment.memories)
    } else if (isQueuedPromptAttachment(msg)) {
      // A queued prompt ends the group and stays visible on its own
      flushGroup()
      result.push(msg)
    } else if (shouldSkipMessage(msg)) {
      // Don't flush the group for skippable messages (thinking, attachments, system)
      // If a group is in progress, defer these messages to output after the collapsed group
      // This preserves the visual ordering where the collapsed badge appears at the position
      // of the first tool use, not displaced by intervening skippable messages.
      // nested_memory attachments (CLAUDE.md auto-loaded mid tool call) are
      // deferred too: pushing them through split the group, and fullscreen
      // scrollback showed the collapsed badge more than once.
      if (currentGroup.messages.length > 0) {
        deferredSkippable.push(msg)
      } else {
        result.push(msg)
      }
    } else {
      // Assistant text, other tool uses and their results break the group
      flushGroup()
      result.push(msg)
    }
  }

  flushGroup()
  return result
}

/**
 * A prompt queued while the model was busy (queued_command in prompt mode):
 * typed by the user (not meta, no origin) or delivered from a channel.
 */
function isQueuedPromptAttachment(msg: RenderableMessage): boolean {
  if (msg.type !== 'attachment') return false
  const attachment = msg.attachment
  if (
    attachment.type !== 'queued_command' ||
    attachment.commandMode !== 'prompt'
  ) {
    return false
  }
  const origin = attachment.origin
  if (!attachment.isMeta && origin === undefined) return true
  if (origin?.kind === 'channel') return true
  // Gated remnant in the shipped build: only the origin kind read is left
  return (void origin?.kind, false)
}

/**
 * Focus-view segment boundary: a user message that is not a tool result
 * (any origin), or a queued prompt attachment.
 */
function isFocusViewBoundary(msg: RenderableMessage): boolean {
  if (msg.type === 'user') {
    return msg.message.content[0]?.type !== 'tool_result'
  }
  return isQueuedPromptAttachment(msg)
}

/** Fold the counts and messages of `source` into `target`. */
function mergeCollapsedGroups(
  target: CollapsedReadSearchGroup,
  source: CollapsedReadSearchGroup,
): void {
  target.searchCount += source.searchCount
  target.readCount += source.readCount
  target.listCount += source.listCount
  target.replCount += source.replCount
  target.memorySearchCount += source.memorySearchCount
  target.memoryReadCount += source.memoryReadCount
  target.memoryWriteCount += source.memoryWriteCount
  if (source.mcpCallCount) {
    target.mcpCallCount = (target.mcpCallCount ?? 0) + source.mcpCallCount
    target.mcpServerNames = uniq([
      ...(target.mcpServerNames ?? []),
      ...(source.mcpServerNames ?? []),
    ])
  }
  if (source.bashCount) {
    target.bashCount = (target.bashCount ?? 0) + source.bashCount
  }
  if (source.gitOpBashCount) {
    target.gitOpBashCount = (target.gitOpBashCount ?? 0) + source.gitOpBashCount
  }
  if (source.otherToolCount) {
    target.otherToolCount = (target.otherToolCount ?? 0) + source.otherToolCount
  }
  if (source.frameCount) {
    target.frameCount = (target.frameCount ?? 0) + source.frameCount
  }
  if (source.editFileCount) {
    target.editFileCount = (target.editFileCount ?? 0) + source.editFileCount
  }
  if (source.linesAdded) {
    target.linesAdded = (target.linesAdded ?? 0) + source.linesAdded
  }
  if (source.linesRemoved) {
    target.linesRemoved = (target.linesRemoved ?? 0) + source.linesRemoved
  }
  if (source.commits?.length) {
    target.commits = [...(target.commits ?? []), ...source.commits]
  }
  if (source.pushes?.length) {
    target.pushes = [...(target.pushes ?? []), ...source.pushes]
  }
  if (source.branches?.length) {
    target.branches = [...(target.branches ?? []), ...source.branches]
  }
  if (source.prs?.length) {
    target.prs = [...(target.prs ?? []), ...source.prs]
  }
  if (source.readFilePaths?.length) {
    target.readFilePaths = [
      ...(target.readFilePaths ?? []),
      ...source.readFilePaths,
    ]
  }
  if (source.searchArgs?.length) {
    target.searchArgs = [...(target.searchArgs ?? []), ...source.searchArgs]
  }
  if (source.hookCount) {
    target.hookCount = (target.hookCount ?? 0) + source.hookCount
    target.hookTotalMs = (target.hookTotalMs ?? 0) + (source.hookTotalMs ?? 0)
    target.hookInfos = [...(target.hookInfos ?? []), ...(source.hookInfos ?? [])]
  }
  target.latestDisplayHint = source.latestDisplayHint ?? target.latestDisplayHint
  target.messages.push(...source.messages)
}

/**
 * Focus view: after each prompt boundary, fold the turn's tool calls into one
 * summary group (uuid prefixed `brief-`). Kept as-is, in original order around
 * the group: the last text breaker, the latest call (and its result) of each
 * briefStandalone tool, system messages other than api_metrics and info-level
 * informational ones, and tiny-memory synthesis attachments. Async agents
 * contribute their toolStats via `getAgentToolStats`. While loading, the
 * latest non-empty assistant text of the open turn is kept as the group's
 * pendingText; a turn whose last visible message is a finished text is no
 * longer open. The turn_duration message of a finished turn gets
 * briefHiddenCount, the number of its messages the view folded away; the
 * system messages left out above and thinking are not counted.
 */
export function collapseForFocusView(
  messages: RenderableMessage[],
  tools: Tools,
  getAgentToolStats?: (agentId: string) => AgentToolStats | undefined,
  isLoading = false,
): RenderableMessage[] {
  const result: RenderableMessage[] = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]!
    if (!isFocusViewBoundary(msg)) {
      result.push(msg)
      i++
      continue
    }
    result.push(msg)
    i++
    let turnEnd = i
    while (
      turnEnd < messages.length &&
      !isFocusViewBoundary(messages[turnEnd]!)
    ) {
      turnEnd++
    }
    let isOpenTurn = isLoading && turnEnd === messages.length
    if (isOpenTurn) {
      // Still loading, but the turn already ends in a finished text: treat it
      // as closed.
      let last = turnEnd - 1
      while (last >= i && shouldSkipMessage(messages[last]!)) last--
      const lastMessage = last >= i ? messages[last] : undefined
      if (
        lastMessage?.type === 'assistant' &&
        lastMessage.message.stop_reason !== null &&
        isTextBreaker(lastMessage)
      ) {
        isOpenTurn = false
      }
    }
    let breakerIndex = -1
    if (!isOpenTurn) {
      for (let j = turnEnd - 1; j >= i; j--) {
        if (isTextBreaker(messages[j]!)) {
          breakerIndex = j
          break
        }
      }
    }
    // Indices shown as-is instead of folding into the summary group
    const keptIndices = new Set<number>()
    const seenToolNames = new Set<string>()
    for (let j = turnEnd - 1; !isOpenTurn && j >= i; j--) {
      const m = messages[j]!
      if (m.type !== 'assistant') continue
      const block = m.message.content[0]
      if (block?.type !== 'tool_use' || seenToolNames.has(block.name)) continue
      seenToolNames.add(block.name)
      if (findToolByName(tools, block.name)?.briefStandalone) {
        keptIndices.add(j)
        for (let k = j + 1; k < turnEnd; k++) {
          const next = messages[k]!
          if (next.type === 'assistant') break
          if (next.type !== 'user') continue
          const resultBlock = next.message.content[0]
          if (
            resultBlock?.type === 'tool_result' &&
            resultBlock.tool_use_id === block.id
          ) {
            keptIndices.add(k)
            break
          }
        }
      }
    }
    let summary: CollapsedReadSearchGroup | null = null
    let summaryIndex = turnEnd
    let pendingText: string | undefined
    // Messages the view leaves out by design, which don't count as hidden
    let omittedCount = 0
    for (let j = i; j < turnEnd; j++) {
      if (j === breakerIndex || keptIndices.has(j)) continue
      const m = messages[j]!
      if (m.type === 'system') {
        if (
          m.subtype === 'api_metrics' ||
          (m.subtype === 'informational' && m.level === 'info')
        ) {
          omittedCount++
        } else {
          keptIndices.add(j)
        }
        continue
      }
      let group: CollapsedReadSearchGroup | null = null
      if (m.type === 'collapsed_read_search') {
        group = m
      } else if (m.type === 'grouped_tool_use') {
        group = toolUseToCollapsedGroup(
          m,
          m.toolName,
          m.messages.map(t => t.message.content[0]?.input),
          tools,
        )
      } else if (m.type === 'assistant') {
        const block = m.message.content[0]
        if (block?.type === 'tool_use') {
          group = toolUseToCollapsedGroup(m, block.name, [block.input], tools)
        } else if (
          isOpenTurn &&
          block?.type === 'text' &&
          block.text.trim().length > 0
        ) {
          pendingText = block.text
        } else if (
          block?.type === 'thinking' ||
          block?.type === 'redacted_thinking'
        ) {
          omittedCount++
        }
      } else if (m.type === 'user') {
        if (summary) {
          summary.messages.push(m)
          const toolUseResult = m.toolUseResult
          const stats =
            toolUseResult?.toolStats ??
            (toolUseResult?.status === 'async_launched' && toolUseResult.agentId
              ? getAgentToolStats?.(toolUseResult.agentId)
              : undefined)
          if (stats) {
            summary.readCount += stats.readCount
            summary.searchCount += stats.searchCount
            if (stats.bashCount) {
              summary.bashCount = (summary.bashCount ?? 0) + stats.bashCount
            }
            if (stats.editFileCount) {
              summary.editFileCount =
                (summary.editFileCount ?? 0) + stats.editFileCount
            }
            if (stats.linesAdded) {
              summary.linesAdded = (summary.linesAdded ?? 0) + stats.linesAdded
            }
            if (stats.linesRemoved) {
              summary.linesRemoved =
                (summary.linesRemoved ?? 0) + stats.linesRemoved
            }
            if (stats.otherToolCount) {
              summary.otherToolCount =
                (summary.otherToolCount ?? 0) + stats.otherToolCount
            }
            if (stats.frameCount) {
              summary.frameCount = (summary.frameCount ?? 0) + stats.frameCount
            }
          }
        }
      }
      if (
        m.type === 'attachment' &&
        m.attachment.type === 'relevant_memories' &&
        isTinyMemoryEnabled() &&
        isAllMemorySyntheses(m.attachment.memories)
      ) {
        keptIndices.add(j)
      }
      if (group) {
        if (summary) {
          mergeCollapsedGroups(summary, group)
        } else {
          summary = { ...group, messages: [...group.messages] }
          summaryIndex = j
        }
      }
    }
    if (breakerIndex !== -1) keptIndices.add(breakerIndex)
    const ordered: [number, RenderableMessage][] = [...keptIndices].map(
      index => [index, messages[index]!],
    )
    if (summary) {
      summary.uuid = `brief-${summary.uuid}`
      if (pendingText) summary.pendingText = pendingText
      ordered.push([summaryIndex, summary])
    }
    ordered.sort((a, b) => a[0] - b[0])
    const hiddenCount = isOpenTurn
      ? 0
      : turnEnd - i - ordered.length - omittedCount
    for (const [, m] of ordered)
      result.push(
        hiddenCount > 0 && m.type === 'system' && m.subtype === 'turn_duration'
          ? { ...m, briefHiddenCount: hiddenCount }
          : m,
      )
    i = turnEnd
  }
  return result
}

/** One tool call (or a run of the same tool) as a collapsed summary group. */
function toolUseToCollapsedGroup(
  msg: RenderableMessage,
  toolName: string,
  inputs: unknown[],
  tools: Tools,
): CollapsedReadSearchGroup {
  const tool = findToolByName(tools, toolName)
  const callCount = inputs.length
  const group: CollapsedReadSearchGroup = {
    type: 'collapsed_read_search',
    searchCount: 0,
    readCount: 0,
    listCount: 0,
    replCount: 0,
    memorySearchCount: 0,
    memoryReadCount: 0,
    memoryWriteCount: 0,
    messages: [msg],
    displayMessage: msg,
    uuid: msg.uuid,
    timestamp: msg.timestamp,
  }
  if (toolName === AGENT_TOOL_NAME || toolName === LEGACY_AGENT_TOOL_NAME) {
    return group
  }
  if (tool?.isMcp) {
    group.mcpCallCount = callCount
    if (tool.mcpInfo?.serverName) {
      group.mcpServerNames = [tool.mcpInfo.serverName]
    }
  } else if (EDIT_TOOL_NAMES.has(toolName)) {
    group.editFileCount = callCount
    let linesAdded = 0
    let linesRemoved = 0
    for (const input of inputs) {
      const lines = countEditLines(toolName, input)
      linesAdded += lines.added
      linesRemoved += lines.removed
    }
    if (linesAdded > 0) group.linesAdded = linesAdded
    if (linesRemoved > 0) group.linesRemoved = linesRemoved
  } else {
    group.otherToolCount = callCount
  }
  return group
}

/**
 * Generate a summary text for search/read/REPL counts.
 * @param searchCount Number of search operations
 * @param readCount Number of read operations
 * @param isActive Whether the group is still in progress (use present tense) or completed (use past tense)
 * @param replCount Number of REPL executions (optional)
 * @param memoryCounts Optional memory file operation counts
 * @returns Summary text like "Searching for 3 patterns, reading 2 files, REPL'd 5 times…"
 */
export function getSearchReadSummaryText(
  searchCount: number,
  readCount: number,
  isActive: boolean,
  replCount: number = 0,
  memoryCounts?: {
    memorySearchCount: number
    memoryReadCount: number
    memoryWriteCount: number
    teamMemorySearchCount?: number
    teamMemoryReadCount?: number
    teamMemoryWriteCount?: number
  },
  listCount: number = 0,
): string {
  const parts: string[] = []

  // Memory operations first
  if (memoryCounts) {
    const { memorySearchCount, memoryReadCount, memoryWriteCount } =
      memoryCounts
    if (memoryReadCount > 0) {
      const verb = isActive
        ? parts.length === 0
          ? 'Recalling'
          : 'recalling'
        : parts.length === 0
          ? 'Recalled'
          : 'recalled'
      parts.push(
        `${verb} ${memoryReadCount} ${memoryReadCount === 1 ? 'memory' : 'memories'}`,
      )
    }
    if (memorySearchCount > 0) {
      const verb = isActive
        ? parts.length === 0
          ? 'Searching'
          : 'searching'
        : parts.length === 0
          ? 'Searched'
          : 'searched'
      parts.push(`${verb} memories`)
    }
    if (memoryWriteCount > 0) {
      const verb = isActive
        ? parts.length === 0
          ? 'Writing'
          : 'writing'
        : parts.length === 0
          ? 'Wrote'
          : 'wrote'
      parts.push(
        `${verb} ${memoryWriteCount} ${memoryWriteCount === 1 ? 'memory' : 'memories'}`,
      )
    }
    // Team memory operations
    if (feature('TEAMMEM') && teamMemOps) {
      teamMemOps.appendTeamMemorySummaryParts(memoryCounts, isActive, parts)
    }
  }

  if (searchCount > 0) {
    const searchVerb = isActive
      ? parts.length === 0
        ? 'Searching for'
        : 'searching for'
      : parts.length === 0
        ? 'Searched for'
        : 'searched for'
    parts.push(
      `${searchVerb} ${searchCount} ${searchCount === 1 ? 'pattern' : 'patterns'}`,
    )
  }

  if (readCount > 0) {
    const readVerb = isActive
      ? parts.length === 0
        ? 'Reading'
        : 'reading'
      : parts.length === 0
        ? 'Read'
        : 'read'
    parts.push(`${readVerb} ${readCount} ${readCount === 1 ? 'file' : 'files'}`)
  }

  if (listCount > 0) {
    const listVerb = isActive
      ? parts.length === 0
        ? 'Listing'
        : 'listing'
      : parts.length === 0
        ? 'Listed'
        : 'listed'
    parts.push(
      `${listVerb} ${listCount} ${listCount === 1 ? 'directory' : 'directories'}`,
    )
  }

  if (replCount > 0) {
    const replVerb = isActive ? "REPL'ing" : "REPL'd"
    parts.push(`${replVerb} ${replCount} ${replCount === 1 ? 'time' : 'times'}`)
  }

  const text = parts.join(', ')
  return isActive ? `${text}…` : text
}

/**
 * Summarize a list of recent tool activities into a compact description.
 * Rolls up trailing consecutive search/read operations using pre-computed
 * isSearch/isRead classifications from recording time. Falls back to the
 * last activity's description for non-collapsible tool uses.
 */
export function summarizeRecentActivities(
  activities: readonly {
    activityDescription?: string
    isSearch?: boolean
    isRead?: boolean
  }[],
): string | undefined {
  if (activities.length === 0) {
    return undefined
  }
  // Count trailing search/read activities from the end of the list
  let searchCount = 0
  let readCount = 0
  for (let i = activities.length - 1; i >= 0; i--) {
    const activity = activities[i]!
    if (activity.isSearch) {
      searchCount++
    } else if (activity.isRead) {
      readCount++
    } else {
      break
    }
  }
  const collapsibleCount = searchCount + readCount
  if (collapsibleCount >= 2) {
    return getSearchReadSummaryText(searchCount, readCount, true)
  }
  // Fall back to most recent activity with a description (some tools like
  // SendMessage don't implement getActivityDescription, so search backward)
  for (let i = activities.length - 1; i >= 0; i--) {
    if (activities[i]?.activityDescription) {
      return activities[i]!.activityDescription
    }
  }
  return undefined
}
