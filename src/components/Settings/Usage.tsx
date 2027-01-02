import * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { extraUsage as extraUsageCommand } from 'src/commands/extra-usage/index.js'
import { formatTotalCost } from 'src/cost-tracker.js'
import { getRemoteSessionHandle } from 'src/remote/remoteSessionHandle.js'
import { getSubscriptionType, isClaudeAISubscriber } from 'src/utils/auth.js'
import { formatMinorUnits } from 'src/utils/currency.js'
import { errorMessage, isExpectedNetworkError } from 'src/utils/errors.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { stripAnsi } from '../../ink/stripAnsi.js'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../../services/analytics/featureHealth.js'
import {
  type ExtraUsage,
  fetchUtilization,
  type RateLimit,
  type Utilization,
} from '../../services/api/usage.js'
import { getRawUtilization } from '../../services/claudeAiLimits.js'
import { logForDebugging } from '../../utils/debug.js'
import { formatResetText } from '../../utils/format.js'
import { logError } from '../../utils/log.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Byline } from '../design-system/Byline.js'
import { Heading } from '../design-system/Heading.js'
import { ProgressBar } from '../design-system/ProgressBar.js'
import { UsageBreakdown } from './UsageBreakdown.js'

type LimitBarProps = {
  title: string
  limit: RateLimit
  maxWidth: number
  showTimeInReset?: boolean
  alwaysShowDateInReset?: boolean
  extraSubtext?: string
}

function LimitBar({
  title,
  limit,
  maxWidth,
  showTimeInReset = true,
  alwaysShowDateInReset = false,
  extraSubtext,
}: LimitBarProps): React.ReactNode {
  const { utilization, resets_at } = limit
  if (utilization === null) {
    return null
  }

  // Calculate usage percentage
  const usedText = `${Math.floor(utilization)}% used`

  let subtext: string | undefined
  if (resets_at) {
    subtext = `Resets ${formatResetText(resets_at, true, showTimeInReset, alwaysShowDateInReset)}`
  }

  if (extraSubtext) {
    if (subtext) {
      subtext = `${extraSubtext} · ${subtext}`
    } else {
      subtext = extraSubtext
    }
  }

  const maxBarWidth = 50
  const usedLabelSpace = 12
  if (maxWidth >= maxBarWidth + usedLabelSpace) {
    return (
      <Box flexDirection="column" flexShrink={0}>
        <Text bold>{title}</Text>
        <Box flexDirection="row" gap={1}>
          <ProgressBar
            ratio={utilization / 100}
            width={maxBarWidth}
            fillColor="rate_limit_fill"
            emptyColor="rate_limit_empty"
          />
          <Text>{usedText}</Text>
        </Box>
        {subtext && <Text dimColor>{subtext}</Text>}
      </Box>
    )
  } else {
    return (
      <Box flexDirection="column" flexShrink={0}>
        <Text>
          <Text bold>{title}</Text>
          {subtext && (
            <>
              <Text> </Text>
              <Text dimColor>· {subtext}</Text>
            </>
          )}
        </Text>
        <ProgressBar
          ratio={utilization / 100}
          width={maxWidth}
          fillColor="rate_limit_fill"
          emptyColor="rate_limit_empty"
        />
        <Text>{usedText}</Text>
      </Box>
    )
  }
}

/**
 * The 5-hour and weekly limits as last reported in response headers, or null
 * if neither has been seen.
 */
function getCachedUtilization(): Utilization | null {
  const raw = getRawUtilization()
  if (!raw.five_hour && !raw.seven_day) return null
  const toRateLimit = (
    window: ReturnType<typeof getRawUtilization>['five_hour'],
  ) =>
    window
      ? {
          utilization: window.utilization * 100,
          resets_at: new Date(window.resets_at * 1000).toISOString(),
        }
      : undefined
  return {
    five_hour: toRateLimit(raw.five_hour),
    seven_day: toRateLimit(raw.seven_day),
  }
}

export function Usage(): React.ReactNode {
  const { columns } = useTerminalSize()

  const availableWidth = columns - 2 // 2 for screen padding
  const maxWidth = Math.min(availableWidth, 80)
  const isSubscriber = isClaudeAISubscriber()
  const isThinClient = getRemoteSessionHandle() !== null

  return (
    <Box flexDirection="column" width="100%">
      <Box flexDirection="column" gap={1} flexShrink={0}>
        <SessionCost isThinClient={isThinClient} />
        {isSubscriber ? (
          <PlanLimits maxWidth={maxWidth} />
        ) : (
          <Text dimColor>
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Settings"
              fallback="Esc"
              description="cancel"
            />
          </Text>
        )}
      </Box>
    </Box>
  )
}

/** Cost statistics of this session, or of the attached remote session. */
function SessionCost({
  isThinClient,
}: {
  isThinClient: boolean
}): React.ReactNode {
  const localCost = stripAnsi(formatTotalCost())
  const remoteCost = useRemoteSessionCost(isThinClient)
  const suffix = isThinClient ? ' (remote)' : ''

  return (
    <Box flexDirection="column" gap={1}>
      <Heading>Session{suffix}</Heading>
      <Text dimColor>{isThinClient ? remoteCost : localCost}</Text>
    </Box>
  )
}

/** The remote session's cost text, fetched with get_session_cost. */
function useRemoteSessionCost(isThinClient: boolean): string {
  const [text, setText] = useState('Loading remote cost…')

  useEffect(() => {
    if (!isThinClient) return
    let cancelled = false
    const remote = getRemoteSessionHandle()
    if (!remote) {
      setText('Remote cost unavailable')
      return
    }
    void remote
      .sendControlRequest({ subtype: 'get_session_cost' })
      .then(response => {
        if (!cancelled) setText((response as { text: string }).text)
      })
      .catch(error => {
        if (!cancelled) {
          setText(`Remote cost unavailable (${errorMessage(error)})`)
        }
      })
    return () => {
      cancelled = true
    }
  }, [isThinClient])

  return text
}

const USAGE_LOAD_FAILED = 'Failed to load usage data'

/** The claude.ai plan limits, shown to subscribers. */
function PlanLimits({ maxWidth }: { maxWidth: number }): React.ReactNode {
  const [utilization, setUtilization] = useState<Utilization | null>(
    getCachedUtilization,
  )
  const [error, setError] = useState<string | null>(null)
  // Shown under the bars when the request fails but cached limits are on screen
  const [notice, setNotice] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)

  const loadUtilization = useCallback(async () => {
    setIsLoading(true)
    setError(null)
    setNotice(null)
    try {
      const data = await fetchUtilization()
      if (!data) {
        logFeatureBad('usage_plan_limits', 'empty_response')
        setError(USAGE_LOAD_FAILED)
        return
      }
      setUtilization(data)
      logFeatureOk('usage_plan_limits')
    } catch (err) {
      if (isExpectedNetworkError(err)) {
        logForDebugging(`Failed to load usage data: ${errorMessage(err)}`, {
          level: 'error',
        })
      } else {
        logError(err as Error)
      }
      const axiosError = err as {
        response?: { status?: number; data?: unknown }
      }
      const status = axiosError.response?.status
      const isRateLimited = status === 429
      const cached = getCachedUtilization()
      if (cached) {
        setUtilization(prev => prev ?? cached)
        setNotice(
          isRateLimited
            ? 'Per-model breakdown unavailable (rate limited — try again in a moment)'
            : 'Could not refresh usage data',
        )
        logFeatureSad(
          'usage_plan_limits',
          isRateLimited ? 'rate_limited_seeded' : 'refresh_failed_seeded',
        )
      } else if (isRateLimited) {
        setError('Usage endpoint is rate limited. Please try again in a moment.')
        logFeatureBad('usage_plan_limits', 'rate_limited')
      } else {
        const responseBody = axiosError.response?.data
          ? jsonStringify(axiosError.response.data)
          : undefined
        setError(
          responseBody
            ? `${USAGE_LOAD_FAILED}: ${responseBody}`
            : USAGE_LOAD_FAILED,
        )
        logFeatureBad('usage_plan_limits', 'load_failed')
      }
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadUtilization()
  }, [loadUtilization])

  useKeybinding(
    'settings:retry',
    () => {
      void loadUtilization()
    },
    { context: 'Settings', isActive: (!!error || !!notice) && !isLoading },
  )

  if (error) {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="error">Error: {error}</Text>
        <Text dimColor>
          <Byline>
            <ConfigurableShortcutHint
              action="settings:retry"
              context="Settings"
              fallback="r"
              description="retry"
            />
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Settings"
              fallback="Esc"
              description="cancel"
            />
          </Byline>
        </Text>
      </Box>
    )
  }

  if (!utilization) {
    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor>Loading usage data…</Text>
        <Text dimColor>
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Settings"
            fallback="Esc"
            description="cancel"
          />
        </Text>
      </Box>
    )
  }

  // Only Max and Team plans have a Sonnet limit that differs from the weekly
  // limit (see rateLimitMessages.ts). For other plans the bar is redundant.
  // Show for null (unknown plan) to stay consistent with rateLimitMessages.ts,
  // which labels it "Sonnet limit" in that case.
  const subscriptionType = getSubscriptionType()
  const showSonnetBar =
    subscriptionType === 'max' ||
    subscriptionType === 'team' ||
    subscriptionType === null

  const limits = [
    {
      title: 'Current session',
      limit: utilization.five_hour,
      alwaysShowDateInReset: false,
    },
    {
      title: 'Current week (all models)',
      limit: utilization.seven_day,
      alwaysShowDateInReset: true,
    },
    ...(showSonnetBar
      ? [
          {
            title: 'Current week (Sonnet only)',
            limit: utilization.seven_day_sonnet,
            alwaysShowDateInReset: true,
          },
        ]
      : []),
  ]

  return (
    <Box flexDirection="column" gap={1}>
      {limits.map(
        ({ title, limit, alwaysShowDateInReset }) =>
          limit && (
            <LimitBar
              key={title}
              title={title}
              limit={limit}
              maxWidth={maxWidth}
              alwaysShowDateInReset={alwaysShowDateInReset}
            />
          ),
      )}

      <UsageBreakdown maxWidth={maxWidth} />

      {utilization.extra_usage && (
        <ExtraUsageSection
          extraUsage={utilization.extra_usage}
          maxWidth={maxWidth}
        />
      )}

      {notice && <Text dimColor>{notice}</Text>}
      {isLoading && !notice && <Text dimColor>Refreshing…</Text>}

      <Text dimColor>
        <Byline>
          {notice && (
            <ConfigurableShortcutHint
              action="settings:retry"
              context="Settings"
              fallback="r"
              description="retry"
            />
          )}
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Settings"
            fallback="Esc"
            description="cancel"
          />
        </Byline>
      </Text>
    </Box>
  )
}

type ExtraUsageSectionProps = {
  extraUsage: ExtraUsage
  maxWidth: number
}

const EXTRA_USAGE_SECTION_TITLE = 'Usage credits'

function ExtraUsageSection({
  extraUsage,
  maxWidth,
}: ExtraUsageSectionProps): React.ReactNode {
  const subscriptionType = getSubscriptionType()
  const isProOrMax = subscriptionType === 'pro' || subscriptionType === 'max'
  if (!isProOrMax) {
    // Only show to Pro and Max, consistent with claude.ai non-admin usage settings
    return false
  }

  if (!extraUsage.is_enabled) {
    if (extraUsageCommand.isEnabled()) {
      return (
        <Heading subtitle="Usage credits are off · /usage-credits to turn them on">
          {EXTRA_USAGE_SECTION_TITLE}
        </Heading>
      )
    }

    return null
  }

  if (extraUsage.monthly_limit === null) {
    return <Heading subtitle="Unlimited">{EXTRA_USAGE_SECTION_TITLE}</Heading>
  }

  if (
    typeof extraUsage.used_credits !== 'number' ||
    typeof extraUsage.utilization !== 'number'
  ) {
    return null
  }

  const currency = extraUsage.currency ?? 'USD'
  const formattedUsedCredits = formatMinorUnits(
    extraUsage.used_credits,
    currency,
  )
  const formattedMonthlyLimit = formatMinorUnits(
    extraUsage.monthly_limit,
    currency,
  )
  const now = new Date()
  const oneMonthReset = new Date(now.getFullYear(), now.getMonth() + 1, 1)

  return (
    <LimitBar
      title={EXTRA_USAGE_SECTION_TITLE}
      limit={{
        utilization: extraUsage.utilization,
        // Not applicable for enterprises, but for now we don't render this for them
        resets_at: oneMonthReset.toISOString(),
      }}
      showTimeInReset={false}
      alwaysShowDateInReset
      extraSubtext={`${formattedUsedCredits} / ${formattedMonthlyLimit} spent`}
      maxWidth={maxWidth}
    />
  )
}
