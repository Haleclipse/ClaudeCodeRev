import type { QuerySource } from '../constants/querySource.js'
import {
  getPluginNameFromQualifiedName,
  getQuerySourceCategory,
} from '../services/analytics/querySourceCategory.js'

/** Which subagent, skill and plugin an assistant message's request came from */
export type MessageAttribution = {
  attributionAgent?: string
  attributionSkill?: string
  attributionPlugin?: string
}

/**
 * Attribution fields for the assistant messages of a request. Subagent requests
 * carry the agent type and the skill that spawned them; main-thread requests
 * carry the active skill.
 */
export function getMessageAttribution(
  querySource: QuerySource | undefined,
  spawnedBySkill: string | undefined,
  activeSkill: string | undefined,
): MessageAttribution {
  if (!querySource) return {}
  if (querySource.startsWith('agent:builtin:')) {
    return {
      attributionAgent: querySource.slice('agent:builtin:'.length),
      attributionSkill: spawnedBySkill,
      attributionPlugin: spawnedBySkill
        ? getPluginNameFromQualifiedName(spawnedBySkill)
        : undefined,
    }
  }
  if (querySource.startsWith('agent:custom:')) {
    const agentType = querySource.slice('agent:custom:'.length)
    return {
      attributionAgent: agentType,
      attributionSkill: spawnedBySkill,
      attributionPlugin:
        (spawnedBySkill
          ? getPluginNameFromQualifiedName(spawnedBySkill)
          : undefined) ?? getPluginNameFromQualifiedName(agentType),
    }
  }
  if (getQuerySourceCategory(querySource) === 'main' && activeSkill) {
    return {
      attributionSkill: activeSkill,
      attributionPlugin: getPluginNameFromQualifiedName(activeSkill),
    }
  }
  return {}
}
