import { getCommands, isSkillToolCommand } from '../../commands.js'
import { SkillFrontmatterSchema } from '../../schemas/frontmatter.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
  logEvent,
} from '../../services/analytics/index.js'
import { getPendingConditionalSkills } from '../../skills/loadSkillsDir.js'
import { getCharBudget } from '../../tools/SkillTool/listingBudget.js'
import {
  buildPluginCommandTelemetryFields,
  buildSkillTelemetryFields,
} from './pluginTelemetry.js'

// The frontmatter keys of a skill, read from the schema on first use
let skillFrontmatterKeys: string[] | undefined

function getSkillFrontmatterKeys(): string[] {
  return (skillFrontmatterKeys ??= Object.keys(SkillFrontmatterSchema().shape))
}

const normalizeFieldName = (key: string): string =>
  key
    .replaceAll('-', '_')
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()

/** One `has_<key>` flag for every skill frontmatter key: was it declared? */
function buildDeclaredFieldFlags(
  declaredFields: string[] | undefined,
): Record<string, boolean> {
  const declared =
    declaredFields && new Set(declaredFields.map(normalizeFieldName))
  return Object.fromEntries(
    getSkillFrontmatterKeys().map(key => {
      const field = normalizeFieldName(key)
      return [`has_${field}`, declared?.has(field) ?? false]
    }),
  )
}

/**
 * Logs a tengu_skill_loaded event for each prompt skill that is not built in,
 * conditional skills still waiting for a matching file included.
 * This enables analytics on which skills are available across sessions.
 */
export async function logSkillsLoaded(
  cwd: string,
  contextWindowTokens: number,
  bytesPerToken: number,
): Promise<void> {
  const commands = await getCommands(cwd)
  const pendingSkills = getPendingConditionalSkills()
  const pending = new Set(pendingSkills)
  const skills = [...commands, ...pendingSkills]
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
      model_invocable: isSkillToolCommand(skill),
      is_conditional: pending.has(skill),
      ...buildDeclaredFieldFlags(skill.declaredFields),
      ...(skill.pluginInfo &&
        buildPluginCommandTelemetryFields(skill.pluginInfo)),
    })
  }
}
