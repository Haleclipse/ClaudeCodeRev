import { getSkillToolCommands } from '../../commands.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
  logEvent,
} from '../../services/analytics/index.js'
import { getCharBudget } from '../../tools/SkillTool/listingBudget.js'
import {
  buildPluginCommandTelemetryFields,
  buildSkillTelemetryFields,
} from './pluginTelemetry.js'

/**
 * Logs a tengu_skill_loaded event for each skill available at session startup.
 * This enables analytics on which skills are available across sessions.
 */
export async function logSkillsLoaded(
  cwd: string,
  contextWindowTokens: number,
  bytesPerToken: number,
): Promise<void> {
  const skills = await getSkillToolCommands(cwd)
  const skillBudget = getCharBudget(contextWindowTokens, bytesPerToken)

  for (const skill of skills) {
    if (skill.type !== 'prompt') continue
    if (skill.source === 'builtin') continue

    logEvent('tengu_skill_loaded', {
      // _PROTO_skill_name routes to the privileged skill_name BQ column.
      // Unredacted names don't go in additional_metadata.
      _PROTO_skill_name:
        skill.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      // Gated; contents not visible.
      ...(false as any),
      ...buildSkillTelemetryFields(
        skill.source,
        skill.loadedFrom,
        skill.kind,
        skill.createdBy,
      ),
      skill_budget: skillBudget,
      skill_content_chars: skill.contentLength,
      ...(skill.pluginInfo &&
        buildPluginCommandTelemetryFields(skill.pluginInfo)),
    })
  }
}
