import React from 'react'
import type { LocalJSXCommandContext } from '../../commands.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { getMockExtraUsage } from '../../services/mockRateLimits.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  getSubscriptionType,
  isOverageProvisioningAllowed,
} from '../../utils/auth.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { Login } from '../login/login.js'
import { markExtraUsageVisited, runExtraUsage } from './extra-usage-core.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const ExtraUsageDialog = (
  require('./ExtraUsageDialog.js') as typeof import('./ExtraUsageDialog.js')
).ExtraUsageDialog
/* eslint-enable @typescript-eslint/no-require-imports */

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
): Promise<React.ReactNode | null> {
  if (ExtraUsageDialog) {
    const subscriptionType = getSubscriptionType()
    const isProOrMax = subscriptionType === 'pro' || subscriptionType === 'max'
    const hasMockData = getMockExtraUsage() !== null
    const isInlineEnabled =
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_ember_latch', false) ||
      hasMockData
    if (
      (hasMockData ||
        (isProOrMax &&
          isOverageProvisioningAllowed() &&
          !isEssentialTrafficOnly())) &&
      isInlineEnabled
    ) {
      markExtraUsageVisited()
      return <ExtraUsageDialog onDone={onDone} />
    }
  }

  const result = await runExtraUsage()

  if (result.type === 'message') {
    onDone(result.value)
    return null
  }

  return (
    <Login
      startingMessage={
        'Starting new login following /extra-usage. Exit with Ctrl-C to use existing account.'
      }
      onDone={success => {
        context.onChangeAPIKey()
        onDone(success ? 'Login successful' : 'Login interrupted')
      }}
    />
  )
}
