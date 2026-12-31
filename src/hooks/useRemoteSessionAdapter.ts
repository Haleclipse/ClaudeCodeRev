import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { RequestDialog } from '../dialogs/dialogContract.js'
import type { RemotePermissionResponse } from '../remote/RemoteSessionManager.js'
import {
  createSyntheticAssistantMessage,
  createToolStub,
} from '../remote/remotePermissionBridge.js'
import {
  convertSDKMessage,
  isSessionEndMessage,
} from '../remote/sdkMessageAdapter.js'
import type { DirectConnectCallbacks } from '../server/directConnectManager.js'
import type { Tool, ToolPermissionContext } from '../Tool.js'
import { findToolByName } from '../Tool.js'
import type { Message as MessageType } from '../types/message.js'
import type {
  PermissionAskDecision,
  PermissionMode,
} from '../types/permissions.js'
import { logForDebugging } from '../utils/debug.js'
import { createSystemMessage } from '../utils/messages.js'
import { getToolPermissionDialog } from '../utils/swarm/toolPermissionDialog.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'

type RemoteSessionManagerCallbacks = DirectConnectCallbacks & {
  onReconnecting?: (attempt: number, max: number) => void
}

type AdapterSessionManager = {
  connect: () => void
  disconnect: () => void
  sendMessage: (content: RemoteMessageContent) => boolean | Promise<boolean>
  sendInterrupt: () => void
  respondToPermissionRequest: (
    requestId: string,
    response: RemotePermissionResponse,
  ) => void
  setPermissionMode?: (mode: PermissionMode) => void
}

/** What a transport (direct connect, ssh) provides to the shared hook. */
export type RemoteSessionAdapter = {
  /** Prefix for debug logs */
  label: string
  createManager: (
    callbacks: RemoteSessionManagerCallbacks,
  ) => AdapterSessionManager
  /** Reports the lost connection and exits */
  onDisconnected: (wasConnected: boolean) => void
  cleanup?: () => void
}

export type RemoteSessionHookResult = {
  isRemoteMode: boolean
  sendMessage: (content: RemoteMessageContent) => Promise<boolean>
  cancelRequest: () => void
  disconnect: () => void
}

type UseRemoteSessionAdapterProps = {
  adapter: RemoteSessionAdapter | undefined
  setMessages: React.Dispatch<React.SetStateAction<MessageType[]>>
  setIsLoading: (loading: boolean) => void
  /** Shows the remote permission requests */
  requestDialog: RequestDialog
  toolPermissionContext: ToolPermissionContext
  tools: Tool[]
  permissionMode?: PermissionMode
}

export function useRemoteSessionAdapter({
  adapter,
  setMessages,
  setIsLoading,
  requestDialog,
  toolPermissionContext,
  tools,
  permissionMode,
}: UseRemoteSessionAdapterProps): RemoteSessionHookResult {
  const isRemoteMode = !!adapter

  const managerRef = useRef<AdapterSessionManager | null>(null)
  const hasReceivedInitRef = useRef(false)
  const isConnectedRef = useRef(false)

  // Keep a ref to tools so the manager callbacks don't go stale
  const toolsRef = useRef(tools)
  useEffect(() => {
    toolsRef.current = tools
  }, [tools])

  // The same for what a permission request is asked with
  const requestDialogRef = useRef(requestDialog)
  useEffect(() => {
    requestDialogRef.current = requestDialog
  }, [requestDialog])
  const toolPermissionContextRef = useRef(toolPermissionContext)
  useEffect(() => {
    toolPermissionContextRef.current = toolPermissionContext
  }, [toolPermissionContext])

  const permissionModeRef = useRef(permissionMode)
  useEffect(() => {
    permissionModeRef.current = permissionMode
    if (permissionMode !== undefined && isConnectedRef.current) {
      managerRef.current?.setPermissionMode?.(permissionMode)
    }
  }, [permissionMode])

  useEffect(() => {
    if (!adapter) {
      return
    }

    const { label, createManager, onDisconnected, cleanup } = adapter
    hasReceivedInitRef.current = false
    logForDebugging(`[${label}] connecting`)

    const manager = createManager({
      onMessage: sdkMessage => {
        if (isSessionEndMessage(sdkMessage)) {
          setIsLoading(false)
        }

        // Skip duplicate init messages (server sends one per turn)
        if (sdkMessage.type === 'system' && sdkMessage.subtype === 'init') {
          if (hasReceivedInitRef.current) {
            return
          }
          hasReceivedInitRef.current = true
        }

        const converted = convertSDKMessage(sdkMessage, {
          convertToolResults: true,
        })
        if (converted.type === 'message') {
          setMessages(prev => [...prev, converted.message])
        }
      },
      onPermissionRequest: (request, requestId) => {
        logForDebugging(
          `[${label}] permission request: ${request.tool_name}`,
        )

        const tool =
          findToolByName(toolsRef.current, request.tool_name) ??
          createToolStub(request.tool_name)

        const description =
          request.description ?? `${request.tool_name} requires permission`

        const permissionResult: PermissionAskDecision = {
          behavior: 'ask',
          message: description,
          suggestions: request.permission_suggestions,
          blockedPath: request.blocked_path,
        }

        const { dialog, descriptor } = getToolPermissionDialog({
          tool,
          input: request.input,
          description,
          toolUseID: request.tool_use_id,
          permissionResult,
          assistantMessage: createSyntheticAssistantMessage(request, requestId),
          theme: 'dark',
          toolPermissionContext: toolPermissionContextRef.current,
        })
        setIsLoading(false)
        void requestDialogRef.current(dialog, descriptor).then(answer => {
          switch (answer.behavior) {
            case 'allow':
              manager.respondToPermissionRequest(requestId, {
                behavior: 'allow',
                updatedInput: answer.updatedInput,
              })
              setIsLoading(true)
              return
            case 'deny':
              manager.respondToPermissionRequest(requestId, {
                behavior: 'deny',
                message: answer.feedback ?? 'User denied permission',
              })
              return
            case 'cancelled':
              manager.respondToPermissionRequest(requestId, {
                behavior: 'deny',
                message: 'User aborted',
              })
              return
          }
        })
      },
      onConnected: () => {
        logForDebugging(`[${label}] connected`)
        isConnectedRef.current = true
        if (permissionModeRef.current !== undefined) {
          manager.setPermissionMode?.(permissionModeRef.current)
        }
      },
      onReconnecting: (attempt, max) => {
        logForDebugging(
          `[${label}] dropped, reconnecting (${attempt}/${max})`,
        )
        isConnectedRef.current = false
        // Surface a transient system message in the transcript so the user
        // knows what's happening — the next onConnected clears the state.
        // Any in-flight request is lost; the remote's --continue reloads
        // history but there's no turn in progress to resume.
        setIsLoading(false)
        setMessages(prev => [
          ...prev,
          createSystemMessage(
            `Connection dropped — reconnecting (attempt ${attempt}/${max})...`,
            'warning',
          ),
        ])
      },
      onDisconnected: () => {
        logForDebugging(`[${label}] disconnected`)
        const wasConnected = isConnectedRef.current
        isConnectedRef.current = false
        setIsLoading(false)
        onDisconnected(wasConnected)
      },
      onError: error => {
        logForDebugging(`[${label}] error: ${error.message}`)
      },
    })

    managerRef.current = manager
    manager.connect()
    if (permissionModeRef.current !== undefined) {
      manager.setPermissionMode?.(permissionModeRef.current)
    }

    return () => {
      logForDebugging(`[${label}] cleanup`)
      manager.disconnect()
      cleanup?.()
      managerRef.current = null
    }
  }, [adapter, setMessages, setIsLoading])

  const sendMessage = useCallback(
    async (content: RemoteMessageContent): Promise<boolean> => {
      const manager = managerRef.current
      if (!manager) {
        return false
      }

      setIsLoading(true)

      return manager.sendMessage(content)
    },
    [setIsLoading],
  )

  // Cancel the current request
  const cancelRequest = useCallback(() => {
    // Send interrupt signal to the server
    managerRef.current?.sendInterrupt()

    setIsLoading(false)
  }, [setIsLoading])

  const disconnect = useCallback(() => {
    managerRef.current?.disconnect()
    managerRef.current = null
    isConnectedRef.current = false
  }, [])

  // Same stability concern as useRemoteSession — memoize so consumers
  // that depend on the result object don't see a fresh reference per render.
  return useMemo(
    () => ({ isRemoteMode, sendMessage, cancelRequest, disconnect }),
    [isRemoteMode, sendMessage, cancelRequest, disconnect],
  )
}
