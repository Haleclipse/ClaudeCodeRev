import { feature } from 'bun:bundle'
import { OAUTH_BETA_HEADER } from './oauth.js'

export type BetaHeader = Readonly<{ name: string; header: string }>

function betaHeader(name: string, header: string): BetaHeader {
  return Object.freeze({ name, header })
}

export const claudeCodeBeta = betaHeader('claude_code', 'claude-code-20250219')
export const oauthAuthBeta = betaHeader('oauth_auth', OAUTH_BETA_HEADER)
export const interleavedThinkingBeta = betaHeader(
  'interleaved_thinking',
  'interleaved-thinking-2025-05-14',
)
export const longContextBeta = betaHeader(
  'long_context',
  'context-1m-2025-08-07',
)
export const contextManagementBeta = betaHeader(
  'context_management',
  'context-management-2025-06-27',
)
export const structuredOutputsBeta = betaHeader(
  'structured_outputs',
  'structured-outputs-2025-12-15',
)
export const webSearchBeta = betaHeader('web_search', 'web-search-2025-03-05')
// Tool search beta headers differ by provider:
// - Claude API / Foundry: advanced-tool-use-2025-11-20
// - Vertex AI / Bedrock: tool-search-tool-2025-10-19
export const toolSearchBeta1P = betaHeader(
  'tool_search',
  'advanced-tool-use-2025-11-20',
)
export const toolSearchBeta3P = betaHeader(
  'tool_search',
  'tool-search-tool-2025-10-19',
)
export const effortBeta = betaHeader('effort', 'effort-2025-11-24')
export const taskBudgetsBeta = betaHeader(
  'task_budgets',
  'task-budgets-2026-03-13',
)
export const promptCachingScopeBeta = betaHeader(
  'prompt_caching_scope',
  'prompt-caching-scope-2026-01-05',
)
export const extendedCacheTtlBeta = betaHeader(
  'extended_cache_ttl',
  'extended-cache-ttl-2025-04-11',
)
export const speedBeta = betaHeader('speed', 'fast-mode-2026-02-01')
export const redactThinkingBeta = betaHeader(
  'redact_thinking',
  'redact-thinking-2026-02-12',
)
export const gatedOffBeta: BetaHeader | null = null
export const summarizeConnectorTextBeta = feature('CONNECTOR_TEXT')
  ? betaHeader(
      'summarize_connector_text',
      'summarize-connector-text-2026-03-13',
    )
  : null
export const afkModeBeta = feature('TRANSCRIPT_CLASSIFIER')
  ? betaHeader('afk_mode', 'afk-mode-2026-01-31')
  : null
export const advisorToolBeta = betaHeader(
  'advisor_tool',
  'advisor-tool-2026-03-01',
)
export const cacheDiagnosisBeta = betaHeader(
  'cache_diagnosis',
  'cache-diagnosis-2026-04-07',
)
export const contextHintBeta = betaHeader(
  'context_hint',
  'context-hint-2026-04-09',
)
export const mcpServersBeta = betaHeader(
  'mcp_servers',
  'mcp-servers-2025-12-04',
)
export const filesApiBeta = betaHeader('files_api', 'files-api-2025-04-14')
export const environmentsBeta = betaHeader(
  'environments',
  'environments-2025-11-01',
)
export const ccrByocBeta = betaHeader('ccr_byoc', 'ccr-byoc-2025-07-29')
export const midConversationSystemBeta = betaHeader(
  'mid_conversation_system',
  'mid-conversation-system-2026-04-07',
)
export const cliInternalBeta =
  process.env.USER_TYPE === 'ant'
    ? betaHeader('cli_internal', 'cli-internal-2026-02-09')
    : null

const BETA_HEADER_ENTRIES = Object.freeze(
  [
    claudeCodeBeta,
    oauthAuthBeta,
    interleavedThinkingBeta,
    longContextBeta,
    contextManagementBeta,
    structuredOutputsBeta,
    webSearchBeta,
    toolSearchBeta1P,
    toolSearchBeta3P,
    effortBeta,
    taskBudgetsBeta,
    promptCachingScopeBeta,
    extendedCacheTtlBeta,
    speedBeta,
    redactThinkingBeta,
    gatedOffBeta,
    summarizeConnectorTextBeta,
    afkModeBeta,
    advisorToolBeta,
    cacheDiagnosisBeta,
    contextHintBeta,
    mcpServersBeta,
    filesApiBeta,
    environmentsBeta,
    ccrByocBeta,
    midConversationSystemBeta,
  ].filter(e => e !== null),
)
const BETA_HEADER_ENTRIES_BY_HEADER = new Map(
  BETA_HEADER_ENTRIES.map(e => [e.header, e]),
)

/** The registry entry for a header string, if the header has one */
export function getBetaByHeader(header: string): BetaHeader | undefined {
  return BETA_HEADER_ENTRIES_BY_HEADER.get(header)
}

/**
 * The registry entry for a header string; a header without one is wrapped with
 * the header as its name
 */
export function toBetaHeader(header: string): BetaHeader {
  return (
    BETA_HEADER_ENTRIES_BY_HEADER.get(header) ??
    Object.freeze({ name: header, header })
  )
}

export function toHeaderStrings(betas: readonly BetaHeader[]): string[] {
  return betas.map(beta => beta.header)
}

/**
 * Bedrock only supports a limited number of beta headers and only through
 * extraBodyParams. This set maintains the betas that should be in Bedrock
 * extraBodyParams *and not* in Bedrock headers.
 */
export const BEDROCK_EXTRA_PARAMS_HEADERS = new Set([
  interleavedThinkingBeta,
  longContextBeta,
  toolSearchBeta3P,
])

/**
 * Betas kept on token counting requests (countMessagesTokensWithAPI outside
 * Bedrock, and countTokensViaHaikuFallback).
 * Vertex countTokens rejects other betas with 400 errors.
 */
export const VERTEX_COUNT_TOKENS_ALLOWED_BETAS = new Set([
  claudeCodeBeta,
  interleavedThinkingBeta,
  contextManagementBeta,
  oauthAuthBeta,
])
