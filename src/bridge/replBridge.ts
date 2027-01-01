import type { Message } from '../types/message.js'
import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import type {
  SDKControlRequest,
  SDKControlResponse,
} from '../entrypoints/sdk/controlTypes.js'

export type ReplBridgeHandle = {
  bridgeSessionId: string
  environmentId: string
  sessionIngressUrl: string
  getLastSequenceNum(): number
  /** Resolves once the transport has sent what was queued */
  flush(): Promise<void>
  writeMessages(messages: Message[]): void
  reportMetadata(metadata: Record<string, unknown>): void
  /** Report the current branch again, after the working directory moved */
  refreshGitBranch?(): void
  writeSdkMessages(messages: SDKMessage[]): void
  sendControlRequest(request: SDKControlRequest): void
  sendControlResponse(response: SDKControlResponse): void
  sendControlCancelRequest(requestId: string): void
  sendResult(): void
  /** Subscribe the session to a PR's events; agentId receives them. */
  subscribePR(
    repo: string,
    prNumber: number,
    agentId?: string,
  ): Promise<boolean>
  unsubscribePR(repo: string, prNumber: number): Promise<boolean>
  getPRWebhookTargets(): Array<{
    agentId: string
    repo: string
    prNumber: number
  }>
  subscribeSlackThread(channel: string, threadTs: string): Promise<boolean>
  unsubscribeSlackThread(channel: string, threadTs: string): Promise<boolean>
  teardown(opts?: { skipArchive?: boolean }): Promise<void>
  /** Archive the remote session of this handle. */
  archive?(): Promise<void>
}

export type BridgeState = 'ready' | 'connected' | 'reconnecting' | 'failed'
