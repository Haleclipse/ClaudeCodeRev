import { useMemo } from 'react'
import type { RequestDialog } from '../dialogs/dialogContract.js'
import {
  type DirectConnectConfig,
  DirectConnectSessionManager,
} from '../server/directConnectManager.js'
import type { Tool, ToolPermissionContext } from '../Tool.js'
import type { Message as MessageType } from '../types/message.js'
import type { PermissionMode } from '../types/permissions.js'
import { gracefulShutdown } from '../utils/gracefulShutdown.js'
import {
  type RemoteSessionAdapter,
  type RemoteSessionHookResult,
  useRemoteSessionAdapter,
} from './useRemoteSessionAdapter.js'

type UseDirectConnectProps = {
  config: DirectConnectConfig | undefined
  setMessages: React.Dispatch<React.SetStateAction<MessageType[]>>
  setIsLoading: (loading: boolean) => void
  requestDialog: RequestDialog
  toolPermissionContext: ToolPermissionContext
  tools: Tool[]
  permissionMode: PermissionMode
}

export function useDirectConnect({
  config,
  setMessages,
  setIsLoading,
  requestDialog,
  toolPermissionContext,
  tools,
  permissionMode,
}: UseDirectConnectProps): RemoteSessionHookResult {
  const adapter = useMemo((): RemoteSessionAdapter | undefined => {
    if (!config) return
    return {
      label: 'directConnect',
      createManager: callbacks =>
        new DirectConnectSessionManager(config, callbacks),
      onDisconnected: wasConnected => {
        // Never connected means the connection failed (e.g. auth rejected);
        // otherwise the server process exited or the network dropped.
        process.stderr.write(
          wasConnected
            ? '\nServer disconnected.\n'
            : `\nFailed to connect to server at ${config.wsUrl}\n`,
        )
        void gracefulShutdown(1)
      },
    }
  }, [config])

  return useRemoteSessionAdapter({
    adapter,
    setMessages,
    setIsLoading,
    requestDialog,
    toolPermissionContext,
    tools,
    permissionMode,
  })
}
