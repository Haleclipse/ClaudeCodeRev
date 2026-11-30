import type { Command } from '../../commands.js'
import { getInitialSettings } from '../../utils/settings/settings.js'

// Skill listing gets skillListingBudgetFraction of the context window (in
// characters); 1% by default
export const SKILL_BUDGET_CONTEXT_PERCENT = 0.01
export const CHARS_PER_TOKEN = 4
export const DEFAULT_CHAR_BUDGET = 8_000 // Fallback: 1% of 200k × 4

// Default per-entry hard cap (skillListingMaxDescChars). The listing is for
// discovery only — the Skill tool loads full content on invoke, so verbose
// whenToUse strings waste turn-1 cache_creation tokens without improving match
// rate. Applies to all entries, including bundled.
export const MAX_LISTING_DESC_CHARS = 1536

export const MIN_DESC_LENGTH = 20

export function getSkillListingMaxDescChars(): number {
  return getInitialSettings().skillListingMaxDescChars ?? MAX_LISTING_DESC_CHARS
}

export function getSkillListingBudgetFraction(): number {
  return (
    getInitialSettings().skillListingBudgetFraction ??
    SKILL_BUDGET_CONTEXT_PERCENT
  )
}

export function getCharBudget(contextWindowTokens?: number): number {
  if (Number(process.env.SLASH_COMMAND_TOOL_CHAR_BUDGET)) {
    return Number(process.env.SLASH_COMMAND_TOOL_CHAR_BUDGET)
  }
  const fraction = getSkillListingBudgetFraction()
  const budget = contextWindowTokens
    ? contextWindowTokens * CHARS_PER_TOKEN * fraction
    : DEFAULT_CHAR_BUDGET * (fraction / SKILL_BUDGET_CONTEXT_PERCENT)
  return Math.max(1, Math.floor(budget))
}

/** `<description> - <whenToUse>` (or just the description), untruncated. */
export function getFullCommandDescription(cmd: Command): string {
  return cmd.whenToUse
    ? `${cmd.description} - ${cmd.whenToUse}`
    : cmd.description
}
