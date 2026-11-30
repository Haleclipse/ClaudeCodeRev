import { useEffect } from 'react'
import {
  useAppState,
  useAppStateStore,
  useSetAppState,
} from '../state/appStoreContext.js'
import { useTaskRegistry } from '../state/useTaskRegistry.js'
import { armPluginMonitors } from '../utils/plugins/pluginMonitors.js'
import { skillInvokedSignal } from '../utils/suggestions/skillUsageTracking.js'

/**
 * Arms enabled plugins' monitors: `when: "always"` ones right away (and when
 * the enabled plugin set changes), `when: "on-skill-invoke:<skill>"` ones the
 * first time that skill is invoked.
 */
export function usePluginMonitors({ enabled }: { enabled: boolean }): void {
  const store = useAppStateStore()
  const setAppState = useSetAppState()
  const taskRegistry = useTaskRegistry()
  const enabledPlugins = useAppState(s => s.plugins.enabled)

  useEffect(() => {
    if (!enabled) return
    const makeContext = () => ({
      abortController: new AbortController(),
      taskRegistry,
    })
    armPluginMonitors(
      enabledPlugins,
      monitor => monitor.when === 'always',
      makeContext(),
    )
    return skillInvokedSignal.subscribe(skillName => {
      armPluginMonitors(
        store.getState().plugins.enabled,
        monitor => monitor.when === `on-skill-invoke:${skillName}`,
        makeContext(),
      )
    })
  }, [enabled, enabledPlugins, store, setAppState, taskRegistry])
}
