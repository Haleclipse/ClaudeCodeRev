import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import type { MCPServerConnection } from './types.js'
import { LogEventNotificationSchema } from './vscodeSdkMcp.js'

// The only events the ccd_session server may forward to telemetry
const FORWARDED_EVENT_NAMES = new Set(['tengu_message_rated'])

/**
 * Forwards message ratings reported by the ccd_session MCP server to
 * telemetry.
 * @param mcpClients SDK MCP clients; does nothing unless a connected
 *   "ccd_session" client is among them
 */
export function setupCcdSessionMcp(mcpClients: MCPServerConnection[]): void {
  const client = mcpClients.find(c => c.name === 'ccd_session')
  if (!client || client.type !== 'connected') return

  client.client.setNotificationHandler(
    LogEventNotificationSchema(),
    async notification => {
      const { eventName, eventData } = notification.params
      if (!FORWARDED_EVENT_NAMES.has(eventName)) return
      const data = eventData as Record<string, unknown>
      const asMetadata = (value: unknown) =>
        value == null
          ? undefined
          : (String(
              value,
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
      logEvent(eventName, {
        message_uuid: asMetadata(data.message_uuid),
        sentiment: asMetadata(data.sentiment),
        surface: asMetadata(data.surface),
        cleared: data.cleared === true,
      })
    },
  )
}
