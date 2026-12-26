import * as React from 'react'
import { Box, Text } from '../ink.js'
import { useAppState } from '../state/appStoreContext.js'
import {
  CHARS_PER_TOKEN,
  getSkillListingBudgetFraction,
  getSkillListingMaxDescChars,
} from '../tools/SkillTool/listingBudget.js'
import { plural } from '../utils/stringUtils.js'

// How many skill names a line lists before counting the rest
const MAX_LISTED_SKILLS = 3

function formatSkillNames(names: string[]): string {
  const listed = names.slice(0, MAX_LISTED_SKILLS).join(', ')
  return names.length > MAX_LISTED_SKILLS
    ? `${listed}, +${names.length - MAX_LISTED_SKILLS} more`
    : listed
}

function formatCount(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value)
}

function formatPercent(ratio: number): string {
  const percent = Math.round(ratio * 1000) / 10
  return percent === 0 && ratio > 0 ? '<0.1%' : `${percent}%`
}

/**
 * /doctor section for a skill listing that doesn't fit its budget, or has
 * descriptions over the per-entry cap.
 */
export function SkillListingDoctorSection(): React.ReactNode {
  const stats = useAppState(s => s.skillTruncationStats)
  if (!stats) return null
  const cappedCount = stats.cappedSkills.length
  const overBudget = stats.budgetMode !== 'fits'
  if (cappedCount === 0 && !overBudget) return null
  const budgetTruncatedCount = stats.budgetTruncatedSkills.length
  const rawTokens = Math.round(stats.rawTotalChars / CHARS_PER_TOKEN)
  const fraction = getSkillListingBudgetFraction()
  const usage = stats.budgetFromEnv
    ? `${formatCount(stats.totalChars)}/${formatCount(stats.budget)} chars`
    : `${formatPercent((stats.totalChars / stats.budget) * fraction)}/${formatPercent(fraction)} of context`
  return (
    <Box paddingLeft={2} marginTop={1} flexDirection="column">
      <Text color="warning">
        {overBudget
          ? 'Skill listing will be truncated'
          : 'Some skill descriptions will be shortened'}
      </Text>
      {cappedCount > 0 && (
        <>
          <Text dimColor>
            {'  '}
            {cappedCount} {plural(cappedCount, 'description exceeds', 'descriptions exceed')} the per-entry cap: {formatSkillNames(stats.cappedSkills)}
          </Text>
          {!overBudget && (
            <Text dimColor>
              {'    '}raise{' '}
              <Text color="suggestion">skillListingMaxDescChars</Text>{' '}
              (currently {getSkillListingMaxDescChars()}) in settings.json
            </Text>
          )}
        </>
      )}
      {overBudget && (
        <>
          <Text dimColor>
            {'  '}
            {budgetTruncatedCount} {plural(budgetTruncatedCount, 'description')}{' '}
            {stats.budgetMode === 'truncate'
              ? `shortened to ~${stats.maxDescLen} chars`
              : stats.budgetMode === 'priority'
                ? 'dropped (full descriptions kept for most-used skills)'
                : 'dropped entirely'}{' '}
            ({usage}): {formatSkillNames(stats.budgetTruncatedSkills)}
          </Text>
          <Text dimColor>
            {'    '}run <Text color="suggestion">/skills</Text> to disable some, or raise <Text color="suggestion">skillListingBudgetFraction</Text>{' '}
            (currently {formatPercent(fraction)}) in settings.json
          </Text>
        </>
      )}
      <Text dimColor>
        {'  '}Opting in would cost ~{formatCount(rawTokens)} tokens for skills every session and uses rate limits faster
      </Text>
    </Box>
  )
}
