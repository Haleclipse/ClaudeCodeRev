import { setMainThreadAgentHooks } from '../bootstrap/state.js'
import type { AgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'
import {
  isRestrictedToPluginOnly,
  isSourceAdminTrusted,
} from './settings/pluginOnlyPolicy.js'

/**
 * Makes the main thread agent's frontmatter hooks active, replacing those of a
 * previously selected agent. Under a plugin-only hooks policy only
 * admin-trusted agents may contribute hooks.
 */
export function registerMainThreadAgentHooks(
  agent: AgentDefinition | undefined,
): void {
  if (
    agent?.hooks &&
    (!isRestrictedToPluginOnly('hooks') || isSourceAdminTrusted(agent.source))
  ) {
    setMainThreadAgentHooks(agent.hooks)
  } else {
    setMainThreadAgentHooks(undefined)
  }
}
