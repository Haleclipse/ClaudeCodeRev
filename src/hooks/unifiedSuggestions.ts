import Fuse from 'fuse.js'
import { basename } from 'path'
import type { SuggestionItem } from 'src/components/PromptInput/PromptInputFooterSuggestions.js'
import {
  type FileSuggestionState,
  generateFileSuggestions,
} from 'src/hooks/fileSuggestions.js'
import { completeResourceTemplateArgument } from 'src/services/mcp/client.js'
import { normalizeNameForMCP } from 'src/services/mcp/normalization.js'
import type {
  ConnectedMCPServer,
  MCPServerConnection,
  ServerResource,
  ServerResourceTemplate,
} from 'src/services/mcp/types.js'
import {
  buildTemplateCompletionText,
  findBestTemplateMatch,
  getUriTemplateLiteralPrefix,
  hasMoreTemplateVariables,
} from 'src/services/mcp/uriTemplate.js'
import { getAgentColor } from 'src/tools/AgentTool/agentColorManager.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import { truncateToWidth } from 'src/utils/format.js'
import { logError } from 'src/utils/log.js'
import type { Theme } from 'src/utils/theme.js'

type FileSuggestionSource = {
  type: 'file'
  displayText: string
  description?: string
  path: string
  filename: string
  score?: number
}

type McpResourceSuggestionSource = {
  type: 'mcp_resource'
  displayText: string
  description: string
  server: string
  uri: string
  name: string
}

type McpResourceTemplateSuggestionSource = {
  type: 'mcp_resource_template'
  displayText: string
  description: string
  server: string
  uriTemplate: string
  name: string
}

type AgentSuggestionSource = {
  type: 'agent'
  displayText: string
  description: string
  agentType: string
  color?: keyof Theme
}

type SuggestionSource =
  | FileSuggestionSource
  | McpResourceSuggestionSource
  | McpResourceTemplateSuggestionSource
  | AgentSuggestionSource

/**
 * Creates a unified suggestion item from a source
 */
function createSuggestionFromSource(source: SuggestionSource): SuggestionItem {
  switch (source.type) {
    case 'file':
      return {
        id: `file-${source.path}`,
        displayText: source.displayText,
        description: source.description,
      }
    case 'mcp_resource':
      return {
        id: `mcp-resource-${source.server}__${source.uri}`,
        displayText: source.displayText,
        description: source.description,
      }
    case 'mcp_resource_template':
      return {
        id: `mcp-template::${source.server}__${source.uriTemplate}`,
        displayText: source.displayText,
        description: source.description,
        metadata: {
          replacement: formatTemplateReplacement('@', source.displayText, true),
          partial: true,
        },
      }
    case 'agent':
      return {
        id: `agent-${source.agentType}`,
        displayText: source.displayText,
        description: source.description,
        color: source.color,
      }
  }
}

const MAX_UNIFIED_SUGGESTIONS = 15
const DESCRIPTION_MAX_LENGTH = 60

function truncateDescription(description: string): string {
  return truncateToWidth(description, DESCRIPTION_MAX_LENGTH)
}

function generateAgentSuggestions(
  agents: AgentDefinition[],
  query: string,
  showOnEmpty = false,
): AgentSuggestionSource[] {
  if (!query && !showOnEmpty) {
    return []
  }

  try {
    const agentSources: AgentSuggestionSource[] = agents.map(agent => ({
      type: 'agent' as const,
      displayText: `${agent.agentType} (agent)`,
      description: truncateDescription(agent.whenToUse),
      agentType: agent.agentType,
      color: getAgentColor(agent.agentType),
    }))

    if (!query) {
      return agentSources
    }

    const queryLower = query.toLowerCase()
    return agentSources.filter(
      agent =>
        agent.agentType.toLowerCase().includes(queryLower) ||
        agent.displayText.toLowerCase().includes(queryLower),
    )
  } catch (error) {
    logError(error as Error)
    return []
  }
}

export async function generateUnifiedSuggestions(
  fileSuggestionState: FileSuggestionState,
  query: string,
  mcpResources: Record<string, ServerResource[]>,
  agents: AgentDefinition[],
  showOnEmpty = false,
  resourceTemplates: Record<string, ServerResourceTemplate[]> = {},
): Promise<SuggestionItem[]> {
  if (!query && !showOnEmpty) {
    return []
  }

  const [fileSuggestions, agentSources] = await Promise.all([
    generateFileSuggestions(fileSuggestionState, query, showOnEmpty),
    Promise.resolve(generateAgentSuggestions(agents, query, showOnEmpty)),
  ])

  const fileSources: FileSuggestionSource[] = fileSuggestions.map(
    suggestion => ({
      type: 'file' as const,
      displayText: suggestion.displayText,
      description: suggestion.description,
      path: suggestion.displayText, // Use displayText as path for files
      filename: basename(suggestion.displayText),
      score: (suggestion.metadata as { score?: number } | undefined)?.score,
    }),
  )

  const mcpSources: McpResourceSuggestionSource[] = Object.values(mcpResources)
    .flat()
    .map(resource => ({
      type: 'mcp_resource' as const,
      displayText: `${resource.server}:${resource.uri}`,
      description: truncateDescription(
        resource.description || resource.name || resource.uri,
      ),
      server: resource.server,
      uri: resource.uri,
      name: resource.name || resource.uri,
    }))

  const templateSources: McpResourceTemplateSuggestionSource[] = Object.values(
    resourceTemplates,
  )
    .flat()
    .map(template => ({
      type: 'mcp_resource_template' as const,
      displayText: `${template.server}:${getUriTemplateLiteralPrefix(template.uriTemplate)}`,
      description: truncateDescription(
        template.description || template.name || template.uriTemplate,
      ),
      server: template.server,
      uriTemplate: template.uriTemplate,
      name: template.name || template.uriTemplate,
    }))

  if (!query) {
    const allSources = [
      ...fileSources,
      ...mcpSources,
      ...templateSources,
      ...agentSources,
    ]
    return allSources
      .slice(0, MAX_UNIFIED_SUGGESTIONS)
      .map(createSuggestionFromSource)
  }

  const nonFileSources: SuggestionSource[] = [
    ...mcpSources,
    ...templateSources,
    ...agentSources,
  ]

  // Score non-file sources with Fuse.js
  // File sources are already scored by Rust/nucleo
  type ScoredSource = { source: SuggestionSource; score: number }
  const scoredResults: ScoredSource[] = []

  // Add file sources with their nucleo scores (already 0-1, lower is better)
  for (const fileSource of fileSources) {
    scoredResults.push({
      source: fileSource,
      score: fileSource.score ?? 0.5, // Default to middle score if missing
    })
  }

  // Score non-file sources with Fuse.js and add them
  if (nonFileSources.length > 0) {
    const fuse = new Fuse(nonFileSources, {
      includeScore: true,
      threshold: 0.6, // Allow more matches through, we'll sort by score
      keys: [
        { name: 'displayText', weight: 2 },
        { name: 'name', weight: 3 },
        { name: 'server', weight: 1 },
        { name: 'description', weight: 1 },
        { name: 'agentType', weight: 3 },
        { name: 'uriTemplate', weight: 2 },
      ],
    })

    const fuseResults = fuse.search(query, { limit: MAX_UNIFIED_SUGGESTIONS })
    for (const result of fuseResults) {
      // Nudge MCP resources down (lower score ranks first) so a source file
      // outranks an equally-matching MCP resource of the same name
      const penalty = result.item.type === 'mcp_resource' ? 0.15 : 0
      scoredResults.push({
        source: result.item,
        score: (result.score ?? 0.5) + penalty,
      })
    }
  }

  // Sort all results by score (lower is better) and return top results
  scoredResults.sort((a, b) => a.score - b.score)

  return scoredResults
    .slice(0, MAX_UNIFIED_SUGGESTIONS)
    .map(r => r.source)
    .map(createSuggestionFromSource)
}

/**
 * @-mention suggestions for MCP resource templates, for tokens of the form
 * `server:rest`. Returns null when the token has no `server:` prefix or the
 * server has no templates, so the caller falls back to
 * generateUnifiedSuggestions.
 *
 * Before a template matches, lists the server's templates whose URI template
 * extends `rest`. Inside a template variable, asks the server
 * (completion/complete) for values of that variable. Each suggestion carries
 * the text that replaces the typed token (starting with `triggerPrefix`) in
 * metadata.replacement, and metadata.partial when more of the template remains
 * to fill in.
 */
export async function generateResourceTemplateSuggestions(
  token: string,
  resourceTemplates: Record<string, ServerResourceTemplate[]>,
  clients: MCPServerConnection[],
  triggerPrefix: string,
): Promise<SuggestionItem[] | null> {
  const colonIndex = token.indexOf(':')
  if (colonIndex === -1) return null
  const serverName = token.slice(0, colonIndex)
  const rest = token.slice(colonIndex + 1)
  const templates = resourceTemplates[serverName]
  if (!templates || templates.length === 0) return null

  const match = findBestTemplateMatch(rest, templates)
  if (!match) {
    if (!rest) return null
    const matching = templates.filter(
      template =>
        template.uriTemplate.startsWith(rest) &&
        template.uriTemplate.length > rest.length,
    )
    if (matching.length === 0) return null
    return matching.slice(0, MAX_UNIFIED_SUGGESTIONS).map(template => {
      const literalPrefix = getUriTemplateLiteralPrefix(template.uriTemplate)
      return {
        id: `mcp-template::${serverName}__${template.uriTemplate}`,
        displayText: `${serverName}:${literalPrefix}`,
        description: truncateDescription(
          template.description || template.name || template.uriTemplate,
        ),
        metadata: {
          replacement: formatTemplateReplacement(
            triggerPrefix,
            `${serverName}:${literalPrefix}`,
            true,
          ),
          partial: true,
        },
      }
    })
  }

  const normalizedServerName = normalizeNameForMCP(serverName)
  const client = clients.find(
    (c): c is ConnectedMCPServer =>
      normalizeNameForMCP(c.name) === normalizedServerName &&
      c.type === 'connected',
  )
  if (!client) return []
  // The server expects decoded values; the input may hold %-escapes
  const resolvedArgs: Record<string, string> = {}
  for (const [name, value] of Object.entries(match.resolvedArgs)) {
    try {
      resolvedArgs[name] = decodeURIComponent(value)
    } catch {
      resolvedArgs[name] = value
    }
  }
  const argValue = (() => {
    try {
      return decodeURIComponent(match.argValue)
    } catch {
      return match.argValue
    }
  })()
  const values = await completeResourceTemplateArgument(
    client,
    match.template.uriTemplate,
    match.argName,
    argValue,
    resolvedArgs,
  )
  if (values.length === 0) return []

  const description = truncateDescription(
    match.template.description || match.template.name || '',
  )
  const partial = hasMoreTemplateVariables(match)
  return values.slice(0, MAX_UNIFIED_SUGGESTIONS).map(value => {
    const completed = buildTemplateCompletionText(rest, match, value)
    return {
      id: `mcp-template-value::${serverName}__${completed}`,
      displayText: completed.slice(match.valueStartIndex),
      description,
      metadata: {
        replacement: formatTemplateReplacement(
          triggerPrefix,
          `${serverName}:${completed}`,
          partial,
        ),
        partial,
      },
    }
  })
}

/**
 * The input text for a template suggestion typed after `triggerPrefix`. An
 * @-mention containing spaces is quoted, and the quote is left open while
 * there is more of the template to fill in.
 */
function formatTemplateReplacement(
  triggerPrefix: string,
  text: string,
  partial: boolean,
): string {
  if (triggerPrefix === '@' && text.includes(' ')) {
    return partial ? `@"${text}` : `@"${text}"`
  }
  if (triggerPrefix === '/') return `/${text.replace(/ /g, '%20')}`
  return `${triggerPrefix}${text}`
}
