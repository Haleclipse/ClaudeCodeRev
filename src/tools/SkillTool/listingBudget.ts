import type { Command } from '../../commands.js'
import { getInitialSettings } from '../../utils/settings/settings.js'

// Skill listing gets skillListingBudgetFraction of the context window (in
// characters); 1% by default
export const SKILL_BUDGET_CONTEXT_PERCENT = 0.01
export const CHARS_PER_TOKEN = 4

// Context window assumed when the caller gives none
const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000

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

export function getCharBudget(
  contextWindowTokens?: number,
  bytesPerToken: number = CHARS_PER_TOKEN,
): number {
  if (Number(process.env.SLASH_COMMAND_TOOL_CHAR_BUDGET)) {
    return Number(process.env.SLASH_COMMAND_TOOL_CHAR_BUDGET)
  }
  const fraction = getSkillListingBudgetFraction()
  const budget =
    (contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS) *
    bytesPerToken *
    fraction
  return Math.max(1, Math.floor(budget))
}

/** `<description> - <whenToUse>` (or just the description), untruncated. */
export function getFullCommandDescription(cmd: Command): string {
  return cmd.whenToUse
    ? `${cmd.description} - ${cmd.whenToUse}`
    : cmd.description
}

export function isBundledSkill(cmd: Command): boolean {
  return cmd.type === 'prompt' && cmd.source === 'bundled'
}

export type SkillListingBudgetMode =
  | 'fits'
  | 'truncate'
  | 'names-only'
  | 'priority'

export type SkillListingBudgetStats = {
  cappedSkills: string[]
  budgetMode: SkillListingBudgetMode
  maxDescLen: number
  budgetTruncatedSkills: string[]
  totalChars: number
  rawTotalChars: number
  budget: number
  budgetFromEnv: boolean
  bytesPerToken: number
}

export function computeSkillListingBudget(
  commands: Command[],
  contextWindowTokens?: number,
  nameOnlyNames?: Set<string>,
  usageScore?: (cmd: Command) => number,
  bytesPerToken: number = CHARS_PER_TOKEN,
): SkillListingBudgetStats {
  const budget = getCharBudget(contextWindowTokens, bytesPerToken)
  const budgetFromEnv = Number(process.env.SLASH_COMMAND_TOOL_CHAR_BUDGET) > 0
  const maxDescChars = getSkillListingMaxDescChars()
  const capped: Array<{ name: string; rawLen: number }> = []
  let rawTotalChars = Math.max(0, commands.length - 1)
  const entries = commands.map(cmd => {
    if (nameOnlyNames?.has(cmd.name)) {
      rawTotalChars += cmd.name.length + 2
      return { cmd, descLen: 0, entryLen: cmd.name.length + 2 }
    }
    const fullDescription = getFullCommandDescription(cmd)
    const descLen = Math.min(fullDescription.length, maxDescChars)
    if (fullDescription.length > maxDescChars) {
      capped.push({ name: cmd.name, rawLen: fullDescription.length })
    }
    rawTotalChars += cmd.name.length + 4 + fullDescription.length
    return { cmd, descLen, entryLen: cmd.name.length + 4 + descLen }
  })
  capped.sort((a, b) => b.rawLen - a.rawLen)
  const cappedSkills = capped.map(c => c.name)
  const totalChars =
    entries.reduce((sum, e) => sum + e.entryLen, 0) +
    Math.max(0, entries.length - 1)
  if (totalChars <= budget) {
    return {
      cappedSkills,
      budgetMode: 'fits',
      maxDescLen: maxDescChars,
      budgetTruncatedSkills: [],
      totalChars,
      rawTotalChars,
      budget,
      budgetFromEnv,
      bytesPerToken,
    }
  }
  const isProtected = (e: (typeof entries)[number]) =>
    isBundledSkill(e.cmd) || nameOnlyNames?.has(e.cmd.name)
  const protectedChars = entries.reduce(
    (sum, e) => (isProtected(e) ? sum + e.entryLen + 1 : sum),
    0,
  )
  const truncatable = entries.filter(e => !isProtected(e))
  if (usageScore) {
    // Every skill lists at least its name (protected ones their whole entry);
    // what is left goes to full descriptions, most used first
    const minimumChars =
      entries.reduce(
        (sum, e) => sum + (isProtected(e) ? e.entryLen : e.cmd.name.length + 2),
        0,
      ) + Math.max(0, entries.length - 1)
    let spareChars = budget - minimumChars
    const byScore = truncatable
      .slice()
      .sort((a, b) => usageScore(b.cmd) - usageScore(a.cmd))
    const dropped: typeof truncatable = []
    for (const e of byScore) {
      const descriptionChars = e.entryLen - (e.cmd.name.length + 2)
      if (descriptionChars <= spareChars) spareChars -= descriptionChars
      else dropped.push(e)
    }
    dropped.sort((a, b) => b.descLen - a.descLen)
    return {
      cappedSkills,
      budgetMode: 'priority',
      maxDescLen: 0,
      budgetTruncatedSkills: dropped.map(e => e.cmd.name),
      totalChars,
      rawTotalChars,
      budget,
      budgetFromEnv,
      bytesPerToken,
    }
  }
  const truncatableNameChars =
    truncatable.reduce((sum, e) => sum + e.cmd.name.length + 4, 0) +
    Math.max(0, truncatable.length - 1)
  const maxDescLen =
    truncatable.length > 0
      ? Math.floor(
          (budget - protectedChars - truncatableNameChars) / truncatable.length,
        )
      : maxDescChars
  const budgetMode: SkillListingBudgetMode =
    maxDescLen < MIN_DESC_LENGTH ? 'names-only' : 'truncate'
  const budgetTruncated =
    budgetMode === 'names-only'
      ? truncatable.filter(e => e.descLen > 0)
      : truncatable.filter(e => e.descLen > maxDescLen)
  budgetTruncated.sort((a, b) => b.descLen - a.descLen)
  return {
    cappedSkills,
    budgetMode,
    maxDescLen: Math.max(0, maxDescLen),
    budgetTruncatedSkills: budgetTruncated.map(e => e.cmd.name),
    totalChars,
    rawTotalChars,
    budget,
    budgetFromEnv,
    bytesPerToken,
  }
}
