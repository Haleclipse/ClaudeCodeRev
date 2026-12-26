import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import memoize from 'lodash-es/memoize.js'
import { z } from 'zod/v4'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { mcpInfoFromString } from '../../services/mcp/mcpStringUtils.js'
import { normalizeNameForMCP } from '../../services/mcp/normalization.js'
import {
  buildTool,
  findToolByName,
  type Tool,
  type ToolDef,
  type Tools,
} from '../../Tool.js'
import { count } from '../../utils/array.js'
import { logForDebugging } from '../../utils/debug.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { sleep } from '../../utils/sleep.js'
import { escapeRegExp } from '../../utils/stringUtils.js'
import {
  DEFERRED_DELTA_LIST_CAP,
  isToolSearchEnabledOptimistic,
} from '../../utils/toolSearch.js'
// Side-effect import; no visible usage.
import '../skillToolsEnabled.js'
import { getPrompt, isDeferredTool, TOOL_SEARCH_TOOL_NAME } from './prompt.js'

export const inputSchema = lazySchema(() =>
  z.object({
    query: z
      .string()
      .describe(
        'Query to find deferred tools. Use "select:<tool_name>" for direct selection, or keywords to search.',
      ),
    max_results: z
      .number()
      .optional()
      .default(5)
      .describe('Maximum number of results to return (default: 5)'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

export const outputSchema = lazySchema(() =>
  z.object({
    matches: z.array(z.string()),
    query: z.string(),
    total_deferred_tools: z.number(),
    pending_mcp_servers: z.array(z.string()).optional(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

/** Longest a search waits for still-connecting MCP servers */
const PENDING_MCP_WAIT_MS = 5000

// Track deferred tool names to detect when cache should be cleared
let cachedDeferredToolNames: string | null = null

/**
 * Get a cache key representing the current set of deferred tools.
 */
function getDeferredToolsCacheKey(deferredTools: Tools): string {
  return deferredTools
    .map(t => t.name)
    .sort()
    .join(',')
}

/**
 * Get tool description, memoized by tool name.
 * Used for keyword search scoring.
 */
const getToolDescriptionMemoized = memoize(
  async (toolName: string, tools: Tools): Promise<string> => {
    const tool = findToolByName(tools, toolName)
    if (!tool) {
      return ''
    }
    return tool.prompt({
      getToolPermissionContext: async () => ({
        mode: 'default' as const,
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      }),
      tools,
      agents: [],
    })
  },
  (toolName: string) => toolName,
)

/**
 * Invalidate the description cache if deferred tools have changed.
 */
function maybeInvalidateCache(deferredTools: Tools): void {
  const currentKey = getDeferredToolsCacheKey(deferredTools)
  if (cachedDeferredToolNames !== currentKey) {
    logForDebugging(
      `ToolSearchTool: cache invalidated - deferred tools changed`,
    )
    getToolDescriptionMemoized.cache.clear?.()
    cachedDeferredToolNames = currentKey
  }
}

export function clearToolSearchDescriptionCache(): void {
  getToolDescriptionMemoized.cache.clear?.()
  cachedDeferredToolNames = null
}

type RefreshedSearch = {
  matches: string[]
  freshDeferred: Tools
  freshTools: Tools
}

/**
 * Build the search result output structure.
 */
function buildSearchResult(
  matches: string[],
  query: string,
  totalDeferredTools: number,
  pendingMcpServers: string[],
): { data: Output } {
  return {
    data: {
      matches,
      query,
      total_deferred_tools: totalDeferredTools,
      ...(pendingMcpServers.length > 0 && {
        pending_mcp_servers: pendingMcpServers,
      }),
    },
  }
}

/**
 * Parse tool name into searchable parts.
 * Handles both MCP tools (mcp__server__action) and regular tools (CamelCase).
 */
function parseToolName(tool: Tool): {
  parts: string[]
  /** Server and tool names kept whole (the full name for non-MCP tools) */
  coarseParts: string[]
  full: string
  isMcp: boolean
} {
  const name = tool.name
  // Check if it's an MCP tool: prefer mcpInfo, fall back to the mcp__ prefix
  const mcpInfo = tool.mcpInfo ?? mcpInfoFromString(name)
  if (mcpInfo) {
    const coarseParts = [mcpInfo.serverName, mcpInfo.toolName]
      .filter((segment): segment is string => Boolean(segment))
      .map(segment => segment.toLowerCase())
    const parts = coarseParts
      .flatMap(segment => segment.split(/[\s_.]+/))
      .filter(Boolean)
    return {
      parts,
      coarseParts,
      full: parts.join(' '),
      isMcp: true,
    }
  }

  // Regular tool - split by CamelCase and underscores
  const parts = name
    .replace(/([a-z])([A-Z])/g, '$1 $2') // CamelCase to spaces
    .replaceAll('_', ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  return {
    parts,
    coarseParts: [name.toLowerCase()],
    full: parts.join(' '),
    isMcp: false,
  }
}

/**
 * Pre-compile word-boundary regexes for all search terms.
 * Called once per search instead of tools×terms×2 times.
 */
function compileTermPatterns(terms: string[]): Map<string, RegExp> {
  const patterns = new Map<string, RegExp>()
  for (const term of terms) {
    if (!patterns.has(term)) {
      patterns.set(term, new RegExp(`\\b${escapeRegExp(term)}\\b`))
    }
  }
  return patterns
}

/**
 * Keyword-based search over tool names and descriptions.
 * Handles both MCP tools (mcp__server__action) and regular tools (CamelCase).
 *
 * The model typically queries with:
 * - Server names when it knows the integration (e.g., "slack", "github")
 * - Action words when looking for functionality (e.g., "read", "list", "create")
 * - Tool-specific terms (e.g., "notebook", "shell", "kill")
 */
async function searchToolsWithKeywords(
  query: string,
  deferredTools: Tools,
  tools: Tools,
  maxResults: number,
): Promise<string[]> {
  const queryLower = query.toLowerCase().trim()

  // Fast path: if query matches a tool name exactly, return it directly.
  // Handles models using a bare tool name instead of select: prefix (seen
  // from subagents/post-compaction). Checks deferred first, then falls back
  // to the full tool set — selecting an already-loaded tool is a harmless
  // no-op that lets the model proceed without retry churn.
  const exactMatch =
    deferredTools.find(t => t.name.toLowerCase() === queryLower) ??
    tools.find(t => t.name.toLowerCase() === queryLower)
  if (exactMatch) {
    return [exactMatch.name]
  }

  // If query looks like an MCP tool prefix (mcp__server), find matching tools.
  // Handles models searching by server name with mcp__ prefix.
  if (queryLower.startsWith('mcp__') && queryLower.length > 5) {
    const prefixMatches = deferredTools
      .filter(t => t.name.toLowerCase().startsWith(queryLower))
      .slice(0, maxResults)
      .map(t => t.name)
    if (prefixMatches.length > 0) {
      return prefixMatches
    }
  }

  const queryTerms = queryLower.split(/\s+/).filter(term => term.length > 0)

  // Partition into required (+prefixed) and optional terms
  const requiredTerms: string[] = []
  const optionalTerms: string[] = []
  for (const term of queryTerms) {
    if (term.startsWith('+') && term.length > 1) {
      requiredTerms.push(term.slice(1))
    } else {
      optionalTerms.push(term)
    }
  }

  const allScoringTerms =
    requiredTerms.length > 0 ? [...requiredTerms, ...optionalTerms] : queryTerms
  const termPatterns = compileTermPatterns(allScoringTerms)

  // Pre-filter to tools matching ALL required terms in name or description
  let candidateTools = deferredTools
  if (requiredTerms.length > 0) {
    const matches = await Promise.all(
      deferredTools.map(async tool => {
        const parsed = parseToolName(tool)
        const description = await getToolDescriptionMemoized(tool.name, tools)
        const descNormalized = description.toLowerCase()
        const hintNormalized = tool.searchHint?.toLowerCase() ?? ''
        const matchesAll = requiredTerms.every(term => {
          const pattern = termPatterns.get(term)!
          return (
            parsed.parts.includes(term) ||
            parsed.parts.some(part => part.includes(term)) ||
            parsed.coarseParts.includes(term) ||
            parsed.coarseParts.some(part => part.includes(term)) ||
            pattern.test(descNormalized) ||
            (hintNormalized && pattern.test(hintNormalized))
          )
        })
        return matchesAll ? tool : null
      }),
    )
    candidateTools = matches.filter((t): t is Tool => t !== null)
  }

  const scored = await Promise.all(
    candidateTools.map(async tool => {
      const parsed = parseToolName(tool)
      const description = await getToolDescriptionMemoized(tool.name, tools)
      const descNormalized = description.toLowerCase()
      const hintNormalized = tool.searchHint?.toLowerCase() ?? ''

      let score = 0
      for (const term of allScoringTerms) {
        const pattern = termPatterns.get(term)!

        // Exact part match (high weight for MCP server names, tool name parts)
        if (parsed.parts.includes(term)) {
          score += parsed.isMcp ? 12 : 10
        } else if (parsed.parts.some(part => part.includes(term))) {
          score += parsed.isMcp ? 6 : 5
        }

        // Unsplit name match, scored on top of the part match
        if (parsed.coarseParts.includes(term)) {
          score += parsed.isMcp ? 12 : 10
        } else if (parsed.coarseParts.some(part => part.includes(term))) {
          score += parsed.isMcp ? 4 : 3
        }

        // Full name fallback (for edge cases)
        if (parsed.full.includes(term) && score === 0) {
          score += 3
        }

        // searchHint match — curated capability phrase, higher signal than prompt
        if (hintNormalized && pattern.test(hintNormalized)) {
          score += 4
        }

        // Description match - use word boundary to avoid false positives
        if (pattern.test(descNormalized)) {
          score += 2
        }
      }

      return { name: tool.name, score }
    }),
  )

  return scored
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults)
    .map(item => item.name)
}

export const ToolSearchTool = buildTool({
  isEnabled() {
    return isToolSearchEnabledOptimistic()
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  name: TOOL_SEARCH_TOOL_NAME,
  maxResultSizeChars: 100_000,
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
  async call(
    input,
    {
      options: { tools, refreshTools, mcpClients, refreshMcpClients },
      abortController,
      getMcp,
    },
  ) {
    const { query, max_results = 5 } = input

    // The current pool, so tools from MCP servers that connected mid-session
    // are found
    const currentTools = refreshTools?.() ?? tools
    const deferredTools = currentTools.filter(isDeferredTool)
    maybeInvalidateCache(deferredTools)

    const getMcpClients = () =>
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_ashen_kelp', false)
        ? (refreshMcpClients?.() ?? mcpClients)
        : getMcp().clients

    // Check for MCP servers still connecting
    function getPendingServerNames(): string[] {
      return getMcpClients()
        .filter(c => c.type === 'pending')
        .map(s => s.name)
    }

    // Servers the query points at: `mcp__<server>` references, or server names
    // appearing as words in the query
    function findTargetServers(
      search: string | string[],
      serverNames: string[],
    ): string[] {
      const text = Array.isArray(search) ? search.join(' ') : search
      const targets = new Set<string>()
      for (const match of text.matchAll(/mcp__([a-zA-Z0-9._-]+)/g)) {
        const rest = match[1]!
        const separator = rest.indexOf('__')
        targets.add(separator >= 0 ? rest.slice(0, separator) : rest)
      }
      const lowerText = text.toLowerCase()
      for (const name of serverNames) {
        if (new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(lowerText)) {
          targets.add(name)
        }
      }
      return [...targets]
    }

    function refreshDeferredTools() {
      const freshTools = refreshTools?.() ?? currentTools
      const knownNames = new Set(currentTools.map(t => t.name))
      const newCount = count(freshTools, t => !knownNames.has(t.name))
      const freshDeferred = freshTools.filter(isDeferredTool)
      maybeInvalidateCache(freshDeferred)
      return { freshTools, freshDeferred, newCount }
    }

    async function waitForPendingServers(
      targetServers: string[],
    ): Promise<number> {
      const startTime = Date.now()
      const deadline = startTime + PENDING_MCP_WAIT_MS
      while (Date.now() < deadline && !abortController.signal.aborted) {
        const pending = getMcpClients().filter(c => c.type === 'pending')
        if (pending.length === 0) break
        if (
          targetServers.length > 0 &&
          !pending.some(
            c =>
              targetServers.includes(c.name) ||
              targetServers.includes(normalizeNameForMCP(c.name)),
          )
        )
          break
        await sleep(50, abortController.signal)
      }
      return Date.now() - startTime
    }

    // Retry a search against a refreshed tool pool, waiting for pending
    // servers when the first retry finds nothing
    async function refreshAndSearch(
      search: (deferred: Tools, pool: Tools) => Promise<string[]>,
      queryType: 'select' | 'keyword',
      searchText: string | string[],
    ): Promise<RefreshedSearch | null> {
      let refreshed = refreshDeferredTools()
      const pendingBefore = getPendingServerNames()
      const pendingCount = pendingBefore.length
      if (!refreshTools || (refreshed.newCount === 0 && pendingCount === 0)) {
        return null
      }
      let matches =
        refreshed.newCount > 0
          ? await search(refreshed.freshDeferred, refreshed.freshTools)
          : []
      let waitedMs = 0
      let refreshOnly = true
      const targetServers = findTargetServers(
        searchText,
        getMcpClients().map(c => c.name),
      )
      const normalizedPending = pendingBefore.map(normalizeNameForMCP)
      const targetsPending =
        targetServers.length === 0 ||
        targetServers.some(
          t => pendingBefore.includes(t) || normalizedPending.includes(t),
        )
      if (matches.length === 0 && pendingCount > 0 && targetsPending) {
        refreshOnly = false
        waitedMs = await waitForPendingServers(targetServers)
        refreshed = refreshDeferredTools()
        matches = await search(refreshed.freshDeferred, refreshed.freshTools)
      }
      logEvent('tengu_tool_search_mcp_wait', {
        queryType:
          queryType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        refreshOnly,
        waitedMs,
        pendingBefore: pendingCount,
        pendingAfter: getPendingServerNames().length,
        matchesAfterWait: matches.length,
        targetServerCount: targetServers.length,
        skippedPollNoTargetPending:
          pendingCount > 0 && !targetsPending && matches.length === 0,
      })
      return {
        matches,
        freshDeferred: refreshed.freshDeferred,
        freshTools: refreshed.freshTools,
      }
    }

    // A named MCP tool was not found while servers are still connecting
    function logFalseUnavailable(
      queryType: 'select' | 'keyword',
      queriedTools: string[],
      pendingServers: string[],
    ): void {
      if (pendingServers.length === 0 || queriedTools.length === 0) return
      const queriedServers = new Set(
        queriedTools.map(n => n.split('__')[1]).filter(Boolean),
      )
      const targetedPendingServers = count(pendingServers, s =>
        queriedServers.has(normalizeNameForMCP(s)),
      )
      logEvent('tengu_sdk_mcp_false_unavailable', {
        queryType:
          queryType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        pendingServers: pendingServers.length,
        targetedPendingServers,
      })
    }

    // Helper to log search outcome
    function logSearchOutcome(
      matches: string[],
      queryType: 'select' | 'keyword',
      refreshed?: RefreshedSearch,
    ): void {
      const clients = getMcpClients()
      const searched = refreshed?.freshDeferred ?? deferredTools
      const pool = refreshed?.freshTools ?? currentTools
      logEvent('tengu_tool_search_outcome', {
        query:
          query as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        queryType:
          queryType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        matchCount: matches.length,
        totalDeferredTools: searched.length,
        maxResults: max_results,
        hasMatches: matches.length > 0,
        mcpServersConfigured: clients.length,
        mcpServersConnected: count(clients, c => c.type === 'connected'),
        mcpServersPending: count(clients, c => c.type === 'pending'),
        mcpToolsInPool: count(pool, t => !!t.mcpInfo),
        // Gated; contents not visible.
        ...{},
      })
    }

    // Check for select: prefix — direct tool selection.
    // Supports comma-separated multi-select: `select:A,B,C`.
    // If a name isn't in the deferred set but IS in the full tool set,
    // we still return it — the tool is already loaded, so "selecting" it
    // is a harmless no-op that lets the model proceed without retry churn.
    const selectMatch = query.match(/^select:(.+)$/i)
    if (selectMatch) {
      const requested = selectMatch[1]!
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)

      const found: string[] = []
      const missing: string[] = []
      for (const toolName of requested) {
        const tool =
          findToolByName(deferredTools, toolName) ??
          findToolByName(currentTools, toolName)
        if (tool) {
          if (!found.includes(tool.name)) found.push(tool.name)
        } else {
          missing.push(toolName)
        }
      }

      let retried: RefreshedSearch | undefined
      if (
        missing.length > 0 &&
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_ashen_kelp', false)
      ) {
        const refreshed = await refreshAndSearch(
          async (deferred, pool) => {
            const hits: string[] = []
            for (const toolName of missing) {
              const tool =
                findToolByName(deferred, toolName) ??
                findToolByName(pool, toolName)
              if (tool && !hits.includes(tool.name)) hits.push(tool.name)
            }
            return hits
          },
          'select',
          missing,
        )
        if (refreshed) {
          retried = refreshed
          if (refreshed.matches.length > 0) {
            const selected = [...found, ...refreshed.matches]
            const stillMissing = missing.filter(
              n => !refreshed.matches.includes(n),
            )
            if (stillMissing.length > 0) {
              logForDebugging(
                `ToolSearchTool: partial select after MCP refresh — found: ${selected.join(', ')}, missing: ${stillMissing.join(', ')}`,
              )
            } else {
              logForDebugging(
                `ToolSearchTool: selected ${selected.join(', ')} after MCP refresh`,
              )
            }
            logSearchOutcome(selected, 'select', refreshed)
            return buildSearchResult(
              selected,
              query,
              refreshed.freshDeferred.length,
              [],
            )
          }
        }
      }

      if (found.length === 0) {
        logForDebugging(
          `ToolSearchTool: select failed — none found: ${missing.join(', ')}`,
        )
        logSearchOutcome([], 'select', retried)
        const pendingServers = getPendingServerNames()
        logFalseUnavailable(
          'select',
          missing.filter(n => n.startsWith('mcp__')),
          pendingServers,
        )
        return buildSearchResult(
          [],
          query,
          retried?.freshDeferred.length ?? deferredTools.length,
          pendingServers,
        )
      }

      if (missing.length > 0) {
        logForDebugging(
          `ToolSearchTool: partial select — found: ${found.join(', ')}, missing: ${missing.join(', ')}`,
        )
      } else {
        logForDebugging(`ToolSearchTool: selected ${found.join(', ')}`)
      }
      logSearchOutcome(found, 'select', retried)
      return buildSearchResult(
        found,
        query,
        retried?.freshDeferred.length ?? deferredTools.length,
        [],
      )
    }

    // Keyword search
    let matches = await searchToolsWithKeywords(
      query,
      deferredTools,
      currentTools,
      max_results,
    )

    logForDebugging(
      `ToolSearchTool: keyword search for "${query}", found ${matches.length} matches`,
    )

    let retried: RefreshedSearch | undefined
    if (
      matches.length === 0 &&
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_ashen_kelp', false)
    ) {
      const refreshed = await refreshAndSearch(
        (deferred, pool) =>
          searchToolsWithKeywords(query, deferred, pool, max_results),
        'keyword',
        query,
      )
      if (refreshed) {
        retried = refreshed
        if (refreshed.matches.length > 0) {
          matches = refreshed.matches
          logForDebugging(
            `ToolSearchTool: keyword search for "${query}" found ${matches.length} matches after MCP refresh`,
          )
          logSearchOutcome(matches, 'keyword', refreshed)
          return buildSearchResult(
            matches,
            query,
            refreshed.freshDeferred.length,
            [],
          )
        }
      }
    }

    logSearchOutcome(matches, 'keyword', retried)
    const totalDeferred =
      retried?.freshDeferred.length ?? deferredTools.length

    // Include pending server info when search finds no matches
    if (matches.length === 0) {
      const pendingServers = getPendingServerNames()
      logFalseUnavailable(
        'keyword',
        query.match(/mcp__[A-Za-z0-9_-]+/g) ?? [],
        pendingServers,
      )
      return buildSearchResult(matches, query, totalDeferred, pendingServers)
    }

    return buildSearchResult(matches, query, totalDeferred, [])
  },
  renderToolUseMessage() {
    return null
  },
  userFacingName: () => '',
  /**
   * Returns a tool_result with tool_reference blocks.
   * This format works on 1P/Foundry. Bedrock/Vertex may not support
   * client-side tool_reference expansion yet.
   */
  mapToolResultToToolResultBlockParam(
    content: Output,
    toolUseID: string,
  ): ToolResultBlockParam {
    if (content.matches.length === 0) {
      let text = 'No matching deferred tools found'
      if (
        content.pending_mcp_servers &&
        content.pending_mcp_servers.length > 0
      ) {
        const pending = content.pending_mcp_servers
        const names =
          pending.length > DEFERRED_DELTA_LIST_CAP
            ? `${pending.slice(0, DEFERRED_DELTA_LIST_CAP).join(', ')}, …and ${pending.length - DEFERRED_DELTA_LIST_CAP} more`
            : pending.join(', ')
        text += `. Some MCP servers are still connecting: ${names}. Their tools will become available shortly — try searching again.`
        if (
          getFeatureValue_CACHED_MAY_BE_STALE('tengu_ashen_kelp', false)
        ) {
          text +=
            " If you're looking for a capability rather than a specific tool name, try keywords that might match the server's purpose (e.g., 'slack message', 'calendar event'). Once you find a matching tool, call it directly — do not stop after searching."
        }
      }
      return {
        type: 'tool_result',
        tool_use_id: toolUseID,
        content: text,
      }
    }
    return {
      type: 'tool_result',
      tool_use_id: toolUseID,
      content: content.matches.map(name => ({
        type: 'tool_reference' as const,
        tool_name: name,
      })),
    } as unknown as ToolResultBlockParam
  },
} satisfies ToolDef<InputSchema, Output>)
