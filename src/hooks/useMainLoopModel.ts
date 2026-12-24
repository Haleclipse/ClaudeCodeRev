import { useEffect, useMemo, useReducer } from 'react'
import { onGrowthBookRefresh } from '../services/analytics/growthbook.js'
import { useAppState } from '../state/appStoreContext.js'
import type { ModelAlias } from '../utils/model/aliases.js'
import {
  getDefaultMainLoopModelSetting,
  type ModelName,
  parseUserSpecifiedModel,
} from '../utils/model/model.js'

// Re-renders the caller on every GrowthBook refresh and returns the number of
// refreshes, for use as a memo dependency
function useGrowthBookRefreshCount(): number {
  // parseUserSpecifiedModel reads tengu_ant_model_override via
  // _CACHED_MAY_BE_STALE (in resolveAntModel). Until GB init completes,
  // that's the stale disk cache; after, it's the in-memory remoteEval map.
  // AppState doesn't change when GB init finishes, so we subscribe to the
  // refresh signal and force a re-render to re-resolve with fresh values.
  // Without this, the alias resolution is frozen until something else
  // happens to re-render the component — the API would sample one model
  // while /model (which also re-resolves) displays another.
  const [refreshCount, forceRerender] = useReducer(x => x + 1, 0)
  useEffect(() => onGrowthBookRefresh(forceRerender), [])
  return refreshCount
}

// The model setting in effect (session override, then user setting, then
// default), before it is resolved to a full model name.
export function useMainLoopModelSetting(): ModelName | ModelAlias {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession)
  const refreshCount = useGrowthBookRefreshCount()

  return useMemo(
    () =>
      mainLoopModelForSession ??
      mainLoopModel ??
      getDefaultMainLoopModelSetting(),
    [mainLoopModelForSession, mainLoopModel, refreshCount],
  )
}

// The value of the selector is a full model name that can be used directly in
// API calls. Use this over getMainLoopModel() when the component needs to
// update upon a model config change.
export function useMainLoopModel(): ModelName {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession)
  const refreshCount = useGrowthBookRefreshCount()

  return useMemo(
    () =>
      parseUserSpecifiedModel(
        mainLoopModelForSession ??
          mainLoopModel ??
          getDefaultMainLoopModelSetting(),
      ),
    [mainLoopModelForSession, mainLoopModel, refreshCount],
  )
}
