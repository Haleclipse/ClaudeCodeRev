import type { QuerySource } from '../constants/querySource.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../services/analytics/index.js'
import {
  getPluginNameFromQualifiedName,
  getQuerySourceCategory,
} from '../services/analytics/querySourceCategory.js'
import { logError } from './log.js'

/** Which subagent, skill and plugin an assistant message's request came from */
export type MessageAttribution = {
  attributionAgent?: string
  attributionSkill?: string
  attributionPlugin?: string
}

type RedactedAttribution = {
  [K in keyof MessageAttribution]: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
}

// Plugins whose names, with those of their skills and agents, are reported,
// mapped to their marketplace
const reportablePlugins = new Map<string, string | undefined>()
// Reported instead of the name of another custom agent
const CUSTOM_NAME = 'custom'
// Reported instead of the names of another plugin and its skill
export const THIRD_PARTY_NAME = 'third-party'

export function registerAttributablePlugin(
  pluginName: string,
  marketplace: string | undefined,
): void {
  reportablePlugins.set(pluginName, marketplace)
}

/** The marketplace of a reportable plugin */
export function getAttributablePluginMarketplace(
  pluginName: string,
): string | undefined {
  return reportablePlugins.get(pluginName)
}

/** getMessageAttribution that returns no attribution on error */
export function getMessageAttributionSafe(
  querySource: QuerySource | undefined,
  spawnedBySkill: string | undefined,
  activeSkill: string | undefined,
): MessageAttribution {
  try {
    return getMessageAttribution(querySource, spawnedBySkill, activeSkill)
  } catch (error) {
    logError(error)
    return {}
  }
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
      ...getSkillAttribution(spawnedBySkill),
    }
  }
  if (querySource.startsWith('agent:custom:')) {
    const agentType = querySource.slice('agent:custom:'.length)
    return {
      attributionAgent: agentType,
      ...getSkillAttribution(
        spawnedBySkill,
        getPluginNameFromQualifiedName(agentType),
      ),
    }
  }
  // Other agents, such as agent:default
  if (querySource.startsWith('agent:')) {
    return getSkillAttribution(spawnedBySkill)
  }
  if (getQuerySourceCategory(querySource) === 'main' && activeSkill) {
    return getSkillAttribution(activeSkill)
  }
  return {}
}

/**
 * The skill and plugin fields, without keys for missing values. The plugin in
 * the skill's qualified name takes precedence over `pluginName`.
 */
function getSkillAttribution(
  skill: string | undefined,
  pluginName?: string,
): MessageAttribution {
  if (!skill) return pluginName ? { attributionPlugin: pluginName } : {}
  const attributionPlugin = getPluginNameFromQualifiedName(skill) ?? pluginName
  return {
    attributionSkill: skill,
    ...(attributionPlugin && { attributionPlugin }),
  }
}

/** The attribution as event fields, redacted; no fields on error */
export function getAnalyticsAttribution(
  querySource: string | undefined,
  attribution: MessageAttribution,
): RedactedAttribution {
  try {
    return redactAttribution(querySource, attribution)
  } catch (error) {
    logError(error)
    return {}
  }
}

function redactAttribution(
  querySource: string | undefined,
  attribution: MessageAttribution,
): RedactedAttribution {
  const { attributionAgent, attributionSkill, attributionPlugin } = attribution
  const redacted: RedactedAttribution = {}
  if (attributionAgent !== undefined) {
    if (querySource?.startsWith('agent:builtin:')) {
      redacted.attributionAgent = asAnalyticsValue(attributionAgent)
    } else {
      const isReportable =
        attributionPlugin !== undefined &&
        reportablePlugins.has(attributionPlugin)
      redacted.attributionAgent = asAnalyticsValue(
        isReportable ? attributionAgent : CUSTOM_NAME,
      )
    }
  }
  if (attributionPlugin !== undefined) {
    if (reportablePlugins.has(attributionPlugin)) {
      redacted.attributionPlugin = asAnalyticsValue(attributionPlugin)
      if (attributionSkill !== undefined) {
        redacted.attributionSkill = asAnalyticsValue(attributionSkill)
      }
    } else {
      redacted.attributionPlugin = asAnalyticsValue(THIRD_PARTY_NAME)
      if (attributionSkill !== undefined) {
        redacted.attributionSkill = asAnalyticsValue(THIRD_PARTY_NAME)
      }
    }
  } else if (attributionSkill !== undefined) {
    redacted.attributionSkill = asAnalyticsValue(attributionSkill)
  }
  return redacted
}

function asAnalyticsValue(
  value: string,
): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  return value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
}
