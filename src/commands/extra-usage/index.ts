import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { getMockExtraUsage } from '../../services/mockRateLimits.js'
import { isOverageProvisioningAllowed } from '../../utils/auth.js'
import { isEnvTruthy } from '../../utils/envUtils.js'

export function isExtraUsageAllowed(): boolean {
  if (isEnvTruthy(process.env.DISABLE_EXTRA_USAGE_COMMAND)) {
    return false
  }
  if (getMockExtraUsage() !== null) {
    return true
  }
  return isOverageProvisioningAllowed()
}

export const extraUsage = {
  type: 'local-jsx',
  name: 'usage-credits',
  description: 'Configure usage credits to keep working when you hit a limit',
  isEnabled: () => isExtraUsageAllowed() && !getIsNonInteractiveSession(),
  requires: { ink: true },
  load: () => import('./extra-usage.js'),
} satisfies Command

export const extraUsageNonInteractive = {
  type: 'local',
  name: 'usage-credits',
  supportsNonInteractive: true,
  description: 'Configure usage credits to keep working when you hit a limit',
  isEnabled: () => isExtraUsageAllowed() && getIsNonInteractiveSession(),
  get isHidden() {
    return !getIsNonInteractiveSession()
  },
  load: () => import('./extra-usage-noninteractive.js'),
} satisfies Command

export const extraUsageAlias = {
  type: 'local-jsx',
  name: 'extra-usage',
  description: 'Renamed to /usage-credits',
  isHidden: true,
  isEnabled: () => isExtraUsageAllowed() && !getIsNonInteractiveSession(),
  requires: { ink: true },
  load: () => import('./usage-credits-alias.js'),
} satisfies Command

export const extraUsageAliasNonInteractive = {
  type: 'local',
  name: 'extra-usage',
  supportsNonInteractive: true,
  description: 'Renamed to /usage-credits',
  isHidden: true,
  isEnabled: () => isExtraUsageAllowed() && getIsNonInteractiveSession(),
  load: () =>
    import('./usage-credits-alias.js').then(module => ({
      call: module.callNonInteractive,
    })),
} satisfies Command
