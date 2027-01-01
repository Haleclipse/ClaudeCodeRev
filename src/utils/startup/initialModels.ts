/**
 * Startup main-loop model resolution: resolves the models from the command
 * line, the environment and settings, and records them in the bootstrap state.
 */
import {
  setInitialMainLoopModel,
  setMainLoopModelOverride,
} from '../../bootstrap/state.js'
import { resolveInitialModels } from '../../cli/startupOptions.js'
import { setRespawnFlag } from '../../jobs/state.js'
import { logFeatureOk } from '../../services/analytics/featureHealth.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'

export function applyInitialModels(input: {
  userSpecifiedModel: string | undefined
  agentModel: string | undefined
}) {
  const { effectiveModel, initialMainLoopModel, resolvedInitialModel } =
    resolveInitialModels({
      cli: { model: input.userSpecifiedModel },
      env: process.env,
      settings: getSettings_DEPRECATED() || {},
      agentFrontmatter:
        input.agentModel !== undefined
          ? { model: input.agentModel }
          : undefined,
    })
  setMainLoopModelOverride(effectiveModel)
  setInitialMainLoopModel(initialMainLoopModel)
  void setRespawnFlag('--model', ['-m'], initialMainLoopModel)
  logFeatureOk('startup_resolve_model')
  return { effectiveModel, initialMainLoopModel, resolvedInitialModel }
}
