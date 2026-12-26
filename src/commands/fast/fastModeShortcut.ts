import { getFastIconString } from '../../components/FastIcon.js'
import {
  getRemoteSessionHandle,
  isWritableRemoteSession,
} from '../../remote/remoteSessionHandle.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import type { AppState } from '../../state/AppStateStore.js'
import {
  clearFastModeCooldown,
  getFastModeModel,
  getFastModeModelDisplay,
  getFastModeUnavailableReason,
  isFastModeSupportedByModel,
} from '../../utils/fastMode.js'
import { logError } from '../../utils/log.js'
import { formatModelPricing, getOpus46CostTier } from '../../utils/modelCost.js'
import { updateSettingsForSource } from '../../utils/settings/settings.js'

export function applyFastMode(
  enable: boolean,
  setAppState: (f: (prev: AppState) => AppState) => void,
): void {
  clearFastModeCooldown()
  updateSettingsForSource('userSettings', {
    fastMode: enable ? true : undefined,
  })
  if (isWritableRemoteSession()) {
    void getRemoteSessionHandle()
      ?.sendControlRequest({
        subtype: 'apply_flag_settings',
        settings: {
          fastMode: enable ? true : null,
          ...(enable && { model: getFastModeModel() }),
        },
      })
      .catch(logError)
  }
  setAppState(prev => {
    // Only switch model if current model doesn't support fast mode
    const needsModelSwitch =
      enable && !isFastModeSupportedByModel(prev.mainLoopModel)
    if (!enable) return { ...prev, fastMode: false }
    return {
      ...prev,
      ...(needsModelSwitch && {
        mainLoopModel: getFastModeModel(),
        mainLoopModelForSession: null,
      }),
      fastMode: true,
    }
  })
}

export async function handleFastModeShortcut(
  enable: boolean,
  getAppState: () => AppState,
  setAppState: (f: (prev: AppState) => AppState) => void,
  source: 'shortcut' | 'bridge',
): Promise<string> {
  const unavailableReason = getFastModeUnavailableReason()
  if (unavailableReason) {
    return `Fast mode unavailable: ${unavailableReason}`
  }

  const { mainLoopModel } = getAppState()
  applyFastMode(enable, setAppState)
  logEvent('tengu_fast_mode_toggled', {
    enabled: enable,
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  if (enable) {
    const fastIcon = getFastIconString(true)
    const modelUpdated = !isFastModeSupportedByModel(mainLoopModel)
      ? ` · model set to ${getFastModeModelDisplay()}`
      : ''
    const pricing = formatModelPricing(getOpus46CostTier(true))
    return `${fastIcon} Fast mode ON${modelUpdated} · ${pricing}`
  } else {
    return `Fast mode OFF`
  }
}
