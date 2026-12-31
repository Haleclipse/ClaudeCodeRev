/**
 * REPL integration hook for `claude ssh` sessions.
 *
 * Adapts an SSH child process to useRemoteSessionAdapter, the hook it shares
 * with useDirectConnect. The ssh process and auth proxy are created BEFORE this
 * hook runs (during startup, in main.tsx) and handed in.
 */

import { useMemo } from 'react'
import type { RequestDialog } from '../dialogs/dialogContract.js'
import type { SSHSession } from '../ssh/createSSHSession.js'
import type { Tool, ToolPermissionContext } from '../Tool.js'
import type { Message as MessageType } from '../types/message.js'
import type { PermissionMode } from '../types/permissions.js'
import { gracefulShutdown } from '../utils/gracefulShutdown.js'
import {
  type RemoteSessionAdapter,
  type RemoteSessionHookResult,
  useRemoteSessionAdapter,
} from './useRemoteSessionAdapter.js'

type UseSSHSessionProps = {
  session: SSHSession | undefined
  setMessages: React.Dispatch<React.SetStateAction<MessageType[]>>
  setIsLoading: (loading: boolean) => void
  requestDialog: RequestDialog
  toolPermissionContext: ToolPermissionContext
  tools: Tool[]
  permissionMode: PermissionMode
}

export function useSSHSession({
  session,
  setMessages,
  setIsLoading,
  requestDialog,
  toolPermissionContext,
  tools,
  permissionMode,
}: UseSSHSessionProps): RemoteSessionHookResult {
  const adapter = useMemo((): RemoteSessionAdapter | undefined => {
    if (!session) return
    return {
      label: 'ssh',
      createManager: callbacks => session.createManager(callbacks),
      onDisconnected: connected => {
        const stderr = session.getStderrTail().trim()
        const exitCode = session.proc.exitCode

        let msg = connected
          ? 'Remote session ended.'
          : 'SSH session failed before connecting.'
        // Surface remote stderr if it looks like an error (pre-connect always,
        // post-connect only on nonzero exit — normal --verbose noise otherwise).
        if (stderr && (!connected || exitCode !== 0)) {
          msg += `\nRemote stderr (exit ${exitCode ?? 'signal ' + session.proc.signalCode}):\n${stderr}`
        }
        void gracefulShutdown(1, 'other', { finalMessage: msg })
      },
      cleanup: () => session.proxy.stop(),
    }
  }, [session])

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
