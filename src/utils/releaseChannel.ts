import type { ReleaseChannel } from './config.js'
import { getInitialSettings } from './settings/settings.js'

export function getAutoUpdatesChannel(): ReleaseChannel {
  const channel = getInitialSettings()?.autoUpdatesChannel
  if (channel) return channel
  return 'latest'
}
