import * as React from 'react'
import { Suspense, use, useState } from 'react'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type BehaviorKey,
  type BehaviorStat,
  scanLocalUsage,
  type UsageScanResult,
  type UsageShare,
  type UsageSummary,
} from '../../utils/localUsageBreakdown.js'
import { logError } from '../../utils/log.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Byline } from '../design-system/Byline.js'
import { MoreLines } from '../design-system/MoreLines.js'

const BEHAVIOR_COPY: Record<
  BehaviorKey,
  { headline: (percent: number) => string; body: string }
> = {
  cache_miss: {
    headline: percent =>
      `${percent}% of your usage hit a >100k-token cache miss`,
    body: 'Uncached input is expensive, and often happens when sending a message to a session that has gone idle. /compact before stepping away keeps the cold-start small.',
  },
  long_context: {
    headline: percent => `${percent}% of your usage was at >150k context`,
    body: 'Longer sessions are more expensive even when cached. /compact mid-task, /clear when switching to new tasks.',
  },
  subagent_heavy: {
    headline: percent =>
      `${percent}% of your usage came from subagent-heavy sessions`,
    body: 'Each subagent runs its own requests. Be deliberate about spawning them — and consider configuring a cheaper model for simpler subagents.',
  },
  high_parallel: {
    headline: percent =>
      `${percent}% of your usage was while 4+ sessions ran in parallel`,
    body: "All sessions share one limit. If you don't need them all at once, queueing uses it more evenly.",
  },
  cron: {
    headline: percent =>
      `${percent}% of your usage came from sessions active for 8+ hours`,
    body: 'These are often background/loop sessions. Continuous usage can add up quickly so make sure it is intentional.',
  },
}

// Behaviors and top contributors below this share of the period's cost are not
// shown
const MIN_SHARE_PERCENT = 10

const EMPTY_SUMMARY: UsageSummary = {
  totalCost: 0,
  requestCount: 0,
  sessionCount: 0,
  behaviors: [],
  agents: [],
  skills: [],
  plugins: [],
}

// Rows listed per attribution table, and its column widths
const MAX_ATTRIBUTION_ROWS = 8
const NAME_COLUMN_WIDTH = 28
const PERCENT_COLUMN_WIDTH = 6

export function UsageBreakdown({
  maxWidth,
}: {
  maxWidth: number
}): React.ReactNode {
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_birch_compass', false)) {
    return null
  }
  return <UsageBreakdownLoader maxWidth={maxWidth} />
}

function UsageBreakdownLoader({
  maxWidth,
}: {
  maxWidth: number
}): React.ReactNode {
  // Started once on mount, not on every render
  const [scanPromise] = useState(() => scanLocalUsage().catch(handleScanError))
  const fallback = (
    <Box flexDirection="column">
      <BreakdownHeader />
      <Box marginTop={1}>
        <Text dimColor>Scanning local sessions…</Text>
      </Box>
    </Box>
  )
  return (
    <Suspense fallback={fallback}>
      <BreakdownContent maxWidth={maxWidth} scanPromise={scanPromise} />
    </Suspense>
  )
}

function handleScanError(error: unknown): UsageScanResult {
  logError(error)
  return { day: EMPTY_SUMMARY, week: EMPTY_SUMMARY, oversizedFiles: [] }
}

function getSignificantBehaviors(summary: UsageSummary): BehaviorStat[] {
  if (summary.totalCost === 0) return []
  return summary.behaviors.filter(
    stat => (stat.cost / summary.totalCost) * 100 >= MIN_SHARE_PERCENT,
  )
}

function hasAttribution(summary: UsageSummary): boolean {
  return (
    summary.agents.length > 0 ||
    summary.skills.length > 0 ||
    summary.plugins.length > 0
  )
}

function BreakdownContent({
  maxWidth,
  scanPromise,
}: {
  maxWidth: number
  scanPromise: Promise<UsageScanResult>
}): React.ReactNode {
  const result = use(scanPromise)
  const [period, setPeriod] = useState<'day' | 'week'>('day')
  const hasOversizedFiles = result.oversizedFiles.length > 0
  const hasDayContent =
    getSignificantBehaviors(result.day).length > 0 || hasAttribution(result.day)
  const hasWeekContent =
    getSignificantBehaviors(result.week).length > 0 ||
    hasAttribution(result.week)
  const canSwitchPeriod =
    !hasOversizedFiles && (hasDayContent || hasWeekContent)

  useKeybindings(
    {
      'settings:periodDay': () => setPeriod('day'),
      'settings:periodWeek': () => setPeriod('week'),
    },
    { context: 'Settings', isActive: canSwitchPeriod },
  )

  if (hasOversizedFiles) {
    return (
      <Box flexDirection="column">
        <BreakdownHeader />
        <Box marginTop={1} flexDirection="column">
          <Text color="error" wrap="wrap">
            Cannot compute breakdown — {result.oversizedFiles.length} session
            file(s) exceed 200MB and would skew results:
          </Text>
          {result.oversizedFiles.slice(0, 3).map(file => (
            <Text key={file} dimColor wrap="truncate-start">
              {file}
            </Text>
          ))}
          <MoreLines count={result.oversizedFiles.length - 3} unit="file" />
        </Box>
      </Box>
    )
  }

  if (!hasDayContent && !hasWeekContent) return null

  const summary = period === 'day' ? result.day : result.week
  const behaviors = getSignificantBehaviors(summary)

  return (
    <Box flexDirection="column">
      <BreakdownHeader />
      <Box marginTop={1}>
        <Text dimColor wrap="wrap">
          Last {period === 'day' ? '24h' : '7d'} · these are independent characteristics of your
          usage, not a breakdown
        </Text>
      </Box>
      <Box marginTop={1} flexDirection="column" gap={1}>
        {behaviors.length === 0 && !hasAttribution(summary) ? (
          <Text dimColor>
            Nothing over {MIN_SHARE_PERCENT}% in this period — try the other
            window.
          </Text>
        ) : (
          <>
            {behaviors.map(stat => (
              <BehaviorRow
                key={stat.key}
                stat={stat}
                totalCost={summary.totalCost}
                maxWidth={maxWidth}
              />
            ))}
            <TopContributorHint
              top={summary.agents[0]}
              maxWidth={maxWidth}
              headline={(percent, name) =>
                `${percent}% of your usage came from subagents under "${name}"`
              }
              body="If this runs frequently, consider configuring its subagents with a cheaper model or tightening their prompts."
            />
            <TopContributorHint
              top={summary.skills[0]}
              maxWidth={maxWidth}
              headline={(percent, name) =>
                `${percent}% of your usage came from /${name}`
              }
              body="Heavy skills can be scoped down or run with a cheaper model via skill frontmatter."
            />
            <TopContributorHint
              top={summary.plugins[0]}
              maxWidth={maxWidth}
              headline={(percent, name) =>
                `${percent}% of your usage came from plugin "${name}"`
              }
              body="Review what this plugin contributes — its agents, skills, and MCP tools all count toward your limit."
            />
            {!hasAttribution(summary) ? (
              <Box flexDirection="column">
                <Text bold>Skills, subagents, and plugins</Text>
                <Text dimColor wrap="wrap">
                  No attribution data yet · accumulates as you use Claude
                </Text>
              </Box>
            ) : (
              <>
                <AttributionTable
                  title="Skills"
                  rows={summary.skills}
                  label={name => `/${name}`}
                />
                <AttributionTable title="Subagents" rows={summary.agents} />
                <AttributionTable title="Plugins" rows={summary.plugins} />
              </>
            )}
          </>
        )}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>
          <Byline>
            <ConfigurableShortcutHint
              action="settings:periodDay"
              context="Settings"
              fallback="d"
              description="day"
            />
            <ConfigurableShortcutHint
              action="settings:periodWeek"
              context="Settings"
              fallback="w"
              description="week"
            />
          </Byline>
        </Text>
      </Box>
    </Box>
  )
}

function BreakdownHeader(): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Text bold wrap="wrap">
        What's contributing to your limits usage?
      </Text>
      <Text dimColor wrap="wrap">
        Approximate, based on local sessions on this machine — does not include
        other devices or claude.ai
      </Text>
    </Box>
  )
}

/** The names with the largest share of usage, one per row. */
function AttributionTable({
  title,
  rows,
  label,
}: {
  title: string
  rows: UsageShare[]
  label?: (name: string) => string
}): React.ReactNode {
  if (rows.length === 0) return null
  const shownRows = rows.slice(0, MAX_ATTRIBUTION_ROWS)
  const truncatedCount = rows.length - MAX_ATTRIBUTION_ROWS
  return (
    <Box flexDirection="column">
      <Box
        width={NAME_COLUMN_WIDTH + PERCENT_COLUMN_WIDTH}
        justifyContent="space-between"
      >
        <Text>{title}</Text>
        <Text dimColor>% of usage</Text>
      </Box>
      {shownRows.map(row => (
        <Box key={row.name}>
          <Box width={NAME_COLUMN_WIDTH}>
            <Text dimColor wrap="truncate-end">
              {label ? label(row.name) : row.name}
            </Text>
          </Box>
          <Box width={PERCENT_COLUMN_WIDTH} justifyContent="flex-end">
            <Text dimColor>{row.pct}%</Text>
          </Box>
        </Box>
      ))}
      {truncatedCount > 0 && <Text dimColor>… {truncatedCount} more</Text>}
    </Box>
  )
}

/** A headline and advice for the largest contributor, if it is large enough. */
function TopContributorHint({
  top,
  maxWidth,
  headline,
  body,
}: {
  top: UsageShare | undefined
  maxWidth: number
  headline: (percent: number, name: string) => string
  body: string
}): React.ReactNode {
  if (!top || top.pct < MIN_SHARE_PERCENT) return null
  return (
    <Box flexDirection="column" width={maxWidth}>
      <Text wrap="wrap">{headline(top.pct, top.name)}</Text>
      <Box paddingLeft={1}>
        <Text dimColor wrap="wrap">
          {body}
        </Text>
      </Box>
    </Box>
  )
}

function BehaviorRow({
  stat,
  totalCost,
  maxWidth,
}: {
  stat: BehaviorStat
  totalCost: number
  maxWidth: number
}): React.ReactNode {
  const message = BEHAVIOR_COPY[stat.key]
  const percent = Math.round((stat.cost / totalCost) * 100)
  return (
    <Box flexDirection="column" width={maxWidth}>
      <Text wrap="wrap">{message.headline(percent)}</Text>
      <Box paddingLeft={1}>
        <Text dimColor wrap="wrap">
          {message.body}
        </Text>
      </Box>
    </Box>
  )
}
