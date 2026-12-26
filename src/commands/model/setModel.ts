import chalk from 'chalk'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import type { AppState } from '../../state/AppStateStore.js'
import { errorMessage } from '../../utils/errors.js'
import { isBilledAsExtraUsage } from '../../utils/extraUsage.js'
import {
  clearFastModeCooldown,
  isFastModeEnabled,
  isFastModeSupportedByModel,
} from '../../utils/fastMode.js'
import { MODEL_ALIASES } from '../../utils/model/aliases.js'
import {
  checkOpus1mAccess,
  checkSonnet1mAccess,
} from '../../utils/model/check1mAccess.js'
import {
  getDefaultMainLoopModelSetting,
  isOpus1mMergeEnabled,
  renderDefaultModelSetting,
  renderModelSetting,
} from '../../utils/model/model.js'
import { isModelAllowed } from '../../utils/model/modelAllowlist.js'
import { validateModel } from '../../utils/model/validateModel.js'
import type { SettingSource } from '../../utils/settings/constants.js'
import {
  getEffectiveSettingSource,
  getRelativeSettingsFilePathForSource,
  getSettingsForSource,
} from '../../utils/settings/settings.js'

type SetAppState = (f: (prev: AppState) => AppState) => void

/**
 * Apply a `/model <name>` argument ("default" resets to the default model),
 * returning the message to show.
 */
export async function setModelFromArg(
  arg: string,
  getAppState: () => AppState,
  setAppState: SetAppState,
): Promise<{ ok: boolean; message: string }> {
  const model = arg === 'default' ? null : arg
  if (model && !isModelAllowed(model)) {
    logFeatureBad('model_switch', 'not_allowed')
    return {
      ok: false,
      message: `Model '${model}' is not available. Your organization restricts model selection.`,
    }
  }

  // @[MODEL LAUNCH]: Update check for 1M access.
  if (model && isOpus1mUnavailable(model)) {
    logFeatureBad('model_switch', 'opus_1m_unavailable')
    return {
      ok: false,
      message: `Opus with 1M context is not available for your account. Learn more: https://code.claude.com/docs/en/model-config#extended-context-with-1m`,
    }
  }

  if (model && isSonnet1mUnavailable(model)) {
    logFeatureBad('model_switch', 'sonnet_1m_unavailable')
    return {
      ok: false,
      message: `Sonnet 4.6 with 1M context is not available for your account. Learn more: https://code.claude.com/docs/en/model-config#extended-context-with-1m`,
    }
  }

  // Skip validation for the default model and for known aliases - aliases are
  // predefined and should work
  if (!model || isKnownAlias(model)) {
    return { ok: true, message: applyModel(model, getAppState, setAppState) }
  }

  // Validate and set custom model
  try {
    // Don't use parseUserSpecifiedModel for non-aliases since it lowercases the input
    // and model names are case-sensitive
    const validation = await validateModel(model)
    if (!validation.valid) {
      logFeatureBad('model_switch', 'invalid_model')
      return { ok: false, message: validation.error! }
    }
    return { ok: true, message: applyModel(model, getAppState, setAppState) }
  } catch (error) {
    logFeatureBad('model_switch', 'validate_exception')
    return {
      ok: false,
      message: `Failed to validate model: ${errorMessage(error)}`,
    }
  }
}

function applyModel(
  model: string | null,
  getAppState: () => AppState,
  setAppState: SetAppState,
): string {
  const isFastMode = getAppState().fastMode
  // Read the pin before the state change persists the new choice.
  const pinSource = getEffectiveSettingSource('model')
  const pinnedModel = pinSource
    ? getSettingsForSource(pinSource)?.model
    : undefined
  setAppState(prev => ({
    ...prev,
    mainLoopModel: model,
    mainLoopModelForSession: null,
  }))
  logFeatureOk('model_switch')
  let message = `Set model to ${chalk.bold(renderModelLabel(model))}`

  let wasFastModeToggledOn = undefined
  if (isFastModeEnabled()) {
    clearFastModeCooldown()
    if (!isFastModeSupportedByModel(model) && isFastMode) {
      setAppState(prev => ({
        ...prev,
        fastMode: false,
      }))
      wasFastModeToggledOn = false
      // Do not update fast mode in settings since this is an automatic downgrade
    } else if (isFastModeSupportedByModel(model) && isFastMode) {
      message += ` · Fast mode ON`
      wasFastModeToggledOn = true
    }
  }

  if (
    isBilledAsExtraUsage(
      model,
      wasFastModeToggledOn === true,
      isOpus1mMergeEnabled(),
    )
  ) {
    message += ` · Billed as extra usage`
  }

  if (wasFastModeToggledOn === false) {
    // Fast mode was toggled off, show suffix after extra usage billing
    message += ` · Fast mode OFF`
  }

  message += getModelPinNote(model, pinSource, pinnedModel)
  return message
}

/**
 * Line appended to the confirmation when a settings file pins a model other
 * than the one just chosen.
 */
function getModelPinNote(
  model: string | null,
  pinSource: SettingSource | null,
  pinnedModel: string | undefined,
): string {
  if (pinnedModel === undefined || model === pinnedModel) return ''
  const localPath = getRelativeSettingsFilePathForSource('localSettings')
  switch (pinSource) {
    case 'policySettings':
      return chalk.dim(
        `\n     Managed settings pin ${chalk.bold(renderModelSetting(pinnedModel))} \u2014 that applies on restart`,
      )
    case 'projectSettings':
    case 'localSettings': {
      const pinPath =
        pinSource === 'localSettings'
          ? localPath
          : getRelativeSettingsFilePathForSource('projectSettings')
      if (model !== null) {
        return chalk.dim(
          `\n     Also saved to ${localPath} to override the pin in ${pinPath}`,
        )
      }
      return chalk.dim(
        `\n     ${pinPath} pins ${chalk.bold(renderModelSetting(pinnedModel))} \u2014 that applies on restart`,
      )
    }
    default:
      return ''
  }
}

function isKnownAlias(model: string): boolean {
  return (MODEL_ALIASES as readonly string[]).includes(
    model.toLowerCase().trim(),
  )
}

function isOpus1mUnavailable(model: string): boolean {
  const m = model.toLowerCase()
  return (
    !checkOpus1mAccess() &&
    !isOpus1mMergeEnabled() &&
    m.includes('opus') &&
    m.includes('[1m]')
  )
}

function isSonnet1mUnavailable(model: string): boolean {
  const m = model.toLowerCase()
  // Warn about Sonnet and Sonnet 4.6, but not Sonnet 4.5 since that had
  // a different access criteria.
  return (
    !checkSonnet1mAccess() &&
    (m.includes('sonnet[1m]') || m.includes('sonnet-4-6[1m]'))
  )
}

export function renderModelLabel(model: string | null): string {
  const rendered = renderDefaultModelSetting(
    model ?? getDefaultMainLoopModelSetting(),
  )
  return model === null ? `${rendered} (default)` : rendered
}

/** "Current model: …" text shown by `/model` when asked for the current state. */
export function formatCurrentModelMessage(
  state: Pick<
    AppState,
    'mainLoopModel' | 'mainLoopModelForSession' | 'effortValue'
  >,
  formatSessionModel: (label: string) => string = label => label,
): string {
  const displayModel = renderModelLabel(state.mainLoopModel)
  const effortInfo =
    state.effortValue !== undefined ? ` (effort: ${state.effortValue})` : ''

  if (state.mainLoopModelForSession) {
    return `Current model: ${formatSessionModel(renderModelLabel(state.mainLoopModelForSession))} (session override from plan mode)\nBase model: ${displayModel}${effortInfo}`
  }
  return `Current model: ${displayModel}${effortInfo}`
}
