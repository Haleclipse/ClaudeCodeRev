/**
 * Centralized rate limit message generation
 * Single source of truth for all rate limit-related messages
 */

import {
  getOauthAccountInfo,
  getSubscriptionType,
  isOverageProvisioningAllowed,
} from '../utils/auth.js'
import { hasClaudeAiBillingAccess } from '../utils/billing.js'
import {
  type EffortValue,
  getDisplayedEffortLevel,
  modelSupportsEffort,
} from '../utils/effort.js'
import { formatResetTime } from '../utils/format.js'
import { isMaxUpsellHidden } from '../utils/planUpsell.js'
// Side-effect import; no visible usage.
import '../services/analytics/growthbook.js'
import type { ClaudeAILimits } from './claudeAiLimits.js'

const FEEDBACK_CHANNEL_ANT = '#briarpatch-cc'

/**
 * All possible rate limit error message prefixes
 * Export this to avoid fragile string matching in UI components
 */
export const RATE_LIMIT_ERROR_PREFIXES = [
  "You've hit your",
  "You've used",
  "You're now using usage credits",
  "You're close to",
  "You're out of usage credits",
  'Your org is out of usage · add funds to continue',
  'Your org is out of usage · contact your admin',
  "You're now using your usage allocation",
  'Now using your usage allocation',
  'Now using usage credits',
  "Your seat type doesn't include usage credits",
  "Your seat type doesn't include usage",
  'This service is disabled for your org',
  'Your usage allocation has been disabled by your admin',
  "Your group's usage limit is set to $0",
  "You're now using extra usage",
  "You're out of extra usage",
  'Now using extra usage',
  "Your seat type doesn't include extra usage",
] as const

function isUsageBasedBilling(): boolean {
  return getOauthAccountInfo()?.billingType === 'usage_based'
}

/**
 * Check if a message is a rate limit error
 */
export function isRateLimitErrorMessage(text: string): boolean {
  return RATE_LIMIT_ERROR_PREFIXES.some(prefix => text.startsWith(prefix))
}

export type RateLimitMessage = {
  message: string
  severity: 'error' | 'warning'
}

/**
 * Get the appropriate rate limit message based on limit state
 * Returns null if no message should be shown
 */
export function getRateLimitMessage(
  limits: ClaudeAILimits,
  model: string,
): RateLimitMessage | null {
  // Check overage scenarios first (when subscription is rejected but overage is available)
  // getUsingOverageText is rendered separately from warning.
  if (limits.isUsingOverage) {
    // Show warning if approaching overage spending limit
    if (limits.overageStatus === 'allowed_warning') {
      return {
        message: `You're close to your ${isUsageBasedBilling() ? 'usage limit' : 'usage credit limit'}`,
        severity: 'warning',
      }
    }
    return null
  }

  // ERROR STATES - when limits are rejected
  if (limits.status === 'rejected') {
    return { message: getLimitReachedText(limits, model), severity: 'error' }
  }

  // WARNING STATES - when approaching limits with early warning
  if (limits.status === 'allowed_warning') {
    // Only show warnings when utilization is above threshold (70%)
    // This prevents false warnings after week reset when API may send
    // allowed_warning with stale data at low usage levels
    const WARNING_THRESHOLD = 0.7
    if (
      limits.utilization !== undefined &&
      limits.utilization < WARNING_THRESHOLD
    ) {
      return null
    }

    // Don't warn non-billing Team/Enterprise users about approaching plan limits
    // if overages are enabled - they'll seamlessly roll into overage
    const subscriptionType = getSubscriptionType()
    const isTeamOrEnterprise =
      subscriptionType === 'team' || subscriptionType === 'enterprise'
    const hasExtraUsageEnabled =
      getOauthAccountInfo()?.hasExtraUsageEnabled === true

    if (
      isTeamOrEnterprise &&
      hasExtraUsageEnabled &&
      !hasClaudeAiBillingAccess()
    ) {
      return null
    }

    const text = getEarlyWarningText(limits)
    if (text) {
      return { message: text, severity: 'warning' }
    }
  }

  // No message needed
  return null
}

/**
 * Get error message for API errors (used in errors.ts)
 * Returns the message string or null if no error message should be shown
 */
export function getRateLimitErrorMessage(
  limits: ClaudeAILimits,
  model: string,
): string | null {
  const message = getRateLimitMessage(limits, model)

  // Only return error messages, not warnings
  if (message && message.severity === 'error') {
    return message.message
  }

  return null
}

/**
 * Get warning message for UI footer
 * Returns the warning message string or null if no warning should be shown
 */
export function getRateLimitWarning(
  limits: ClaudeAILimits,
  model: string,
): string | null {
  const message = getRateLimitMessage(limits, model)

  // Only return warnings for the footer - errors are shown in AssistantTextMessages
  if (message && message.severity === 'warning') {
    return message.message
  }

  // Don't show errors in the footer
  return null
}

function getLimitReachedText(limits: ClaudeAILimits, model: string): string {
  const usageBased = isUsageBasedBilling()
  const hasBillingAccess = hasClaudeAiBillingAccess()
  const contactAdminMessage = hasBillingAccess
    ? ''
    : ' · contact your admin to increase it'
  const resetsAt = limits.resetsAt
  const resetTime = resetsAt ? formatResetTime(resetsAt, true) : undefined
  const overageResetTime = limits.overageResetsAt
    ? formatResetTime(limits.overageResetsAt, true)
    : undefined
  const resetMessage = resetTime ? ` · resets ${resetTime}` : ''
  const windowLimitText = getWindowLimitReachedText(limits, resetMessage, model)

  // Outside usage-based billing a time window limit is named, rather than why
  // overage is unavailable
  if (!usageBased && limits.overageDisabledReason && windowLimitText) {
    return windowLimitText
  }

  // if BOTH subscription (checked before this method) and overage are exhausted
  if (limits.overageStatus === 'rejected') {
    // Show the earliest reset time to indicate when user can resume
    let overageResetMessage = ''
    if (resetsAt && limits.overageResetsAt) {
      // Both timestamps present - use the earlier one
      if (resetsAt < limits.overageResetsAt) {
        overageResetMessage = ` · resets ${resetTime}`
      } else {
        overageResetMessage = ` · resets ${overageResetTime}`
      }
    } else if (resetTime) {
      overageResetMessage = ` · resets ${resetTime}`
    } else if (overageResetTime) {
      overageResetMessage = ` · resets ${overageResetTime}`
    }

    if (limits.overageDisabledReason === 'out_of_credits') {
      if (usageBased) {
        return hasBillingAccess
          ? 'Your org is out of usage · add funds to continue'
          : 'Your org is out of usage · contact your admin'
      }
      return `You're out of usage credits${overageResetMessage}`
    }

    if (limits.overageDisabledReason === 'org_level_disabled_until') {
      const monthlyResetMessage = overageResetTime
        ? ` · resets ${overageResetTime}`
        : ''
      return formatLimitReachedText(
        "org's monthly usage limit",
        monthlyResetMessage,
        model,
      )
    }

    if (
      limits.overageDisabledReason === 'seat_tier_level_disabled' ||
      limits.overageDisabledReason === 'seat_tier_zero_credit_limit'
    ) {
      return `Your seat type doesn't include ${usageBased ? 'usage' : 'usage credits'}`
    }

    if (limits.overageDisabledReason === 'org_service_level_disabled') {
      return 'This service is disabled for your org'
    }

    if (
      limits.overageDisabledReason === 'member_level_disabled' ||
      limits.overageDisabledReason === 'member_zero_credit_limit'
    ) {
      return 'Your usage allocation has been disabled by your admin'
    }

    if (limits.overageDisabledReason === 'group_zero_credit_limit') {
      return "Your group's usage limit is set to $0"
    }

    if (usageBased) {
      return formatLimitReachedText('usage limit', contactAdminMessage, model)
    }

    return formatLimitReachedText('limit', overageResetMessage, model)
  }

  if (windowLimitText) return windowLimitText

  if (usageBased) {
    return formatLimitReachedText('usage limit', contactAdminMessage, model)
  }

  return formatLimitReachedText('usage limit', resetMessage, model)
}

// The message of a limit of a time window, or null for other limit types
function getWindowLimitReachedText(
  limits: ClaudeAILimits,
  resetMessage: string,
  model: string,
): string | null {
  if (limits.rateLimitType === 'seven_day_sonnet') {
    const subscriptionType = getSubscriptionType()
    const isProOrEnterprise =
      subscriptionType === 'pro' || subscriptionType === 'enterprise'
    // For pro and enterprise, Sonnet limit is the same as weekly
    const limit = isProOrEnterprise ? 'weekly limit' : 'Sonnet limit'
    return formatLimitReachedText(limit, resetMessage, model)
  }

  if (limits.rateLimitType === 'seven_day_opus') {
    return formatLimitReachedText('Opus limit', resetMessage, model)
  }

  if (limits.rateLimitType === 'seven_day') {
    return formatLimitReachedText('weekly limit', resetMessage, model)
  }

  if (limits.rateLimitType === 'five_hour') {
    return formatLimitReachedText('session limit', resetMessage, model)
  }

  return null
}

function getEarlyWarningText(limits: ClaudeAILimits): string | null {
  let limitName: string | null = null
  switch (limits.rateLimitType) {
    case 'seven_day':
      limitName = 'weekly limit'
      break
    case 'five_hour':
      limitName = 'session limit'
      break
    case 'seven_day_opus':
      limitName = 'Opus limit'
      break
    case 'seven_day_sonnet':
      limitName = 'Sonnet limit'
      break
    case 'overage':
      limitName = isUsageBasedBilling() ? 'usage' : 'usage credits'
      break
    case undefined:
      return null
  }

  // utilization and resetsAt should be defined since early warning is calculated with them
  const used = limits.utilization
    ? Math.floor(limits.utilization * 100)
    : undefined
  // Usage-based accounts see no reset time for overage
  const hideResetTime =
    limits.rateLimitType === 'overage' && isUsageBasedBilling()
  const resetTime =
    limits.resetsAt && !hideResetTime
      ? formatResetTime(limits.resetsAt, true)
      : undefined

  // Get upsell command based on subscription type and limit type
  const upsell = getWarningUpsellText(limits.rateLimitType)

  if (used && resetTime) {
    const base = `You've used ${used}% of your ${limitName} · resets ${resetTime}`
    return upsell ? `${base} · ${upsell}` : base
  }

  if (used) {
    const base = `You've used ${used}% of your ${limitName}`
    return upsell ? `${base} · ${upsell}` : base
  }

  if (limits.rateLimitType === 'overage') {
    // For the "Approaching <x>" verbiage, "usage credit limit" makes more sense than "usage credits"
    limitName = isUsageBasedBilling() ? 'usage limit' : 'usage credit limit'
  }

  if (resetTime) {
    const base = `Approaching ${limitName} · resets ${resetTime}`
    return upsell ? `${base} · ${upsell}` : base
  }

  const base = `Approaching ${limitName}`
  return upsell ? `${base} · ${upsell}` : base
}

/**
 * Get the upsell command text for warning messages based on subscription and limit type.
 * Returns null if no upsell should be shown.
 * Only used for warnings because actual rate limit hits will see an interactive menu of options.
 */
function getWarningUpsellText(
  rateLimitType: ClaudeAILimits['rateLimitType'],
): string | null {
  const subscriptionType = getSubscriptionType()
  const hasExtraUsageEnabled =
    getOauthAccountInfo()?.hasExtraUsageEnabled === true

  // 5-hour session limit warning
  if (rateLimitType === 'five_hour') {
    // Teams/Enterprise with overages disabled: prompt to request usage credits
    // Only show if overage provisioning is allowed for this org type (e.g., not AWS marketplace)
    if (subscriptionType === 'team' || subscriptionType === 'enterprise') {
      if (!hasExtraUsageEnabled && isOverageProvisioningAllowed()) {
        return '/usage-credits to request more'
      }
      // Teams/Enterprise with overages enabled or unsupported billing type don't need upsell
      return null
    }

    // Pro/Max users: prompt to upgrade
    if (
      (subscriptionType === 'pro' || subscriptionType === 'max') &&
      !isMaxUpsellHidden()
    ) {
      return '/upgrade to keep using Claude Code'
    }
  }

  // Overage warning (approaching spending limit)
  if (rateLimitType === 'overage') {
    if (subscriptionType === 'team' || subscriptionType === 'enterprise') {
      if (!hasExtraUsageEnabled && isOverageProvisioningAllowed()) {
        return '/usage-credits to request more'
      }
    }
  }

  // Weekly limit warnings don't show upsell per spec
  return null
}

export type RateLimitLeverHint = {
  lever: 'model' | 'effort'
  text: string
}

/**
 * "Lever" suggestion appended to a Pro weekly-limit warning: switch Opus to
 * Sonnet, or lower a high/max effort.
 */
export function getRateLimitLeverHint(
  limits: ClaudeAILimits,
  model: string,
  effortValue: EffortValue | undefined,
): RateLimitLeverHint | null {
  if (getSubscriptionType() !== 'pro') return null
  if (limits.rateLimitType !== 'seven_day') return null
  if (model.includes('opus')) {
    return { lever: 'model', text: 'try /model sonnet · ~2× runway' }
  }
  if (!modelSupportsEffort(model)) return null
  const effort = getDisplayedEffortLevel(model, effortValue)
  if (effort === 'high' || effort === 'xhigh' || effort === 'max') {
    return { lever: 'effort', text: 'try /effort medium' }
  }
  return null
}

/**
 * Get notification text for overage mode transitions
 * Used for transient notifications when entering overage mode
 */
export function getUsingOverageText(limits: ClaudeAILimits): string {
  const resetTime = limits.resetsAt
    ? formatResetTime(limits.resetsAt, true)
    : ''

  let limitName = ''
  if (limits.rateLimitType === 'five_hour') {
    limitName = 'session limit'
  } else if (limits.rateLimitType === 'seven_day') {
    limitName = 'weekly limit'
  } else if (limits.rateLimitType === 'seven_day_opus') {
    limitName = 'Opus limit'
  } else if (limits.rateLimitType === 'seven_day_sonnet') {
    const subscriptionType = getSubscriptionType()
    const isProOrEnterprise =
      subscriptionType === 'pro' || subscriptionType === 'enterprise'
    // For pro and enterprise, Sonnet limit is the same as weekly
    limitName = isProOrEnterprise ? 'weekly limit' : 'Sonnet limit'
  }

  const usageBased = isUsageBasedBilling()
  const usageName = usageBased ? 'your usage allocation' : 'usage credits'
  if (!limitName) {
    return `Now using ${usageName}`
  }

  const resetMessage =
    resetTime && !usageBased ? ` · Your ${limitName} resets ${resetTime}` : ''
  return `You're now using ${usageName}${resetMessage}`
}

function formatLimitReachedText(
  limit: string,
  resetMessage: string,
  _model: string,
): string {
  // Enhanced messaging for Ant users
  if (process.env.USER_TYPE === 'ant') {
    return `You've hit your ${limit}${resetMessage}. If you have feedback about this limit, post in ${FEEDBACK_CHANNEL_ANT}. You can reset your limits with /reset-limits`
  }

  return `You've hit your ${limit}${resetMessage}`
}
