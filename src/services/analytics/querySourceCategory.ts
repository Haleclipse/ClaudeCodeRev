import type { QuerySource } from '../../constants/querySource.js'

/**
 * Coarse bucket of a query source, used as a metric attribute on cost and
 * token counters.
 */
export function getQuerySourceCategory(
  querySource: QuerySource | undefined,
): 'main' | 'subagent' | 'auxiliary' | undefined {
  if (querySource === undefined) return
  if (querySource.startsWith('repl_main_thread') || querySource === 'sdk') {
    return 'main'
  }
  if (
    querySource.startsWith('agent:') ||
    querySource === 'hook_agent' ||
    querySource === 'verification_agent'
  ) {
    return 'subagent'
  }
  return 'auxiliary'
}
