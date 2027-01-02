import chalk from 'chalk'
import figures from 'figures'
import React, { useEffect, useMemo, useState } from 'react'
import { Dialog } from '../../components/design-system/Dialog.js'
import { LoadingState } from '../../components/design-system/LoadingState.js'
import { Box, Text } from '../../ink.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { logEvent } from '../../services/analytics/index.js'
import {
  type PrepaidBalance,
  updateSpendLimit,
} from '../../services/api/extraUsage.js'
import { fetchUtilization } from '../../services/api/usage.js'
import {
  type ClaudeAILimits,
  currentLimits,
  emitStatusChange,
} from '../../services/claudeAiLimits.js'
import { useClaudeAiLimits } from '../../services/claudeAiLimitsHook.js'
import { getMockExtraUsage } from '../../services/mockRateLimits.js'
import type { ToolUseContext } from '../../Tool.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { getRateLimitTier, getSubscriptionType } from '../../utils/auth.js'
import { formatMinorUnits } from '../../utils/currency.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { formatResetTime } from '../../utils/format.js'
import { isMaxUpsellHidden } from '../../utils/planUpsell.js'

// Amounts are in minor units of the balance's currency
const SPEND_LIMIT_STEP = 500
const MAX_SPEND_LIMIT = 10_000_000_000
// Where stepping starts from when there is no value yet
const SPEND_LIMIT_START = 4000

// Whether the dialog may offer a higher plan
function isUpgradeOfferAllowed(): boolean {
  return (
    !isMaxUpsellHidden() &&
    !isEnvTruthy(process.env.DISABLE_UPGRADE_COMMAND) &&
    getSubscriptionType() !== 'enterprise'
  )
}

/**
 * Whether an account stopped by the org's monthly spend limit, with a prepaid
 * balance left, is shown the spend limit dialog.
 */
export function shouldShowSpendLimitNudge(state: {
  overageDisabledReason: ClaudeAILimits['overageDisabledReason']
  balanceMinorUnits: number
}): boolean {
  return (
    state.overageDisabledReason === 'org_level_disabled_until' &&
    state.balanceMinorUnits > 0
  )
}

// The next multiple of the step above or below the value, not under the floor
function stepSpendLimit(
  value: number | null,
  direction: 1 | -1,
  floor: number | null = null,
): number {
  const from = value ?? SPEND_LIMIT_START
  const next =
    direction === 1
      ? Math.floor(from / SPEND_LIMIT_STEP + 1) * SPEND_LIMIT_STEP
      : Math.ceil(from / SPEND_LIMIT_STEP - 1) * SPEND_LIMIT_STEP
  return Math.min(MAX_SPEND_LIMIT, Math.max(floor ?? SPEND_LIMIT_STEP, next))
}

/**
 * /rate-limit-options when the org's monthly spend limit is used up: raise or
 * remove the limit, wait for the reset, or upgrade.
 */
export function SpendLimitNudge({
  balance,
  onDone,
  context,
}: {
  balance: PrepaidBalance
  onDone: LocalJSXCommandOnDone
  context: ToolUseContext & LocalJSXCommandContext
}): React.ReactNode {
  const [upgradeJSX, setUpgradeJSX] = useState<React.ReactNode>(null)
  const claudeAiLimits = useClaudeAiLimits()
  const subscriptionType = getSubscriptionType()
  const isMax20x =
    subscriptionType === 'max' &&
    getRateLimitTier() === 'default_claude_max_20x'
  const canUpgrade = !isMax20x && isUpgradeOfferAllowed()
  const currency = balance.currency!
  // The monthly limit in force and the one being edited; undefined until
  // fetched, null for no limit
  const [currentLimit, setCurrentLimit] = useState<number | null | undefined>(
    undefined,
  )
  const [editedLimit, setEditedLimit] = useState<number | null | undefined>(
    undefined,
  )
  const [isSaving, setIsSaving] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    const mock = getMockExtraUsage()
    if (mock) {
      setCurrentLimit(mock.spendLimitCents)
      setEditedLimit(mock.spendLimitCents)
      return
    }
    let cancelled = false
    fetchUtilization()
      .then(utilization => {
        if (cancelled) return
        const limit = utilization?.extra_usage?.monthly_limit ?? null
        const used = utilization?.extra_usage?.used_credits ?? 0
        const shown = limit === null ? null : Math.max(limit, used)
        setCurrentLimit(shown)
        setEditedLimit(shown)
      })
      .catch(() => {
        if (cancelled) return
        setCurrentLimit(null)
        setEditedLimit(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const resetTime = useMemo(() => {
    if (claudeAiLimits.resetsAt) {
      return formatResetTime(claudeAiLimits.resetsAt, true)
    }
    return undefined
  }, [claudeAiLimits.resetsAt])
  const isLimitLoaded = editedLimit !== undefined
  const limitLabel = !isLimitLoaded
    ? '…'
    : editedLimit === null
      ? 'Unlimited'
      : formatMinorUnits(editedLimit, currency, 'fit')

  const options = useMemo(() => {
    const items = [
      {
        id: 'adjust',
        label: `Adjust monthly spend limit: ${limitLabel}`,
        hint:
          currentLimit === null
            ? '← or → to set a limit'
            : '← or → to adjust · Del to remove limit',
      },
      {
        id: 'wait',
        label: 'Wait for limit to reset',
        hint: resetTime ? `Resets ${resetTime}` : '',
      },
    ]
    if (canUpgrade) {
      const plan = subscriptionType === 'max' ? 'Max 20x' : 'Max'
      items.push({
        id: 'upgrade',
        label: `Upgrade to ${plan} for higher session limits every month`,
        hint: '',
      })
    }
    return items
  }, [limitLabel, resetTime, canUpgrade, subscriptionType, currentLimit])

  function handleCancel(): void {
    logEvent('tengu_spend_limit_nudge_cancel', {})
    onDone(undefined, { display: 'skip' })
  }

  async function handleSave(): Promise<void> {
    if (!isLimitLoaded || isSaving) return
    if (editedLimit === currentLimit) {
      setMessage(
        currentLimit === null
          ? 'Press ← or → to set a limit.'
          : 'Press → to raise the limit, or Del to remove it.',
      )
      return
    }
    setIsSaving(true)
    const newLimit = editedLimit ?? null
    const result = await updateSpendLimit(newLimit, currency)
    if (!result.ok) {
      setIsSaving(false)
      setMessage('Could not update your spend limit. Press Enter to retry.')
      return
    }
    // A reset time still ahead (or unreadable) means the org stays blocked
    const disabledUntil =
      result.disabledUntil != null ? new Date(result.disabledUntil) : null
    const isStillBlocked =
      disabledUntil != null &&
      (Number.isNaN(disabledUntil.getTime()) || disabledUntil > new Date())
    logEvent('tengu_spend_limit_nudge_save', {
      removed: newLimit === null,
      reblocked: isStillBlocked,
    })
    if (isStillBlocked) {
      setIsSaving(false)
      const floor =
        result.usedCredits !== null
          ? Math.max(currentLimit ?? 0, result.usedCredits)
          : currentLimit
      setCurrentLimit(floor ?? null)
      setEditedLimit(value =>
        floor !== null && floor !== undefined && value !== null
          ? Math.max(value ?? 0, floor)
          : value,
      )
      setMessage(
        result.usedCredits !== null
          ? `You've already used ${formatMinorUnits(result.usedCredits, currency, 'fit')} this month — set your limit above that.`
          : 'Your current spend is still over the new limit. Raise it higher or remove it.',
      )
      return
    }
    setMessage(null)
    const limits = { ...currentLimits, isUsingOverage: true }
    delete limits.overageDisabledReason
    if (limits.status === 'rejected') limits.status = 'allowed'
    emitStatusChange(limits)
    if (newLimit === null) {
      onDone(chalk.green('Removed monthly spend limit'))
    } else {
      onDone(
        chalk.green(
          `Increased monthly spend limit to ${formatMinorUnits(newLimit, currency, 'fit')}`,
        ),
      )
    }
  }

  function handleSelect(id: string): void {
    if (id === 'adjust') {
      void handleSave()
    } else if (id === 'wait') {
      logEvent('tengu_spend_limit_nudge_wait', {})
      onDone(undefined, { display: 'skip' })
    } else if (id === 'upgrade') {
      logEvent('tengu_spend_limit_nudge_upgrade', {})
      void import('../upgrade/upgrade.js')
        .then(({ call }) => call(onDone, context))
        .then(jsx => {
          if (jsx) setUpgradeJSX(jsx)
        })
    }
  }

  function handleKeyDown(e: KeyboardEvent): void {
    if (isSaving) return
    if (e.key === 'up') {
      e.preventDefault()
      setMessage(null)
      setSelectedIndex(index => Math.max(0, index - 1))
      return
    }
    if (e.key === 'down') {
      e.preventDefault()
      setMessage(null)
      setSelectedIndex(index => Math.min(options.length - 1, index + 1))
      return
    }
    if (e.key === 'return') {
      e.preventDefault()
      const option = options[selectedIndex]
      if (option) handleSelect(option.id)
      return
    }
    if (options[selectedIndex]?.id !== 'adjust' || !isLimitLoaded) return
    if (e.key === 'left') {
      e.preventDefault()
      setMessage(null)
      setEditedLimit(value =>
        stepSpendLimit(value ?? null, -1, currentLimit ?? null),
      )
    } else if (e.key === 'right') {
      e.preventDefault()
      setMessage(null)
      setEditedLimit(value =>
        stepSpendLimit(value ?? null, 1, currentLimit ?? null),
      )
    } else if (e.key === 'delete' || e.key === 'backspace') {
      e.preventDefault()
      setMessage(null)
      setEditedLimit(null)
    }
  }

  if (upgradeJSX) return upgradeJSX

  return (
    <Dialog
      title="What do you want to do?"
      titleEnd={`Usage credit balance: ${formatMinorUnits(balance.amount, currency)}`}
      onCancel={handleCancel}
      isCancelActive={!isSaving}
      color="suggestion"
    >
      <Box
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        <Box flexDirection="column">
          {options.map((option, index) => {
            const isSelected = index === selectedIndex
            return (
              <Box key={option.id} justifyContent="space-between" gap={2}>
                <Text color={isSelected ? 'suggestion' : undefined}>
                  {isSelected ? figures.pointer : ' '} {option.label}
                </Text>
                {option.hint ? (
                  <Text dimColor wrap="truncate-end">
                    {option.hint}
                  </Text>
                ) : null}
              </Box>
            )
          })}
        </Box>
        {isSaving ? (
          <LoadingState message="Updating spend limit…" />
        ) : message ? (
          <Box>
            <Text color="error">{message}</Text>
          </Box>
        ) : null}
      </Box>
    </Dialog>
  )
}
