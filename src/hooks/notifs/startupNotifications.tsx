import * as React from 'react'
import { getChromeFlagOverride } from '../../bootstrap/state.js'
import type { Notification } from '../../context/notifications.js'
import { Text } from '../../ink.js'
import { logEvent } from '../../services/analytics/index.js'
import { getOauthProfileFromApiKey } from '../../services/oauth/getOauthProfile.js'
import { isClaudeAISubscriber } from '../../utils/auth.js'
import { isInBundledMode } from '../../utils/bundledMode.js'
import {
  isChromeExtensionInstalled,
  shouldEnableClaudeInChrome,
} from '../../utils/claudeInChrome/setup.js'
import { getGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { getCurrentInstallationType } from '../../utils/doctorDiagnostic.js'
import { isEnvTruthy, isRunningOnHomespace } from '../../utils/envUtils.js'
import { checkInstall } from '../../utils/nativeInstaller/index.js'
import { checkAndInstallOfficialMarketplace } from '../../utils/plugins/officialMarketplaceStartupCheck.js'
// planUpsell stays after plugins/: import order is module init order.
import { isMaxUpsellHidden, isProUpsellHidden } from '../../utils/planUpsell.js'

type Result = Notification | Notification[] | null

export type StartupNotification = {
  /** Also the key of the impression count in `seenNotifications`. */
  id: string
  /** Stop showing once it has been shown on this many launches. Unlimited when unset. */
  maxImpressions?: number
  onShown?: () => void
  /** Return null to skip, a Notification to fire one, or an array for several. */
  compute: () => Result | Promise<Result>
}

// Gated notification slot; always null
const gatedStartupNotification: StartupNotification | null = null

/** Notifications checked once per launch by useStartupNotifications. */
export const STARTUP_NOTIFICATIONS: readonly StartupNotification[] = [
  {
    id: 'npm-deprecation',
    compute: async () => {
      if (
        isInBundledMode() ||
        isEnvTruthy(process.env.DISABLE_INSTALLATION_CHECKS)
      ) {
        return null
      }
      const installationType = await getCurrentInstallationType()
      if (installationType === 'development') return null
      return {
        timeoutMs: 15000,
        key: 'npm-deprecation-warning',
        text: 'Claude Code has switched from npm to native installer. Run `claude install` or see https://docs.anthropic.com/en/docs/claude-code/getting-started for more options.',
        color: 'warning',
        priority: 'high',
      }
    },
  },
  // Official marketplace auto-installation: notifications for success/failure
  {
    id: 'official-marketplace',
    compute: async () => {
      const result = await checkAndInstallOfficialMarketplace()
      const notifs: Notification[] = []

      // Check for config save failure first - this is critical
      if (result.configSaveFailed) {
        logForDebugging('Showing marketplace config save failure notification')
        notifs.push({
          key: 'marketplace-config-save-failed',
          jsx: (
            <Text color="error">
              Failed to save marketplace retry info · Check ~/.claude.json
              permissions
            </Text>
          ),
          priority: 'immediate',
          timeoutMs: 10000,
        })
      }

      if (result.installed) {
        logForDebugging('Showing marketplace installation success notification')
        notifs.push({
          key: 'marketplace-installed',
          jsx: (
            <Text color="success">
              ✓ Anthropic marketplace installed · /plugin to see available
              plugins
            </Text>
          ),
          priority: 'immediate',
          timeoutMs: 7000,
        })
      } else if (result.skipped && result.reason === 'unknown') {
        logForDebugging('Showing marketplace installation failure notification')
        notifs.push({
          key: 'marketplace-install-failed',
          jsx: (
            <Text color="warning">
              Failed to install Anthropic marketplace · Will retry on next
              startup
            </Text>
          ),
          priority: 'immediate',
          timeoutMs: 8000,
        })
      }
      // Don't show notifications for:
      // - already_installed (user already has it)
      // - policy_blocked (enterprise policy, don't nag)
      // - already_attempted (handled by retry logic now)
      // - git_unavailable (marketplace is a nice-to-have; if git is missing
      //   or is a non-functional macOS xcrun shim, retry silently on backoff
      //   rather than nagging — the user will sort git out for other reasons)
      return notifs
    },
  },
  ...(gatedStartupNotification ? [gatedStartupNotification] : []),
  {
    id: 'install-messages',
    compute: async () => {
      const messages = await checkInstall()
      return messages.map((message, index) => {
        let priority: 'low' | 'medium' | 'high' | 'immediate' = 'low'
        if (message.type === 'error' || message.userActionRequired) {
          priority = 'high'
        } else if (message.type === 'path' || message.type === 'alias') {
          priority = 'medium'
        }
        return {
          key: `install-message-${index}-${message.type}`,
          text: message.message,
          priority,
          color: message.type === 'error' ? 'error' : 'warning',
        }
      })
    },
  },
  {
    id: 'chrome-extension',
    compute: async () => {
      const chromeFlag = getChromeFlagOverride()
      if (!shouldEnableClaudeInChrome(chromeFlag)) return null

      // Claude in Chrome is only supported for claude.ai subscribers (unless user is ant)
      if ("external" !== 'ant' && !isClaudeAISubscriber()) {
        return {
          key: 'chrome-requires-subscription',
          jsx: (
            <Text color="error">
              Claude in Chrome requires a claude.ai subscription
            </Text>
          ),
          priority: 'immediate',
          timeoutMs: 5000,
        }
      }

      // Skip notification on Homespace since Chrome setup requires different steps (see go/hsproxy)
      if (!isRunningOnHomespace()) {
        if (!(await isChromeExtensionInstalled())) {
          return {
            key: 'chrome-extension-not-detected',
            jsx: (
              <Text color="warning">
                Chrome extension not detected · https://claude.ai/chrome to
                install
              </Text>
            ),
            // TODO(hackyon): Lower the priority if the claude-in-chrome integration is no longer opt-in
            priority: 'immediate',
            timeoutMs: 3000,
          }
        }
      }
      if (chromeFlag === undefined) {
        // Show low priority notification only when Chrome is enabled by default
        // (not explicitly enabled with --chrome or disabled with --no-chrome)
        return {
          key: 'claude-in-chrome-default-enabled',
          text: `Claude in Chrome enabled · /chrome`,
          priority: 'low',
        }
      }
      return null
    },
  },
  // Shows a one-time notification right after a model migration writes its
  // timestamp to config. Each migration reads its own timestamp field(s).
  {
    id: 'model-migration',
    compute: () => {
      const config = getGlobalConfig()
      const notifs: Notification[] = []
      // Sonnet 4.5 → 4.6 (pro/max/team premium)
      if (recent(config.sonnet45To46MigrationTimestamp)) {
        notifs.push({
          key: 'sonnet-46-update',
          text: 'Model updated to Sonnet 4.6',
          color: 'suggestion',
          priority: 'high',
          timeoutMs: 3000,
        })
      }
      // Opus Pro → default, or pinned 4.0/4.1 → opus alias. Both land on the
      // current Opus default (4.7 for 1P).
      const isLegacyRemap = Boolean(config.legacyOpusMigrationTimestamp)
      const ts =
        config.legacyOpusMigrationTimestamp ?? config.opusProMigrationTimestamp
      if (recent(ts)) {
        notifs.push({
          key: 'opus-pro-update',
          text: isLegacyRemap
            ? 'Model updated to Opus 4.7 · Set CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP=1 to opt out'
            : 'Model updated to Opus 4.7',
          color: 'suggestion',
          priority: 'high',
          timeoutMs: isLegacyRemap ? 8000 : 3000,
        })
      }
      return notifs.length > 0 ? notifs : null
    },
  },
  // Users with a subscription on Console who aren't logged into it
  {
    id: 'subscription-switch',
    maxImpressions: 3,
    onShown: () => logEvent('tengu_switch_to_subscription_notice_shown', {}),
    compute: async () => {
      const subscriptionType = await getExistingClaudeSubscription()
      if (subscriptionType === null) return null

      return {
        key: 'switch-to-subscription',
        jsx: (
          <Text color="suggestion">
            Use your existing Claude {subscriptionType} plan with Claude Code
            <Text color="text" dimColor>
              {' '}
              · /login to activate
            </Text>
          </Text>
        ),
        priority: 'low',
      }
    },
  },
]

// Model migration notifications are only shown if the migration wrote its
// timestamp to config within the last 3s (i.e. this launch).
function recent(ts: number | undefined): boolean {
  return ts !== undefined && Date.now() - ts < 3000
}

/**
 * Checks if the user has a subscription but is not currently logged into it.
 * This helps inform users they should run /login to access their subscription.
 */
async function getExistingClaudeSubscription(): Promise<'Max' | 'Pro' | null> {
  // If already using subscription auth, there is nothing to switch to
  if (isClaudeAISubscriber()) {
    return null
  }
  const profile = await getOauthProfileFromApiKey()
  if (!profile) {
    return null
  }

  if (profile.account.has_claude_max && !isMaxUpsellHidden()) {
    return 'Max'
  }

  if (profile.account.has_claude_pro && !isProUpsellHidden()) {
    return 'Pro'
  }

  return null
}
