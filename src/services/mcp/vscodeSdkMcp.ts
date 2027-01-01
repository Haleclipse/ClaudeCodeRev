import { logForDebugging } from 'src/utils/debug.js'
import { z } from 'zod/v4'
import { lazySchema } from '../../utils/lazySchema.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { logEvent } from '../analytics/index.js'
import type { ConnectedMCPServer, MCPServerConnection } from './types.js'

// Mirror of AutoModeEnabledState in permissionSetup.ts — inlined because that
// file pulls in too many deps for this thin IPC module.
type AutoModeEnabledState = 'enabled' | 'disabled' | 'opt-in'
function readAutoModeEnabledState(): AutoModeEnabledState {
  const v = getFeatureValue_CACHED_MAY_BE_STALE<{ enabled?: string }>(
    'tengu_auto_mode_config',
    {},
  )?.enabled
  return v === 'enabled' || v === 'disabled' || v === 'opt-in' ? v : 'opt-in'
}

export const LogEventNotificationSchema = lazySchema(() =>
  z.object({
    method: z.literal('log_event'),
    params: z.object({
      eventName: z.string(),
      eventData: z.object({}).passthrough(),
    }),
  }),
)

// Store the VSCode MCP client reference for sending notifications
let vscodeMcpClient: ConnectedMCPServer | null = null

/**
 * Sends a file_updated notification to the VSCode MCP server. This is used to
 * notify VSCode when files are edited or written by Claude.
 */
export function notifyVscodeFileUpdated(
  filePath: string,
  oldContent: string | null,
  newContent: string | null,
): void {
  if (process.env.USER_TYPE !== 'ant' || !vscodeMcpClient) {
    return
  }

  void vscodeMcpClient.client
    .notification({
      method: 'file_updated',
      params: { filePath, oldContent, newContent },
    })
    .catch((error: Error) => {
      // Do not throw if the notification failed
      logForDebugging(
        `[VSCode] Failed to send file_updated notification: ${error.message}`,
      )
    })
}

/**
 * Sets up the speicial internal VSCode MCP for bidirectional communication using notifications.
 */
export function setupVscodeSdkMcp(sdkClients: MCPServerConnection[]): void {
  const client = sdkClients.find(client => client.name === 'claude-vscode')

  if (client && client.type === 'connected') {
    // Store the client reference for later use
    vscodeMcpClient = client

    client.client.setNotificationHandler(
      LogEventNotificationSchema(),
      async notification => {
        const { eventName, eventData } = notification.params
        logEvent(
          `tengu_vscode_${eventName}`,
          eventData as { [key: string]: boolean | number | undefined },
        )
      },
    )

    // Send necessary experiment gates to VSCode immediately.
    const gates: Record<string, boolean | string> = {
      tengu_vscode_review_upsell: getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_vscode_review_upsell',
        false,
      ),
      tengu_vscode_onboarding: getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_vscode_onboarding',
        false,
      ),
      // Browser support.
      tengu_quiet_fern: true,
      tengu_vscode_cc_auth: true,
      tengu_slate_ribbon: true,
      tengu_brick_follow: getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_brick_follow',
        false,
      ),
      tengu_vellum_siding: getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_vellum_siding',
        false,
      ),
    }
    // Tri-state: 'enabled' | 'disabled' | 'opt-in' (unknown → 'opt-in', the
    // same default as permissionSetup).
    gates.tengu_auto_mode_state = readAutoModeEnabledState()
    void client.client
      .notification({
        method: 'experiment_gates',
        params: { gates },
      })
      .catch((error: Error) => {
        logForDebugging(
          `[VSCode] Failed to send experiment_gates notification: ${error.message}`,
        )
      })
  }
}
