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

/** Whether a query belongs to the main thread; an omitted source does. */
export function isMainThreadQuerySource(
  querySource: QuerySource | undefined,
): boolean {
  return (
    querySource === undefined || getQuerySourceCategory(querySource) === 'main'
  )
}

/** The part before the colon of a `plugin:name` skill or agent name. */
export function getPluginNameFromQualifiedName(
  name: string,
): string | undefined {
  const colonIndex = name.indexOf(':')
  return colonIndex > 0 ? name.slice(0, colonIndex) : undefined
}

/**
 * Drops a custom agent's name from its query source before the value goes into
 * telemetry.
 */
export function normalizeQuerySourceForTelemetry<T extends string | undefined>(
  querySource: T,
): T | 'agent:custom' {
  if (querySource?.startsWith('agent:custom:')) return 'agent:custom'
  return querySource
}
