import { useEffect } from 'react'
import { isBgSession } from '../utils/concurrentSessions.js'
import { needsInputSignal } from './toolPermission/permissionQueueSignal.js'

type Props = {
  sandboxHost: string | undefined
  elicitationServer: string | undefined
  workerSandboxHost: string | undefined
}

/**
 * In background sessions, report the pending requests for user input to
 * `needsInputSignal`, one slot per source. Tool permission requests are
 * reported by the dialog permission handler (dialogPermissionHandler).
 */
export function useReportNeedsInput(props: Props): void {
  const { sandboxHost, elicitationServer, workerSandboxHost } = props
  const bg = isBgSession()

  useEffect(() => {
    if (!bg) return
    needsInputSignal.emit(
      sandboxHost ? `allow network: ${sandboxHost}` : null,
      'sandbox',
    )
  }, [bg, sandboxHost])

  useEffect(() => {
    if (!bg) return
    needsInputSignal.emit(
      workerSandboxHost ? `allow network: ${workerSandboxHost}` : null,
      'worker-sandbox',
    )
  }, [bg, workerSandboxHost])

  useEffect(() => {
    if (!bg) return
    needsInputSignal.emit(
      elicitationServer ? `MCP input: ${elicitationServer}` : null,
      'elicitation',
    )
  }, [bg, elicitationServer])
}
