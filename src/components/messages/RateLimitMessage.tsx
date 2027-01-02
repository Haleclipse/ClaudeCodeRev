import React, { useEffect, useMemo, useState } from 'react'
import { extraUsage } from 'src/commands/extra-usage/index.js'
import { SPEND_LIMIT_NUDGE_FLAG } from 'src/constants/spendLimitNudge.js'
import { Box, Text } from 'src/ink.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { useClaudeAiLimits } from 'src/services/claudeAiLimitsHook.js'
import { shouldProcessMockLimits } from 'src/services/rateLimitMocking.js' // Used for /mock-limits command
import {
  getRateLimitTier,
  getSubscriptionType,
  isClaudeAISubscriber,
} from 'src/utils/auth.js'
import { hasClaudeAiBillingAccess } from 'src/utils/billing.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { isMaxUpsellHidden } from 'src/utils/planUpsell.js'
import { MessageResponse } from '../MessageResponse.js'

type UpsellParams = {
  shouldShowUpsell: boolean
  isMax20x: boolean
  isExtraUsageCommandEnabled: boolean
  shouldAutoOpenRateLimitOptionsMenu: boolean
  isTeamOrEnterprise: boolean
  hasBillingAccess: boolean
  /** Server sent upgrade paths without 'upgrade_plan' */
  serverHidesUpgrade: boolean
  /** Server sent upgrade paths without 'overage' */
  serverHidesOverage: boolean
  /** The org's monthly spend limit is used up and this account can manage it */
  spendLimitNudgePath: boolean
}

export function getUpsellMessage({
  shouldShowUpsell,
  isMax20x,
  isExtraUsageCommandEnabled,
  shouldAutoOpenRateLimitOptionsMenu,
  isTeamOrEnterprise,
  hasBillingAccess,
  serverHidesUpgrade,
  serverHidesOverage,
  spendLimitNudgePath,
}: UpsellParams): string | null {
  if (!shouldShowUpsell) return null

  if (shouldAutoOpenRateLimitOptionsMenu) {
    return 'Opening your options\u2026'
  }

  if (spendLimitNudgePath) {
    return '/usage-credits to adjust your monthly spend limit.'
  }

  // /usage-credits is only offered when the server doesn't hide overage
  const canUseExtraUsage = isExtraUsageCommandEnabled && !serverHidesOverage

  if (isMax20x) {
    if (canUseExtraUsage) {
      return '/usage-credits to finish what you\u2019re working on.'
    }
    return '/login to switch to an API usage-billed account.'
  }

  if (isTeamOrEnterprise) {
    if (!canUseExtraUsage) return null

    if (hasBillingAccess) {
      return '/usage-credits to finish what you\u2019re working on.'
    }

    return '/usage-credits to request more usage from your admin.'
  }

  if (serverHidesUpgrade) {
    if (canUseExtraUsage) {
      return '/usage-credits to finish what you\u2019re working on.'
    }
    return null
  }

  if (!canUseExtraUsage) {
    return '/upgrade to increase your usage limit.'
  }

  return '/upgrade or /usage-credits to finish what you\u2019re working on.'
}

type RateLimitMessageProps = {
  text: string
  /** Returns whether the options menu was opened. */
  onOpenRateLimitOptions?: () => boolean
}

export function RateLimitMessage({
  text,
  onOpenRateLimitOptions,
}: RateLimitMessageProps): React.ReactNode {
  const subscriptionType = getSubscriptionType()
  const rateLimitTier = getRateLimitTier()
  const isTeamOrEnterprise =
    subscriptionType === 'team' || subscriptionType === 'enterprise'
  const isMax20x =
    subscriptionType === 'max' && rateLimitTier === 'default_claude_max_20x'
  // Always show upsell when using /mock-limits command, otherwise show for subscribers
  const shouldShowUpsell = shouldProcessMockLimits() || isClaudeAISubscriber()

  // Check actual rate limit status - only auto-open if user is currently rate limited
  // AND we've verified this with the API (resetsAt is only set after API response).
  // This prevents false alerts when resuming sessions with old rate limit messages.
  const claudeAiLimits = useClaudeAiLimits()
  // The server lists the upgrade paths it offers; without 'upgrade_plan' the
  // /upgrade upsell is hidden.
  const upgradePaths = claudeAiLimits.upgradePaths
  const serverHidesUpgrade = useMemo(
    () => upgradePaths !== undefined && !upgradePaths.includes('upgrade_plan'),
    [upgradePaths],
  )
  // Without 'overage' the /usage-credits upsell is hidden.
  const serverHidesOverage = useMemo(
    () => upgradePaths !== undefined && !upgradePaths.includes('overage'),
    [upgradePaths],
  )

  const teamUpgradeBeacon = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_coral_beacon',
    false,
  )
  const upgradeHidden = isMaxUpsellHidden()
  const teamUpgradeEnabled =
    teamUpgradeBeacon &&
    !isTeamOrEnterprise &&
    !upgradeHidden &&
    !isEnvTruthy(process.env.DISABLE_UPGRADE_COMMAND)
  const isExtraUsageCommandEnabled = extraUsage.isEnabled()
  const hasBillingAccess = hasClaudeAiBillingAccess()
  // When the server lists upgrade paths, auto-open only if one of them is
  // available here: upgrade_plan (upgrade command not disabled, not
  // enterprise) or overage (with /usage-credits enabled).
  const serverOffersActionableOption =
    upgradePaths !== undefined &&
    ((upgradePaths.includes('upgrade_plan') &&
      !upgradeHidden &&
      !isEnvTruthy(process.env.DISABLE_UPGRADE_COMMAND) &&
      subscriptionType !== 'enterprise') ||
      (upgradePaths.includes('overage') && isExtraUsageCommandEnabled))
  const spendLimitNudgePath =
    getFeatureValue_CACHED_MAY_BE_STALE(SPEND_LIMIT_NUDGE_FLAG, false) &&
    !isTeamOrEnterprise &&
    claudeAiLimits.overageDisabledReason === 'org_level_disabled_until' &&
    hasBillingAccess &&
    isExtraUsageCommandEnabled
  const canSeeRateLimitOptionsUpsell =
    shouldShowUpsell &&
    (upgradePaths !== undefined
      ? serverOffersActionableOption || teamUpgradeEnabled
      : !isMax20x || teamUpgradeEnabled)

  // pending → opened (menu shown) or blocked (the open callback declined)
  const [interactiveMenuState, setInteractiveMenuState] = useState<
    'pending' | 'opened' | 'blocked'
  >('pending')

  const isCurrentlyRateLimited =
    claudeAiLimits.status === 'rejected' &&
    claudeAiLimits.resetsAt !== undefined &&
    !claudeAiLimits.isUsingOverage

  const shouldAutoOpenRateLimitOptionsMenu =
    canSeeRateLimitOptionsUpsell &&
    interactiveMenuState === 'pending' &&
    isCurrentlyRateLimited &&
    onOpenRateLimitOptions

  useEffect(() => {
    if (shouldAutoOpenRateLimitOptionsMenu) {
      setInteractiveMenuState(onOpenRateLimitOptions() ? 'opened' : 'blocked')
    }
  }, [shouldAutoOpenRateLimitOptionsMenu, onOpenRateLimitOptions])

  const upsell = useMemo(() => {
    const message = getUpsellMessage({
      shouldShowUpsell,
      isMax20x,
      isExtraUsageCommandEnabled,
      shouldAutoOpenRateLimitOptionsMenu: !!shouldAutoOpenRateLimitOptionsMenu,
      isTeamOrEnterprise,
      hasBillingAccess,
      serverHidesUpgrade: serverHidesUpgrade || upgradeHidden,
      serverHidesOverage,
      spendLimitNudgePath,
    })
    if (!message) return null
    return <Text dimColor>{message}</Text>
  }, [
    shouldShowUpsell,
    isMax20x,
    isTeamOrEnterprise,
    shouldAutoOpenRateLimitOptionsMenu,
    serverHidesUpgrade,
    upgradeHidden,
    serverHidesOverage,
    isExtraUsageCommandEnabled,
    hasBillingAccess,
    spendLimitNudgePath,
  ])

  // A message of a used up monthly spend limit says so instead of the API text
  const isSpendLimitReached = spendLimitNudgePath && isCurrentlyRateLimited
  const bodyText = isSpendLimitReached
    ? "You've hit your monthly spend limit."
    : text
  const textColor = isSpendLimitReached ? 'warning' : 'error'

  return (
    <MessageResponse>
      <Box flexDirection="column">
        <Text color={textColor}>{bodyText}</Text>
        {interactiveMenuState === 'opened' ? null : upsell}
      </Box>
    </MessageResponse>
  )
}
