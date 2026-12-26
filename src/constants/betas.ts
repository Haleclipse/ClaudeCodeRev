import { feature } from 'bun:bundle'
import { OAUTH_BETA_HEADER } from './oauth.js'

export type BetaHeader = Readonly<{ name: string; header: string }>

function betaHeader(name: string, header: string): BetaHeader {
  return Object.freeze({ name, header })
}

const claudeCodeBeta = betaHeader('claude_code', 'claude-code-20250219')
const oauthAuthBeta = betaHeader('oauth_auth', OAUTH_BETA_HEADER)
const interleavedThinkingBeta = betaHeader(
  'interleaved_thinking',
  'interleaved-thinking-2025-05-14',
)
const longContextBeta = betaHeader('long_context', 'context-1m-2025-08-07')
const contextManagementBeta = betaHeader(
  'context_management',
  'context-management-2025-06-27',
)
const structuredOutputsBeta = betaHeader(
  'structured_outputs',
  'structured-outputs-2025-12-15',
)
const webSearchBeta = betaHeader('web_search', 'web-search-2025-03-05')
// Tool search beta headers differ by provider:
// - Claude API / Foundry: advanced-tool-use-2025-11-20
// - Vertex AI / Bedrock: tool-search-tool-2025-10-19
const toolSearchBeta1P = betaHeader('tool_search', 'advanced-tool-use-2025-11-20')
const toolSearchBeta3P = betaHeader('tool_search', 'tool-search-tool-2025-10-19')
const effortBeta = betaHeader('effort', 'effort-2025-11-24')
const taskBudgetsBeta = betaHeader('task_budgets', 'task-budgets-2026-03-13')
const promptCachingScopeBeta = betaHeader(
  'prompt_caching_scope',
  'prompt-caching-scope-2026-01-05',
)
const extendedCacheTtlBeta = betaHeader(
  'extended_cache_ttl',
  'extended-cache-ttl-2025-04-11',
)
export const speedBeta = betaHeader('speed', 'fast-mode-2026-02-01')
const redactThinkingBeta = betaHeader(
  'redact_thinking',
  'redact-thinking-2026-02-12',
)
const summarizeConnectorTextBeta = feature('CONNECTOR_TEXT')
  ? betaHeader(
      'summarize_connector_text',
      'summarize-connector-text-2026-03-13',
    )
  : null
export const afkModeBeta = feature('TRANSCRIPT_CLASSIFIER')
  ? betaHeader('afk_mode', 'afk-mode-2026-01-31')
  : null
const advisorToolBeta = betaHeader('advisor_tool', 'advisor-tool-2026-03-01')
export const cacheDiagnosisBeta = betaHeader(
  'cache_diagnosis',
  'cache-diagnosis-2026-04-07',
)
// Gated slot; always null
const gatedBeta: BetaHeader | null = null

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
    summarizeConnectorTextBeta,
    afkModeBeta,
    advisorToolBeta,
    cacheDiagnosisBeta,
    gatedBeta,
  ].filter(e => e !== null),
)
const BETA_HEADER_ENTRIES_BY_HEADER = new Map(
  BETA_HEADER_ENTRIES.map(e => [e.header, e]),
)

export const CLAUDE_CODE_20250219_BETA_HEADER = claudeCodeBeta.header
export const INTERLEAVED_THINKING_BETA_HEADER = interleavedThinkingBeta.header
export const CONTEXT_1M_BETA_HEADER = longContextBeta.header
export const CONTEXT_MANAGEMENT_BETA_HEADER = contextManagementBeta.header
export const STRUCTURED_OUTPUTS_BETA_HEADER = structuredOutputsBeta.header
export const WEB_SEARCH_BETA_HEADER = webSearchBeta.header
export const TOOL_SEARCH_BETA_HEADER_1P = toolSearchBeta1P.header
export const TOOL_SEARCH_BETA_HEADER_3P = toolSearchBeta3P.header
export const EFFORT_BETA_HEADER = effortBeta.header
export const TASK_BUDGETS_BETA_HEADER = taskBudgetsBeta.header
export const PROMPT_CACHING_SCOPE_BETA_HEADER = promptCachingScopeBeta.header
export const EXTENDED_CACHE_TTL_BETA_HEADER = extendedCacheTtlBeta.header
export const FAST_MODE_BETA_HEADER = speedBeta.header
export const REDACT_THINKING_BETA_HEADER = redactThinkingBeta.header
export const SUMMARIZE_CONNECTOR_TEXT_BETA_HEADER =
  summarizeConnectorTextBeta?.header ?? ''
export const AFK_MODE_BETA_HEADER = afkModeBeta?.header ?? ''
export const CLI_INTERNAL_BETA_HEADER =
  process.env.USER_TYPE === 'ant' ? 'cli-internal-2026-02-09' : ''
export const ADVISOR_BETA_HEADER = advisorToolBeta.header
export const CACHE_DIAGNOSIS_BETA_HEADER = cacheDiagnosisBeta.header
export const GATED_BETA_HEADER = gatedBeta?.header ?? ''

/**
 * Bedrock only supports a limited number of beta headers and only through
 * extraBodyParams. This set maintains the beta strings that should be in
 * Bedrock extraBodyParams *and not* in Bedrock headers.
 */
export const BEDROCK_EXTRA_PARAMS_HEADERS = new Set(
  [interleavedThinkingBeta, longContextBeta, toolSearchBeta3P].map(
    e => e.header,
  ),
)

/**
 * Betas kept on token counting requests (countMessagesTokensWithAPI outside
 * Bedrock, and countTokensViaHaikuFallback).
 * Vertex countTokens rejects other betas with 400 errors.
 */
export const VERTEX_COUNT_TOKENS_ALLOWED_BETAS = new Set(
  [
    claudeCodeBeta,
    interleavedThinkingBeta,
    contextManagementBeta,
    oauthAuthBeta,
  ].map(e => e.header),
)
