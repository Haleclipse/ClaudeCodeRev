/**
 * Startup main-loop model resolution: the user-specified model, else the
 * main-thread agent's model (unless 'inherit').
 */
import {
  setInitialMainLoopModel,
  setMainLoopModelOverride,
} from '../../bootstrap/state.js'
import {
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import {
  getDefaultMainLoopModel,
  getUserSpecifiedModelSetting,
  parseUserSpecifiedModel,
} from '../model/model.js'

export function resolveInitialModels(opts: {
  userSpecifiedModel: string | undefined
  agentModel: string | undefined
}) {
  const { userSpecifiedModel, agentModel } = opts
  // Compute effective model early so hooks can run in parallel with MCP
  // If user didn't specify a model but agent has one, use the agent's model
  let effectiveModel = userSpecifiedModel
  if (!effectiveModel && agentModel && agentModel !== 'inherit') {
    effectiveModel = parseUserSpecifiedModel(agentModel)
  }

  setMainLoopModelOverride(effectiveModel)

  // Compute resolved model for hooks (use user-specified model at launch)
  const initialMainLoopModel = getUserSpecifiedModelSetting() || null
  setInitialMainLoopModel(initialMainLoopModel)
  const resolvedInitialModel = parseUserSpecifiedModel(
    initialMainLoopModel ?? getDefaultMainLoopModel(),
  )
  logFeatureOk('startup_resolve_model')
  return { effectiveModel, initialMainLoopModel, resolvedInitialModel }
}
