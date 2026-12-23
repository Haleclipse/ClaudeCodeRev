import * as React from 'react'
import { useEffect, useState } from 'react'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { useNotifications } from '../../context/notifications.js'
import { Text } from '../../ink.js'
import { useSetAppState } from '../../state/appStoreContext.js'
import type { PluginError } from '../../types/plugin.js'
import { logForDebugging } from '../../utils/debug.js'
import { onPluginsAutoUpdated } from '../../utils/plugins/pluginAutoupdate.js'

/**
 * Hook that displays a notification when plugins have been auto-updated.
 * The notification tells the user to run /reload-plugins to apply the updates.
 * Updates held by version constraints are recorded as plugin errors.
 */
export function usePluginAutoupdateNotification(): void {
  const { addNotification } = useNotifications()
  const setAppState = useSetAppState()
  const [updatedPlugins, setUpdatedPlugins] = useState<string[]>([])

  // Register for autoupdate notifications
  useEffect(() => {
    if (getIsRemoteMode()) return
    const unsubscribe = onPluginsAutoUpdated((plugins, blocked) => {
      logForDebugging(
        `Plugin autoupdate notification: ${plugins.length} plugin(s) updated, ${blocked.length} blocked by pinner`,
      )
      setUpdatedPlugins(plugins)
      // Replace the previous round's blocked-update errors
      setAppState(prev => {
        const errors = prev.plugins.errors.filter(isNotBlockedByPinnerError)
        if (errors.length === prev.plugins.errors.length && blocked.length === 0)
          return prev
        return {
          ...prev,
          plugins: { ...prev.plugins, errors: [...errors, ...blocked] },
        }
      })
    })

    return unsubscribe
  }, [setAppState])

  // Show notification when plugins are updated
  useEffect(() => {
    if (getIsRemoteMode()) return
    if (updatedPlugins.length === 0) {
      return
    }

    // Extract plugin names from plugin IDs (format: "name@marketplace")
    const pluginNames = updatedPlugins.map(id => {
      const atIndex = id.indexOf('@')
      return atIndex > 0 ? id.substring(0, atIndex) : id
    })

    const displayNames =
      pluginNames.length <= 2
        ? pluginNames.join(' and ')
        : `${pluginNames.length} plugins`

    addNotification({
      key: 'plugin-autoupdate-restart',
      jsx: (
        <>
          <Text color="success">
            {pluginNames.length === 1 ? 'Plugin' : 'Plugins'} updated:{' '}
            {displayNames}
          </Text>
          <Text dimColor> · Run /reload-plugins to apply</Text>
        </>
      ),
      priority: 'low',
      timeoutMs: 10000,
    })

    logForDebugging(
      `Showing plugin autoupdate notification for: ${pluginNames.join(', ')}`,
    )
  }, [updatedPlugins, addNotification])
}

function isNotBlockedByPinnerError(error: PluginError): boolean {
  return error.type !== 'autoupdate-blocked-by-pinner'
}
