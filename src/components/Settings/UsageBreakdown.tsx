import * as React from 'react'
import { Suspense, use, useState } from 'react'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { getSubscriptionType } from '../../utils/auth.js'
import {
  type BehaviorKey,
  type BehaviorStat,
  scanLocalUsage,
  type UsageScanResult,
  type UsageSummary,
} from '../../utils/localUsageBreakdown.js'
import { logError } from '../../utils/log.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Byline } from '../design-system/Byline.js'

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

// Behaviors below this share of the period's cost are not shown
const MIN_SHARE_PERCENT = 10

const EMPTY_SUMMARY: UsageSummary = {
  totalCost: 0,
  requestCount: 0,
  sessionCount: 0,
  behaviors: [],
}

export function UsageBreakdown({
  maxWidth,
}: {
  maxWidth: number
}): React.ReactNode {
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_birch_compass', false)) {
    return null
  }
  const subscriptionType = getSubscriptionType()
  if (subscriptionType !== 'pro' && subscriptionType !== 'max') return null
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
  const dayBehaviors = getSignificantBehaviors(result.day)
  const hasDayBehaviors = dayBehaviors.length > 0
  const weekBehaviors = getSignificantBehaviors(result.week)
  const hasWeekBehaviors = weekBehaviors.length > 0
  const canSwitchPeriod =
    !hasOversizedFiles && (hasDayBehaviors || hasWeekBehaviors)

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
          {result.oversizedFiles.length > 3 && (
            <Text dimColor>…and {result.oversizedFiles.length - 3} more</Text>
          )}
        </Box>
      </Box>
    )
  }

  if (!hasDayBehaviors && !hasWeekBehaviors) return null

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
        {behaviors.length === 0 ? (
          <Text dimColor>
            Nothing over {MIN_SHARE_PERCENT}% in this period — try the other
            window.
          </Text>
        ) : (
          behaviors.map(stat => (
            <BehaviorRow
              key={stat.key}
              stat={stat}
              totalCost={summary.totalCost}
              maxWidth={maxWidth}
            />
          ))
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
