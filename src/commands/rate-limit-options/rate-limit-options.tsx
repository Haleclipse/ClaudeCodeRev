import React, { useEffect, useMemo, useState } from 'react'
import type {
  CommandResultDisplay,
  LocalJSXCommandContext,
} from '../../commands.js'
import {
  type OptionWithDescription,
  Select,
} from '../../components/CustomSelect/select.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { SPEND_LIMIT_NUDGE_FLAG } from '../../constants/spendLimitNudge.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { logEvent } from '../../services/analytics/index.js'
import {
  fetchPrepaidBalance,
  type PrepaidBalance,
} from '../../services/api/extraUsage.js'
import { useClaudeAiLimits } from '../../services/claudeAiLimitsHook.js'
import type { ToolUseContext } from '../../Tool.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  getOauthAccountInfo,
  getRateLimitTier,
  getSubscriptionType,
} from '../../utils/auth.js'
import { hasClaudeAiBillingAccess } from '../../utils/billing.js'
import { openBrowser } from '../../utils/browser.js'
import { call as extraUsageCall } from '../extra-usage/extra-usage.js'
import { extraUsage } from '../extra-usage/index.js'
import upgrade from '../upgrade/index.js'
import { call as upgradeCall } from '../upgrade/upgrade.js'
import {
  shouldShowSpendLimitNudge,
  SpendLimitNudge,
} from './SpendLimitNudge.js'

type RateLimitOptionsMenuOptionType =
  | 'upgrade'
  | 'team'
  | 'extra-usage'
  | 'cancel'

const TEAM_UPGRADE_URL = 'https://claude.ai/create/team'

type RateLimitOptionsMenuProps = {
  onDone: (
    result?: string,
    options?:
      | {
          display?: CommandResultDisplay | undefined
        }
      | undefined,
  ) => void
  context: ToolUseContext & LocalJSXCommandContext
}

function RateLimitOptionsMenu({
  onDone,
  context,
}: RateLimitOptionsMenuProps): React.ReactNode {
  const [subCommandJSX, setSubCommandJSX] = useState<React.ReactNode>(null)
  const claudeAiLimits = useClaudeAiLimits()
  const subscriptionType = getSubscriptionType()
  const rateLimitTier = getRateLimitTier()
  const hasExtraUsageEnabled =
    getOauthAccountInfo()?.hasExtraUsageEnabled === true
  const isUsageBased = getOauthAccountInfo()?.billingType === 'usage_based'
  const isMax = subscriptionType === 'max'
  const isMax20x = isMax && rateLimitTier === 'default_claude_max_20x'
  const isTeamOrEnterprise =
    subscriptionType === 'team' || subscriptionType === 'enterprise'
  const buyFirst = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_jade_anvil_4',
    false,
  )
  const teamUpgradeEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_coral_beacon',
    false,
  )
  // Upgrade paths the server offers (rate-limit response header); when
  // present they decide which actions are shown.
  const upgradePaths = claudeAiLimits.upgradePaths
  // The org's monthly spend limit is used up and this account can manage it:
  // with a prepaid balance left, the menu gives way to the spend limit dialog
  const spendLimitNudgeEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    SPEND_LIMIT_NUDGE_FLAG,
    false,
  )
  const showSpendLimitNudge =
    spendLimitNudgeEnabled &&
    !isTeamOrEnterprise &&
    claudeAiLimits.overageDisabledReason === 'org_level_disabled_until' &&
    hasClaudeAiBillingAccess() &&
    extraUsage.isEnabled()
  const [nudgeBalance, setNudgeBalance] = useState<PrepaidBalance | null>(
    null,
  )
  // The disable comment keeps React Compiler from memoizing this component
  useEffect(() => {
    if (!showSpendLimitNudge) return
    let cancelled = false
    fetchPrepaidBalance()
      .then(balance => {
        if (cancelled || !balance) return
        if (
          shouldShowSpendLimitNudge({
            overageDisabledReason: claudeAiLimits.overageDisabledReason,
            balanceMinorUnits: balance.amount,
          })
        ) {
          setNudgeBalance(balance)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showSpendLimitNudge])

  const options = useMemo<
    OptionWithDescription<RateLimitOptionsMenuOptionType>[]
  >(() => {
    const actionOptions: OptionWithDescription<RateLimitOptionsMenuOptionType>[] =
      []
    const serverDriven = upgradePaths !== undefined

    const extraUsageEnabled = extraUsage.isEnabled()
    if (extraUsageEnabled) {
      const hasBillingAccess = hasClaudeAiBillingAccess()
      const needsToRequestFromAdmin = isTeamOrEnterprise && !hasBillingAccess
      let showExtraUsage: boolean
      if (serverDriven) {
        showExtraUsage = upgradePaths.includes('overage')
      } else {
        // Org spend cap depleted - non-admins can't request more since there's nothing to allocate
        // - out_of_credits: wallet empty
        // - org_level_disabled_until: org spend cap hit for the month
        // - org_service_level_disabled: the service is disabled for the org
        const isOrgSpendCapDepleted =
          claudeAiLimits.overageDisabledReason === 'out_of_credits' ||
          claudeAiLimits.overageDisabledReason === 'org_level_disabled_until' ||
          claudeAiLimits.overageDisabledReason === 'org_service_level_disabled'
        // Hide for non-admin Team/Enterprise users when org spend cap is depleted
        showExtraUsage = !(needsToRequestFromAdmin && isOrgSpendCapDepleted)
      }

      if (showExtraUsage) {
        const isOverageState =
          claudeAiLimits.overageStatus === 'rejected' ||
          claudeAiLimits.overageStatus === 'allowed_warning'

        const usageName = isUsageBased ? 'usage' : 'usage credits'
        let label: string
        if (needsToRequestFromAdmin) {
          label = isOverageState ? 'Request more' : `Request ${usageName}`
        } else {
          label = hasExtraUsageEnabled
            ? `Add funds to continue with ${usageName}`
            : `Switch to ${usageName}`
        }

        actionOptions.push({
          label,
          value: 'extra-usage',
        })
      }
    }

    if (
      serverDriven
        ? upgradePaths.includes('upgrade_plan') && upgrade.isEnabled()
        : !isMax20x && !isTeamOrEnterprise && upgrade.isEnabled()
    ) {
      actionOptions.push({
        label: 'Upgrade your plan',
        value: 'upgrade',
      })
    }

    if (teamUpgradeEnabled && !isTeamOrEnterprise && upgrade.isEnabled()) {
      actionOptions.push({
        label: isMax20x ? 'Switch to Team plan' : 'Upgrade to Team plan',
        value: 'team',
      })
    }

    const cancelOption: OptionWithDescription<RateLimitOptionsMenuOptionType> =
      {
        label: isUsageBased ? 'Stop' : 'Stop and wait for limit to reset',
        value: 'cancel',
      }

    if (buyFirst) {
      return [...actionOptions, cancelOption]
    }
    return [cancelOption, ...actionOptions]
  }, [
    buyFirst,
    teamUpgradeEnabled,
    upgradePaths,
    isMax20x,
    isTeamOrEnterprise,
    hasExtraUsageEnabled,
    isUsageBased,
    claudeAiLimits.overageStatus,
    claudeAiLimits.overageDisabledReason,
  ])

  function handleCancel(): void {
    logEvent('tengu_rate_limit_options_menu_cancel', {})
    onDone(undefined, { display: 'skip' })
  }

  function handleSelect(value: RateLimitOptionsMenuOptionType): void {
    if (value === 'upgrade') {
      logEvent('tengu_rate_limit_options_menu_select_upgrade', {})
      void upgradeCall(onDone, context).then(jsx => {
        if (jsx) {
          setSubCommandJSX(jsx)
        }
      })
    } else if (value === 'team') {
      logEvent('tengu_rate_limit_options_menu_select_team', {})
      void openBrowser(TEAM_UPGRADE_URL).then(opened => {
        onDone(
          opened
            ? `Opening ${TEAM_UPGRADE_URL} in your browser. Run /login after upgrading to use your new plan.`
            : `Could not open a browser. Visit ${TEAM_UPGRADE_URL} to upgrade, then run /login.`,
        )
      })
    } else if (value === 'extra-usage') {
      logEvent('tengu_rate_limit_options_menu_select_extra_usage', {})
      void extraUsageCall(onDone, context).then(jsx => {
        if (jsx) {
          setSubCommandJSX(jsx)
        }
      })
    } else if (value === 'cancel') {
      handleCancel()
    }
  }

  if (subCommandJSX) {
    return subCommandJSX
  }

  if (nudgeBalance) {
    return (
      <SpendLimitNudge
        balance={nudgeBalance}
        onDone={onDone}
        context={context}
      />
    )
  }

  return (
    <Dialog
      title="What do you want to do?"
      onCancel={handleCancel}
      color="suggestion"
    >
      <Select<RateLimitOptionsMenuOptionType>
        options={options}
        onChange={handleSelect}
        visibleOptionCount={options.length}
      />
    </Dialog>
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
): Promise<React.ReactNode> {
  return <RateLimitOptionsMenu onDone={onDone} context={context} />
}
