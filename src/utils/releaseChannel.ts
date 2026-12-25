// Side-effect import; no visible usage.
import '../services/analytics/growthbook.js'
import { getInitialSettings } from './settings/settings.js'

export function getAutoUpdatesChannel(): 'latest' | 'stable' | 'rc' {
  const channel = getInitialSettings()?.autoUpdatesChannel
  if (channel && channel !== 'latest') return channel
  return 'latest'
}
