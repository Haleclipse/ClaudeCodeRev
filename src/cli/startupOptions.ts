/**
 * Startup options resolved from the command line, the environment and settings.
 * The permission mode resolver also reads cached GrowthBook values and can
 * log an event; the fallback model resolver reads the default main loop model
 * when given `default`.
 */

import { feature } from 'bun:bundle'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
// Side-effect import; no visible usage.
import '../constants/betas.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
// Side-effect import; no visible usage.
import '../utils/betas.js'
import { logForDebugging } from '../utils/debug.js'
import {
  type EffortValue,
  parseEffortValue,
  toPersistableEffort,
} from '../utils/effort.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import {
  getDefaultMainLoopModel,
  parseUserSpecifiedModel,
} from '../utils/model/model.js'
import { isModelAllowed } from '../utils/model/modelAllowlist.js'
import {
  type PermissionMode,
  permissionModeFromString,
} from '../utils/permissions/PermissionMode.js'
// Side-effect import; no visible usage.
import '../utils/settings/constants.js'
import { getPolicyHelperAppendSystemPrompt } from '../utils/settings/policyHelper.js'
import { getSettingsForSource } from '../utils/settings/settings.js'
import type { SettingsJson } from '../utils/settings/types.js'

const NO_CACHED_AUTO_MODE_CONFIG: unique symbol = Symbol(
  'no-cached-auto-mode-config',
)

export function resolveEffortOption(input: {
  cli: { effort: unknown }
  env: NodeJS.ProcessEnv
  settings: SettingsJson
}): EffortValue | undefined {
  const parsed = parseEffortValue(input.cli.effort)
  if (parsed !== undefined) return parsed
  // toPersistableEffort filters 'max' for non-ants on read, so a manually
  // edited settings.json doesn't leak session-scoped max into a fresh session.
  return toPersistableEffort(input.settings.effortLevel)
}

// The cached auto mode config says disabled
function isAutoModeDisabledCached(): boolean {
  const config = getFeatureValue_CACHED_MAY_BE_STALE<
    { enabled?: string } | typeof NO_CACHED_AUTO_MODE_CONFIG
  >('tengu_auto_mode_config', NO_CACHED_AUTO_MODE_CONFIG)
  return (
    config !== NO_CACHED_AUTO_MODE_CONFIG &&
    (config as { enabled?: string })?.enabled === 'disabled'
  )
}

/**
 * The permission mode to start in, with a notification when a requested mode
 * was not granted.
 */
export function resolvePermissionModeOption(input: {
  cli: {
    permissionMode: string | undefined
    dangerouslySkipPermissions: boolean | undefined
  }
  env: NodeJS.ProcessEnv
  settings: SettingsJson
  /** permissionMode of the built-in agent named by --agent */
  agentFrontmatter: { permissionMode: PermissionMode } | undefined
}): { mode: PermissionMode; notification?: string } {
  const { cli, env, settings, agentFrontmatter } = input
  const permissionModeCli = cli.permissionMode
  const dangerouslySkipPermissions = cli.dangerouslySkipPermissions
  const agentPermissionMode = agentFrontmatter?.permissionMode

  // CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: the mode is always default; a requested
  // bypass / non-default mode is reported in the notification.
  if (isEnvTruthy(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)) {
    const overridden =
      dangerouslySkipPermissions ||
      (permissionModeCli && permissionModeCli !== 'default') ||
      (agentPermissionMode && agentPermissionMode !== 'default')
    const message =
      'Permission mode forced to default — CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set ' +
      '(allowed_non_write_users hardening). Declare allowedTools explicitly, or set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 to opt out.'
    return { mode: 'default', notification: overridden ? message : undefined }
  }

  // Check GrowthBook gate first - highest precedence
  const growthBookDisableBypassPermissionsMode =
    getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_disable_bypass_permissions_mode',
      false,
    )

  // Then check settings - lower precedence
  const settingsDisableBypassPermissionsMode =
    settings.permissions?.disableBypassPermissionsMode === 'disable'

  // Statsig gate takes precedence over settings
  const disableBypassPermissionsMode =
    growthBookDisableBypassPermissionsMode ||
    settingsDisableBypassPermissionsMode

  // Sync circuit-breaker check (cached GB read). Prevents the
  // AutoModeOptInDialog from showing in showSetupScreens() when auto can't
  // actually be entered. autoModeFlagCli still carries intent through to
  // verifyAutoModeGateAccess, which notifies the user why.
  const autoModeCircuitBrokenSync = feature('TRANSCRIPT_CLASSIFIER')
    ? isAutoModeDisabledCached()
    : false

  // Modes in order of priority
  const orderedModes: PermissionMode[] = []
  let notification: string | undefined

  if (dangerouslySkipPermissions) {
    orderedModes.push('bypassPermissions')
  }
  if (permissionModeCli) {
    const parsedMode = permissionModeFromString(permissionModeCli)
    if (feature('TRANSCRIPT_CLASSIFIER') && parsedMode === 'auto') {
      if (autoModeCircuitBrokenSync) {
        logForDebugging(
          'auto mode circuit breaker active (cached) — falling back to default',
          { level: 'warn' },
        )
      } else {
        orderedModes.push('auto')
      }
    } else {
      orderedModes.push(parsedMode)
    }
  }
  if (agentPermissionMode) {
    if (agentPermissionMode === 'auto' && autoModeCircuitBrokenSync) {
      logForDebugging(
        'agent frontmatter requested auto mode but circuit breaker active — falling through',
        { level: 'warn' },
      )
    } else {
      orderedModes.push(agentPermissionMode)
    }
  }
  if (settings.permissions?.defaultMode) {
    const settingsMode = settings.permissions.defaultMode as PermissionMode
    // CCR only supports acceptEdits, plan, default and auto — ignore other
    // defaultModes from settings (e.g. bypassPermissions would otherwise
    // silently grant full access in a remote environment).
    if (
      isEnvTruthy(env.CLAUDE_CODE_REMOTE) &&
      !['acceptEdits', 'plan', 'default', 'auto'].includes(settingsMode)
    ) {
      logForDebugging(
        `settings defaultMode "${settingsMode}" is not supported in CLAUDE_CODE_REMOTE — only acceptEdits, plan, default, and auto are allowed`,
        { level: 'warn' },
      )
      logEvent('tengu_ccr_unsupported_default_mode_ignored', {
        mode: settingsMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
    // auto from settings requires the same gate check as from CLI, and a
    // source outside the repository that grants it
    else if (feature('TRANSCRIPT_CLASSIFIER') && settingsMode === 'auto') {
      const grantedByTrustedSource = (
        ['policySettings', 'userSettings', 'flagSettings'] as const
      ).some(
        source =>
          getSettingsForSource(source)?.permissions?.defaultMode === 'auto',
      )
      if (!grantedByTrustedSource) {
        logForDebugging(
          'settings defaultMode "auto" ignored — only policy/user/flag settings may grant auto mode (projectSettings and localSettings are repo-controllable)',
          { level: 'warn' },
        )
        logEvent('tengu_settings_auto_mode_untrusted_source_ignored', {})
      } else if (autoModeCircuitBrokenSync) {
        logForDebugging(
          'auto mode circuit breaker active (cached) — falling back to default',
          { level: 'warn' },
        )
      } else {
        orderedModes.push('auto')
      }
    } else {
      orderedModes.push(settingsMode)
    }
  }

  let result: { mode: PermissionMode; notification?: string } | undefined

  for (const mode of orderedModes) {
    if (mode === 'bypassPermissions' && disableBypassPermissionsMode) {
      if (growthBookDisableBypassPermissionsMode) {
        logForDebugging('bypassPermissions mode is disabled by feature gate', {
          level: 'warn',
        })
        notification =
          'Bypass permissions mode was disabled by your organization policy'
      } else {
        logForDebugging('bypassPermissions mode is disabled by settings', {
          level: 'warn',
        })
        notification = 'Bypass permissions mode was disabled by settings'
      }
      continue // Skip this mode if it's disabled
    }

    result = { mode, notification } // Use the first valid mode
    break
  }

  if (!result) {
    result = { mode: 'default', notification }
  }

  return { mode: result.mode, notification: result.notification }
}

/** --fallback-model, with `default` standing for the default main loop model. */
export function resolveFallbackModelOption(input: {
  cli: { fallbackModel: string | undefined }
  env: NodeJS.ProcessEnv
  settings: Partial<SettingsJson>
}): string | undefined {
  const fallbackModel = input.cli.fallbackModel
  if (fallbackModel === undefined) return undefined
  return fallbackModel === 'default'
    ? getDefaultMainLoopModel()
    : fallbackModel
}

/**
 * The main loop model to start with: --model, else the main-thread agent's
 * model (unless 'inherit'). The initial model is that one, else ANTHROPIC_MODEL
 * or the `model` setting, and is dropped when it is not an allowed model.
 */
export function resolveInitialModels(input: {
  cli: { model: string | undefined }
  env: NodeJS.ProcessEnv
  settings: SettingsJson
  agentFrontmatter: { model: string | undefined } | undefined
}) {
  const { cli, env, settings, agentFrontmatter } = input
  let effectiveModel =
    cli.model === 'default' ? getDefaultMainLoopModel() : cli.model
  const agentModel = agentFrontmatter?.model
  if (!effectiveModel && agentModel && agentModel !== 'inherit') {
    effectiveModel = parseUserSpecifiedModel(agentModel)
  }

  let model = effectiveModel
  if (model === undefined) {
    model = env.ANTHROPIC_MODEL || settings.model || undefined
  }
  if (model && !isModelAllowed(model)) model = undefined

  const initialMainLoopModel = model || null
  const resolvedInitialModel = parseUserSpecifiedModel(
    initialMainLoopModel ?? getDefaultMainLoopModel(),
  )
  return { effectiveModel, initialMainLoopModel, resolvedInitialModel }
}

/**
 * The system prompt options: the policyHelper's appendSystemPrompt follows the
 * command line one.
 */
export function resolveSystemPromptOptions(input: {
  cli: {
    systemPrompt: string | undefined
    appendSystemPrompt: string | undefined
  }
  env: NodeJS.ProcessEnv
  settings: SettingsJson
}): {
  systemPrompt: string | undefined
  appendSystemPrompt: string | undefined
} {
  const systemPrompt = input.cli.systemPrompt
  let appendSystemPrompt = input.cli.appendSystemPrompt
  const helperSystemPrompt = getPolicyHelperAppendSystemPrompt()
  if (helperSystemPrompt) {
    appendSystemPrompt = appendSystemPrompt
      ? `${appendSystemPrompt}\n\n${helperSystemPrompt}`
      : helperSystemPrompt
  }
  return { systemPrompt, appendSystemPrompt }
}
