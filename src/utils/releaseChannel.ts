import { getInitialSettings } from './settings/settings.js'

export function getAutoUpdatesChannel(): 'latest' | 'stable' {
  const channel = getInitialSettings()?.autoUpdatesChannel
  if (channel) return channel
  return 'latest'
}
