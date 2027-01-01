// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
/**
 * Env-less Remote Control bridge core.
 *
 * "Env-less" = no Environments API layer. Distinct from "CCR v2" (the
 * /worker/* transport protocol) — the env-based path can also use CCR v2
 * transport via CLAUDE_CODE_USE_CCR_V2. This file is about removing
 * the poll/dispatch layer, not about which transport protocol is underneath.
 *
 * Unlike the env-based path, this connects directly
 * to the session-ingress layer without the Environments API work-dispatch
 * layer:
 *
 *   1. POST /v1/code/sessions              (OAuth, no env_id)  → session.id
 *   2. POST /v1/code/sessions/{id}/bridge  (OAuth)             → {worker_jwt, expires_in, api_base_url, worker_epoch}
 *      Each /bridge call bumps epoch — it IS the register. No separate /worker/register.
 *   3. createV2ReplTransport(worker_jwt, worker_epoch)         → SSE + CCRClient
 *   4. createTokenRefreshScheduler                             → proactive /bridge re-call (new JWT + new epoch)
 *   5. 401 / 4091 on SSE → rebuild transport with fresh /bridge credentials (same seq-num)
 *
 * No register/poll/ack/stop/heartbeat/deregister environment lifecycle.
 * The Environments API historically existed because CCR's /worker/*
 * endpoints required a session_id+role=worker JWT that only the work-dispatch
 * layer could mint. Server PR #292605 (renamed in #293280) adds the /bridge endpoint as a direct
 * OAuth→worker_jwt exchange, making the env layer optional for REPL sessions.
 *
 * initReplBridge always uses this path.
 * REPL-only — daemon/print stay on env-based.
 */

import { feature } from 'bun:bundle'
import axios from 'axios'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { getCooAnalyticsFields } from '../services/analytics/metadataCoo.js'
import { ASK_USER_QUESTION_TOOL_NAME } from '../tools/AskUserQuestionTool/prompt.js'
import { BASH_TOOL_NAME } from '../tools/BashTool/toolName.js'
import { EXIT_PLAN_MODE_TOOL_NAME } from '../tools/ExitPlanModeTool/constants.js'
import { POWERSHELL_TOOL_NAME } from '../tools/PowerShellTool/toolName.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { logForDebugging } from '../utils/debug.js'
import { logForDiagnosticsNoPII } from '../utils/diagLogs.js'
import { isInProtectedNamespace } from '../utils/envUtils.js'
import { errorMessage } from '../utils/errors.js'
// Side-effect import; no visible usage.
import '../utils/privacyLevel.js'
import { sleep } from '../utils/sleep.js'
import { truncate } from '../utils/truncate.js'
// Side-effect import; no visible usage.
import './bridgeEnabled.js'
import {
  handleIngressMessage,
  handleServerControlRequest,
  makeResultMessage,
  isEligibleBridgeMessage,
  extractTitleText,
  BoundedUUIDSet,
  type ServerControlRequestHandlers,
} from './bridgeMessaging.js'
import { logBridgeSkip } from './debugUtils.js'
import { FlushGate } from './flushGate.js'
import { createTokenRefreshScheduler } from './jwtUtils.js'
// Side-effect import; no visible usage.
import './previewTunnel.js'
import {
  getReplBridgeConfig,
  type EnvLessBridgeConfig,
} from './replBridgeConfig.js'
import {
  createV2ReplTransport,
  type InternalEventReaders,
  type InternalEventWriter,
  type ReplBridgeTransport,
} from './replBridgeTransport.js'
import {
  setPrSubscription,
  setSlackThreadSubscription,
} from './githubPrSubscription.js'
import { toCompatSessionId } from './sessionIdCompat.js'
import {
  clearTrustedDeviceTokenCache,
  enrollTrustedDevice,
  getTrustedDeviceToken,
  isProactiveEnrollmentDisabled,
  isTrustedDeviceGateEnabled,
  PROACTIVE_ENROLLMENT_DISABLED_MESSAGE,
} from './trustedDevice.js'
import { buildCCRv2SdkUrl } from './workSecret.js'
import type {
  RequiresActionDetails,
  SessionStateValue,
} from '../utils/sessionState.js'
import type { ReplBridgeHandle, BridgeState } from './replBridge.js'
import type { Message } from '../types/message.js'
import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import type {
  SDKControlPermissionRequest,
  SDKControlRequest,
  SDKControlResponse,
} from '../entrypoints/sdk/controlTypes.js'
import type { PermissionMode } from '../utils/permissions/PermissionMode.js'

const ANTHROPIC_VERSION = '2023-06-01'

// Telemetry discriminator for ws_connected. 'initial' is the default and
// never passed to rebuildTransport (which can only be called post-init);
// Exclude<> makes that constraint explicit at both signatures.
type ConnectCause =
  | 'initial'
  | 'proactive_refresh'
  | 'auth_401_recovery'
  | 'init_4091_recovery'

function oauthHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
  }
}

export type EnvLessBridgeParams = {
  baseUrl: string
  orgUUID: string
  title: string
  getAccessToken: () => string | undefined
  onAuth401?: (staleAccessToken: string) => Promise<boolean>
  /** Called before the proactive JWT refresh fetches new credentials. */
  onProactiveRefresh?: () => Promise<void>
  /**
   * Converts internal Message[] → SDKMessage[] for writeMessages() and the
   * initial-flush/drain paths. Injected rather than imported — mappers.ts
   * transitively pulls in src/commands.ts (entire command registry + React
   * tree) which would bloat bundles that don't already have it.
   */
  toSDKMessages: (messages: Message[]) => SDKMessage[]
  initialHistoryCap: number
  initialMessages?: Message[]
  onInboundMessage?: (msg: SDKMessage) => void | Promise<void>
  /**
   * Fired on each title-worthy user message seen in writeMessages() until
   * the callback returns true (done). The
   * caller derives a title and PATCHes /v1/sessions/{id} so auto-started
   * sessions don't stay at the generic fallback. The caller owns the
   * derive-at-count-1-and-3 policy; the transport just keeps calling until
   * told to stop. sessionId is the raw cse_* — updateBridgeSessionTitle
   * retags internally.
   */
  onUserMessage?: (text: string, sessionId: string) => boolean
  /** Called once credentials for the new session are in hand. */
  onSessionEstablished?: (sessionId: string) => void
  // Returns whether the response was handled; only then is running reported
  onPermissionResponse?: (response: SDKControlResponse) => boolean | void
  onInterrupt?: () => void
  onSetModel?: (model: string | undefined) => void
  onSetMaxThinkingTokens?: (maxTokens: number | null) => void
  onSetPermissionMode?: (
    mode: PermissionMode,
  ) => { ok: true } | { ok: false; error: string }
  onRenameSession?: (
    title: string,
  ) => { ok: true } | { ok: false; error: string }
  onSetColor?: (color: string) => { ok: true } | { ok: false; error: string }
  onFileSuggestions?: (
    query: string,
  ) => Promise<{ path: string; score?: number }[]>
  onReadFile?: (
    path: string,
    maxBytes?: number,
    encoding?: 'utf-8' | 'base64',
  ) => Promise<{
    contents: string
    absPath: string
    truncated?: boolean
    encoding?: 'base64'
  }>
  onMcpAuthenticate?: ServerControlRequestHandlers['onMcpAuthenticate']
  onMcpOauthCallbackUrl?: ServerControlRequestHandlers['onMcpOauthCallbackUrl']
  onMcpReconnect?: ServerControlRequestHandlers['onMcpReconnect']
  onMcpStatus?: ServerControlRequestHandlers['onMcpStatus']
  onStateChange?: (state: BridgeState, detail?: string) => void
  /**
   * When true, skip opening the SSE read stream — only the CCRClient write
   * path is activated. Threaded to createV2ReplTransport and
   * handleServerControlRequest.
   */
  outboundOnly?: boolean
  /** Free-form tags for session categorization (e.g. ['ccr-mirror']). */
  tags?: string[]
  /** Git remote and branch of the local repo, shown on the session card. */
  gitRepoUrl?: string | null
  branch?: string
  /**
   * Session persistence (see initReplBridge): called with the transport's
   * internal-event writer/readers each time a v2 transport connects, and
   * before a transport is replaced or torn down.
   */
  onTransportPersistenceReady?: (
    writer: InternalEventWriter,
    readers: InternalEventReaders,
  ) => void
  onTransportPersistenceTeardown?: () => void
  /**
   * Attach to this existing session instead of creating one. No history is
   * flushed to it, and failures before the handle exists leave it unarchived.
   */
  reattachSessionId?: string
  /** SSE sequence number to resume the reattached session from. */
  reattachSequenceNum?: number
  /** Loopback ports of a live preview tunnel; no caller sets them. */
  livePreviewPorts?: Set<number>
}

/**
 * Create a session, fetch a worker JWT, connect the v2 transport.
 *
 * Returns null on any pre-flight failure (session create failed, /bridge
 * failed, transport setup failed). Caller (initReplBridge) surfaces this
 * as a generic "initialization failed" state.
 */
export async function initEnvLessBridgeCore(
  params: EnvLessBridgeParams,
): Promise<ReplBridgeHandle | null> {
  const {
    baseUrl,
    orgUUID,
    title,
    getAccessToken,
    onAuth401,
    onProactiveRefresh,
    toSDKMessages,
    initialHistoryCap,
    initialMessages,
    onInboundMessage,
    onUserMessage,
    onSessionEstablished,
    onPermissionResponse,
    onInterrupt,
    onSetModel,
    onSetMaxThinkingTokens,
    onSetPermissionMode,
    onRenameSession,
    onSetColor,
    onFileSuggestions,
    onReadFile,
    onMcpAuthenticate,
    onMcpOauthCallbackUrl,
    onMcpReconnect,
    onMcpStatus,
    onStateChange,
    outboundOnly,
    tags,
    gitRepoUrl = null,
    branch = '',
    onTransportPersistenceReady,
    onTransportPersistenceTeardown,
    reattachSessionId,
    reattachSequenceNum,
    livePreviewPorts,
  } = params
  // Becomes false when a reattach falls back to a fresh session
  let isReattach = !!reattachSessionId

  const cfg = await getReplBridgeConfig()

  // ── 1. Create session (POST /v1/code/sessions, no env_id) ───────────────
  const accessToken = getAccessToken()
  if (!accessToken) {
    logForDebugging('[remote-bridge] No OAuth token')
    logFeatureBad('bridge_connect', 'bridge_connect_no_token')
    return null
  }

  const oauthToken: string = accessToken
  const { getOriginalCwd } = await import('../bootstrap/state.js')
  const { getMainLoopModel } = await import('../utils/model/model.js')
  async function createSession(): Promise<string | null> {
    const createdSessionId = await withRetry(
      () =>
        createCodeSession(
          baseUrl,
          oauthToken,
          title,
          cfg.http_timeout_ms,
          tags,
          gitRepoUrl ? { gitRepoUrl, branch } : undefined,
          getOriginalCwd(),
          getMainLoopModel(),
        ),
      'createCodeSession',
      cfg,
    )
    if (createdSessionId) {
      logForDebugging(`[remote-bridge] Created session ${createdSessionId}`)
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_session_created')
    }
    return createdSessionId
  }
  let sessionId: string
  if (reattachSessionId) {
    sessionId = reattachSessionId
    logForDebugging(`[remote-bridge] Reattaching to session ${sessionId}`)
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_session_reattached')
    await unarchiveBridgeSession(
      sessionId,
      baseUrl,
      oauthToken,
      orgUUID,
      cfg.http_timeout_ms,
    )
  } else {
    const createdSessionId = await createSession()
    if (!createdSessionId) {
      onStateChange?.('failed', 'Session creation failed — see debug log')
      logBridgeSkip('v2_session_create_failed', undefined, true)
      logFeatureBad('bridge_connect', 'bridge_connect_session_create_failed')
      return null
    }
    sessionId = createdSessionId
  }

  // ── 2. Fetch bridge credentials (POST /bridge → worker_jwt, expires_in, api_base_url) ──
  let credentials = await withRetry(
    () =>
      fetchRemoteCredentials(
        sessionId,
        baseUrl,
        oauthToken,
        cfg.http_timeout_ms,
      ),
    'fetchRemoteCredentials',
    cfg,
  )
  // No credentials for the session being reattached: continue with a fresh one.
  // A terminal failure does not fall back.
  if (isReattach && credentials === null) {
    logForDebugging(
      `[remote-bridge] Reattach to ${sessionId} failed; falling back to fresh session`,
    )
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_reattach_fallback')
    const freshSessionId = await createSession()
    if (freshSessionId) {
      sessionId = freshSessionId
      isReattach = false
      credentials = await withRetry(
        () =>
          fetchRemoteCredentials(
            sessionId,
            baseUrl,
            oauthToken,
            cfg.http_timeout_ms,
          ),
        'fetchRemoteCredentials (post-fallback)',
        cfg,
      )
    }
  }
  if (!credentials || isTerminalCredentialsFailure(credentials)) {
    const failureMessage = credentials
      ? getCredentialsFailureMessage(credentials as TerminalCredentialsFailure)
      : 'Remote credentials fetch failed — see debug log'
    logForDebugging(
      `[remote-bridge] Creds failed; onStateChange ${onStateChange ? 'set' : 'UNSET'}, msg="${failureMessage}"`,
    )
    onStateChange?.('failed', failureMessage)
    logBridgeSkip(
      credentials
        ? `v2_remote_creds_${(credentials as TerminalCredentialsFailure).reason}`
        : 'v2_remote_creds_failed',
      undefined,
      true,
    )
    logFeatureBad('bridge_connect', 'bridge_connect_creds_failed')
    if (!isReattach) {
      void archiveSession(
        sessionId,
        baseUrl,
        oauthToken,
        orgUUID,
        cfg.http_timeout_ms,
      )
    }
    return null
  }
  logForDebugging(
    `[remote-bridge] Fetched bridge credentials (expires_in=${credentials.expires_in}s)`,
  )
  onSessionEstablished?.(sessionId)

  // ── 3. Build v2 transport (SSETransport + CCRClient) ────────────────────
  const sessionUrl = buildCCRv2SdkUrl(credentials.api_base_url, sessionId)
  logForDebugging(`[remote-bridge] v2 session URL: ${sessionUrl}`)

  let transport: ReplBridgeTransport
  try {
    transport = await createV2ReplTransport({
      sessionUrl,
      ingressToken: credentials.worker_jwt,
      sessionId,
      epoch: credentials.worker_epoch,
      heartbeatIntervalMs: cfg.heartbeat_interval_ms,
      heartbeatJitterFraction: cfg.heartbeat_jitter_fraction,
      initialSequenceNum: isReattach ? reattachSequenceNum : undefined,
      // Per-instance closure — keeps the worker JWT out of
      // process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN, which mcp/client.ts
      // reads ungatedly and would otherwise send to user-configured ws/http
      // MCP servers. Frozen-at-construction is correct: transport is fully
      // rebuilt on refresh (rebuildTransport below).
      getAuthToken: () => credentials.worker_jwt,
      outboundOnly,
    })
  } catch (err) {
    logForDebugging(
      `[remote-bridge] v2 transport setup failed: ${errorMessage(err)}`,
      { level: 'error' },
    )
    onStateChange?.('failed', `Transport setup failed: ${errorMessage(err)}`)
    logBridgeSkip('v2_transport_setup_failed', undefined, true)
    logFeatureBad('bridge_connect', 'bridge_connect_transport_failed')
    if (!isReattach) {
      void archiveSession(
        sessionId,
        baseUrl,
        oauthToken,
        orgUUID,
        cfg.http_timeout_ms,
      )
    }
    return null
  }
  logForDebugging(
    `[remote-bridge] v2 transport created (epoch=${credentials.worker_epoch})`,
  )
  onStateChange?.('ready')

  // ── 4. State ────────────────────────────────────────────────────────────

  // Live preview tunnel; never assigned
  let previewTunnel = null as {
    updateAccessToken(token: string): void
    stop(): void
  } | null
  // Echo dedup: messages we POST come back on the read stream. Seeded with
  // initial message UUIDs so server echoes of flushed history are recognized.
  // Both sets cover initial UUIDs — recentPostedUUIDs is a 2000-cap ring buffer
  // and could evict them after enough live writes; initialMessageUUIDs is the
  // unbounded fallback. Defense-in-depth.
  const recentPostedUUIDs = new BoundedUUIDSet(cfg.uuid_dedup_buffer_size)
  const initialMessageUUIDs = new Set<string>()
  if (initialMessages) {
    for (const msg of initialMessages) {
      initialMessageUUIDs.add(msg.uuid)
      recentPostedUUIDs.add(msg.uuid)
    }
  }

  // Defensive dedup for re-delivered inbound prompts (seq-num negotiation
  // edge cases, server history replay after transport swap).
  const recentInboundUUIDs = new BoundedUUIDSet(cfg.uuid_dedup_buffer_size)

  // FlushGate: queue live writes while the history flush POST is in flight,
  // so the server receives [history..., live...] in order.
  const flushGate = new FlushGate<Message>()

  let initialFlushDone = isReattach
  let tornDown = false
  let teardownPromise: Promise<void> | undefined
  let authRecoveryInFlight = false
  // 401 / 4091 recoveries since the transport last connected
  let transportRecoveryAttempts = 0
  const MAX_TRANSPORT_RECOVERY_ATTEMPTS = 3
  // A reattached session may still carry a pending action on the server
  let hasPendingAction = isReattach
  const reportState = (
    state: SessionStateValue,
    details?: RequiresActionDetails,
  ): void => {
    transport.reportState(state, details)
    if (state === 'requires_action' && details) {
      hasPendingAction = true
      transport.reportMetadata({ pending_action: details })
    } else if (hasPendingAction) {
      hasPendingAction = false
      transport.reportMetadata({ pending_action: null })
    }
  }
  let unsubscribeBranchChange: (() => void) | undefined
  let resetBranchCache: (() => void) | undefined
  let reportBranch: (() => void) | undefined
  if (gitRepoUrl) {
    ;(async () => {
      const { parseGitRemote, parseGitHubRepository } = await import(
        '../utils/detectRepository.js'
      )
      const {
        addWatchedRepo,
        removeWatchedRepo,
        getCachedBranchForRepo,
        onRepoBranchChange,
      } = await import('../utils/git/gitFilesystem.js')
      const parsed = parseGitRemote(gitRepoUrl)
      const repoName = parsed
        ? `${parsed.owner}/${parsed.name}`
        : parseGitHubRepository(gitRepoUrl)
      if (!repoName) return
      // The directory whose repository is watched
      let watchedCwd = getOriginalCwd()
      await addWatchedRepo(watchedCwd)
      if (tornDown) {
        removeWatchedRepo(watchedCwd)
        return
      }
      let lastReportedBranch: string | null | undefined
      const reportCurrentBranch = async () => {
        if (tornDown) return
        // The original cwd follows worktree switches
        const cwd = getOriginalCwd()
        if (cwd !== watchedCwd) {
          removeWatchedRepo(watchedCwd)
          watchedCwd = cwd
          await addWatchedRepo(cwd)
          if (tornDown) {
            removeWatchedRepo(cwd)
            return
          }
        }
        const currentBranch = await getCachedBranchForRepo(cwd)
        if (currentBranch === undefined || currentBranch === lastReportedBranch)
          return
        lastReportedBranch = currentBranch
        transport.reportMetadata({
          current_branches: { [repoName]: currentBranch },
        })
      }
      resetBranchCache = () => {
        lastReportedBranch = undefined
      }
      reportBranch = () => void reportCurrentBranch()
      const unsubscribe = onRepoBranchChange(reportBranch)
      unsubscribeBranchChange = () => {
        unsubscribe()
        removeWatchedRepo(watchedCwd)
      }
      reportCurrentBranch()
    })().catch(err =>
      logForDebugging(
        `[remote-bridge] current_branches setup failed: ${errorMessage(err)}`,
      ),
    )
  }
  // Set by subscribePR: the agent that receives each PR's webhook events,
  // keyed by repo#prNumber
  const prWebhookTargets = new Map<
    string,
    { agentId: string; repo: string; prNumber: number }
  >()
  // Latch for onUserMessage — flips true when the callback returns true
  // (policy says "done deriving"). sessionId is const (no re-create path —
  // rebuildTransport swaps JWT/epoch, same session), so no reset needed.
  let userMessageCallbackDone = !onUserMessage

  // Telemetry: why did onConnect fire? Set by rebuildTransport before
  // wireTransportCallbacks; read asynchronously by onConnect. Race-safe
  // because authRecoveryInFlight serializes rebuild callers, and a fresh
  // initEnvLessBridgeCore() call gets a fresh closure defaulting to 'initial'.
  let connectCause: ConnectCause = 'initial'

  // Deadline for onConnect after transport.connect(). Cleared by onConnect
  // (connected) and onClose (got a close — not silent). If neither fires
  // before cfg.connect_timeout_ms, onConnectTimeout emits — the only
  // signal for the `started → (silence)` gap.
  let connectDeadline: ReturnType<typeof setTimeout> | undefined
  function onConnectTimeout(cause: ConnectCause): void {
    if (tornDown) return
    logEvent('tengu_bridge_repl_connect_timeout', {
      v2: true,
      elapsed_ms: cfg.connect_timeout_ms,
      cause:
        cause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    logFeatureBad('bridge_connect', 'bridge_connect_timeout')
  }

  // ── 5. JWT refresh scheduler ────────────────────────────────────────────
  // Schedule a callback 5min before expiry (per response.expires_in). On fire,
  // re-fetch /bridge with OAuth → rebuild transport with fresh credentials.
  // Each /bridge call bumps epoch server-side, so a JWT-only swap would leave
  // the old CCRClient heartbeating with a stale epoch → 409 within 20s.
  // JWT is opaque — do not decode.
  const refresh = createTokenRefreshScheduler({
    refreshBufferMs: cfg.token_refresh_buffer_ms,
    getAccessToken: async () => {
      // Let onProactiveRefresh refresh OAuth before calling /bridge —
      // getAccessToken() returns expired tokens as non-null strings (doesn't
      // check expiresAt), so truthiness doesn't mean valid.
      const stale = getAccessToken()
      if (onProactiveRefresh) await onProactiveRefresh()
      return getAccessToken() ?? stale
    },
    onRefresh: (sid, oauthToken) => {
      void (async () => {
        // Laptop wake: overdue proactive timer + SSE 401 fire ~simultaneously.
        // Claim the flag BEFORE the /bridge fetch so the other path skips
        // entirely — prevents double epoch bump (each /bridge call bumps; if
        // both fetch, the first rebuild gets a stale epoch and 409s).
        if (authRecoveryInFlight || tornDown) {
          logForDebugging(
            '[remote-bridge] Recovery already in flight, skipping proactive refresh',
          )
          return
        }
        authRecoveryInFlight = true
        try {
          const fresh = await withRetry(
            () =>
              fetchRemoteCredentials(
                sid,
                baseUrl,
                oauthToken,
                cfg.http_timeout_ms,
              ),
            'fetchRemoteCredentials (proactive)',
            cfg,
          )
          if (!fresh || tornDown) return
          if (isTerminalCredentialsFailure(fresh)) {
            if (!tornDown)
              onStateChange?.('failed', getCredentialsFailureMessage(fresh))
            return
          }
          await rebuildTransport(fresh, 'proactive_refresh')
          logForDebugging(
            '[remote-bridge] Transport rebuilt (proactive refresh)',
          )
        } catch (err) {
          logForDebugging(
            `[remote-bridge] Proactive refresh rebuild failed: ${errorMessage(err)}`,
            { level: 'error' },
          )
          logForDiagnosticsNoPII(
            'error',
            'bridge_repl_v2_proactive_refresh_failed',
          )
          if (!tornDown) {
            onStateChange?.('failed', `Refresh failed: ${errorMessage(err)}`)
          }
        } finally {
          authRecoveryInFlight = false
        }
      })()
    },
    label: 'remote',
  })
  refresh.scheduleFromExpiresIn(sessionId, credentials.expires_in)

  // ── 6. Wire callbacks (extracted so transport-rebuild can re-wire) ──────
  function wireTransportCallbacks(): void {
    transport.setOnConnect(() => {
      clearTimeout(connectDeadline)
      transportRecoveryAttempts = 0
      logForDebugging('[remote-bridge] v2 transport connected')
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_transport_connected')
      if (onTransportPersistenceReady) {
        const writer = transport.getInternalEventWriter?.()
        const readers = transport.getInternalEventReaders?.()
        if (writer && readers) onTransportPersistenceReady(writer, readers)
      }
      logEvent('tengu_bridge_repl_ws_connected', {
        v2: true,
        cause:
          connectCause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })

      if (!initialFlushDone && initialMessages && initialMessages.length > 0) {
        initialFlushDone = true
        // Capture current transport — if 401/teardown happens mid-flush,
        // the stale .finally() must not drain the gate or signal connected.
        const flushTransport = transport
        void flushHistory(initialMessages)
          .catch(e =>
            logForDebugging(`[remote-bridge] flushHistory failed: ${e}`),
          )
          .finally(() => {
            // transport isn't nulled on close — it's reassigned only at
            // rebuildTransport, 3 awaits deep — so transport !== flushTransport
            // alone doesn't catch an in-flight 401 recovery.
            // authRecoveryInFlight is set synchronously at rebuildTransport entry.
            if (
              transport !== flushTransport ||
              tornDown ||
              authRecoveryInFlight
            ) {
              return
            }
            drainFlushGate()
            onStateChange?.('connected')
          })
      } else if (!flushGate.active) {
        onStateChange?.('connected')
      }
    })

    transport.setOnData((data: string) => {
      handleIngressMessage(
        data,
        recentPostedUUIDs,
        recentInboundUUIDs,
        onInboundMessage,
        // Remote client answered the permission prompt — the turn resumes.
        // Without this the server stays on requires_action until the next
        // user message or turn-end result.
        onPermissionResponse
          ? res => {
              if (onPermissionResponse(res)) reportState('running')
            }
          : undefined,
        req =>
          handleServerControlRequest(req, {
            transport,
            sessionId,
            onInterrupt,
            onSetModel,
            onSetMaxThinkingTokens,
            onSetPermissionMode,
            onRenameSession,
            onSetColor,
            onFileSuggestions,
            onReadFile,
            onMcpAuthenticate,
            onMcpOauthCallbackUrl,
            onMcpReconnect,
            onMcpStatus,
            outboundOnly,
          }),
      )
    })

    transport.setOnClose((code?: number) => {
      clearTimeout(connectDeadline)
      if (tornDown) return
      logForDebugging(`[remote-bridge] v2 transport closed (code=${code})`)
      logEvent('tengu_bridge_repl_ws_closed', { code, v2: true })
      // onClose fires only for TERMINAL failures: 401 (JWT invalid),
      // 4090 (CCR epoch mismatch), 4091 (CCR init failed), or a permanent SSE
      // HTTP rejection (403/404). Transient disconnects are handled
      // transparently inside SSETransport. 401 and 4091 we can recover from
      // (fetch fresh JWT, rebuild transport); all other codes are dead-ends.
      if ((code === 401 || code === 4091) && !authRecoveryInFlight) {
        if (transportRecoveryAttempts >= MAX_TRANSPORT_RECOVERY_ATTEMPTS) {
          logForDebugging(
            `[remote-bridge] ${code} recovery exhausted after ${transportRecoveryAttempts} attempts`,
            { level: 'error' },
          )
          onStateChange?.(
            'failed',
            `Transport recovery exhausted (code ${code})`,
          )
          return
        }
        transportRecoveryAttempts++
        void recoverTransport(code)
        return
      }
      onStateChange?.('failed', `Transport closed (code ${code})`)
    })
  }

  // ── 7. Transport rebuild (shared by proactive refresh + 401 recovery) ──
  // Every /bridge call bumps epoch server-side. Both refresh paths must
  // rebuild the transport with the new epoch — a JWT-only swap leaves the
  // old CCRClient heartbeating stale epoch → 409. SSE resumes from the old
  // transport's high-water-mark seq-num so no server-side replay.
  // Caller MUST set authRecoveryInFlight = true before calling (synchronously,
  // before any await) and clear it in a finally. This function doesn't manage
  // the flag — moving it here would be too late to prevent a double /bridge
  // fetch, and each fetch bumps epoch.
  async function rebuildTransport(
    fresh: RemoteCredentials,
    cause: Exclude<ConnectCause, 'initial'>,
  ): Promise<void> {
    connectCause = cause
    hasPendingAction = false
    resetBranchCache?.()
    // Queue writes during rebuild — once /bridge returns, the old transport's
    // epoch is stale and its next write/heartbeat 409s. Without this gate,
    // writeMessages adds UUIDs to recentPostedUUIDs then writeBatch silently
    // no-ops (closed uploader after 409) → permanent silent message loss.
    onTransportPersistenceTeardown?.()
    flushGate.start()
    try {
      const seq = transport.getLastSequenceNum()
      transport.close()
      transport = await createV2ReplTransport({
        sessionUrl: buildCCRv2SdkUrl(fresh.api_base_url, sessionId),
        ingressToken: fresh.worker_jwt,
        sessionId,
        epoch: fresh.worker_epoch,
        heartbeatIntervalMs: cfg.heartbeat_interval_ms,
        heartbeatJitterFraction: cfg.heartbeat_jitter_fraction,
        initialSequenceNum: seq,
        getAuthToken: () => fresh.worker_jwt,
        outboundOnly,
      })
      if (tornDown) {
        // Teardown fired during the async createV2ReplTransport window.
        // Don't wire/connect/schedule — we'd re-arm timers after cancelAll()
        // and fire onInboundMessage into a torn-down bridge.
        transport.close()
        return
      }
      wireTransportCallbacks()
      transport.connect()
      reportBranch?.()
      connectDeadline = setTimeout(
        onConnectTimeout,
        cfg.connect_timeout_ms,
        connectCause,
      )
      refresh.scheduleFromExpiresIn(sessionId, fresh.expires_in)
      previewTunnel?.updateAccessToken(fresh.worker_jwt)
      // Drain queued writes into the new uploader. Runs before
      // ccr.initialize() resolves (transport.connect() is fire-and-forget),
      // but the uploader serializes behind the initial PUT /worker. If
      // init fails (4091), events drop — but only recentPostedUUIDs
      // (per-instance) is populated, so re-enabling the bridge re-flushes.
      drainFlushGate()
    } finally {
      // End the gate on failure paths too — drainFlushGate already ended
      // it on success. Queued messages are dropped (transport still dead).
      flushGate.drop()
    }
  }

  // ── 8. 401 / 4091 recovery (credential refresh + rebuild) ───────────────
  // Only 401 forces an OAuth refresh; 4091 reuses the current token.
  async function recoverTransport(code: 401 | 4091): Promise<void> {
    // setOnClose already guards `!authRecoveryInFlight` but that check and
    // this set must be atomic against onRefresh — claim synchronously before
    // any await. Laptop wake fires both paths ~simultaneously.
    if (authRecoveryInFlight) return
    authRecoveryInFlight = true
    onStateChange?.(
      'reconnecting',
      code === 401 ? 'JWT expired — refreshing' : 'CCR init failed — retrying',
    )
    logForDebugging(
      `[remote-bridge] ${code} on transport — attempting credential refresh + rebuild`,
    )
    try {
      // On 401 try OAuth refresh — getAccessToken() returns expired
      // tokens as non-null strings, so !oauthToken doesn't catch expiry.
      // Pass the stale token so handleOAuth401Error's keychain-comparison
      // can detect if another tab already refreshed.
      const stale = getAccessToken()
      if (code === 401 && onAuth401) await onAuth401(stale ?? '')
      const oauthToken = getAccessToken() ?? stale
      if (!oauthToken || tornDown) {
        if (!tornDown) {
          onStateChange?.('failed', 'JWT refresh failed: no OAuth token')
        }
        return
      }

      const fresh = await withRetry(
        () =>
          fetchRemoteCredentials(
            sessionId,
            baseUrl,
            oauthToken,
            cfg.http_timeout_ms,
          ),
        'fetchRemoteCredentials (recovery)',
        cfg,
      )
      if (!fresh || tornDown) {
        if (!tornDown) {
          onStateChange?.('failed', `JWT refresh failed after ${code}`)
        }
        return
      }
      if (isTerminalCredentialsFailure(fresh)) {
        if (!tornDown)
          onStateChange?.('failed', getCredentialsFailureMessage(fresh))
        return
      }
      // If the failure interrupted the initial flush, writeBatch may have
      // silently no-op'd on the closed uploader (ccr.close() ran in the SSE
      // wrapper before our setOnClose callback). Reset so the new onConnect
      // re-flushes (initialFlushDone is outer-scope, so it doesn't reset with
      // the transport). A reattached session is never flushed to.
      initialFlushDone = isReattach
      await rebuildTransport(
        fresh,
        code === 401 ? 'auth_401_recovery' : 'init_4091_recovery',
      )
      logForDebugging(`[remote-bridge] Transport rebuilt after ${code}`)
    } catch (err) {
      logForDebugging(
        `[remote-bridge] ${code} recovery failed: ${errorMessage(err)}`,
        { level: 'error' },
      )
      logForDiagnosticsNoPII(
        'error',
        code === 401
          ? 'bridge_repl_v2_jwt_refresh_failed'
          : 'bridge_repl_v2_4091_recovery_failed',
      )
      if (!tornDown) {
        onStateChange?.(
          'failed',
          `Transport recovery failed (${code}): ${errorMessage(err)}`,
        )
      }
    } finally {
      authRecoveryInFlight = false
    }
  }

  wireTransportCallbacks()

  // Start flushGate BEFORE connect so writeMessages() during handshake
  // queues instead of racing the history POST.
  if (!isReattach && initialMessages && initialMessages.length > 0) {
    flushGate.start()
  }
  transport.connect()
  connectDeadline = setTimeout(
    onConnectTimeout,
    cfg.connect_timeout_ms,
    connectCause,
  )

  // ── 8. History flush + drain helpers ────────────────────────────────────
  function drainFlushGate(): void {
    const msgs = flushGate.end()
    if (msgs.length === 0) return
    for (const msg of msgs) recentPostedUUIDs.add(msg.uuid)
    const events = toSDKMessages(msgs).map(m => ({
      ...m,
      session_id: sessionId,
    }))
    if (msgs.some(m => m.type === 'user')) {
      reportState('running')
    }
    logForDebugging(
      `[remote-bridge] Drained ${msgs.length} queued message(s) after flush`,
    )
    void transport.writeBatch(events)
  }

  async function flushHistory(msgs: Message[]): Promise<void> {
    // v2 always creates a fresh server session (unconditional createCodeSession
    // above) — no session reuse, no double-post risk. Unlike v1, we do NOT
    // filter by previouslyFlushedUUIDs: that set persists across REPL enable/
    // disable cycles (useRef), so it would wrongly suppress history on re-enable.
    const eligible = msgs.filter(isEligibleBridgeMessage)
    const capped =
      initialHistoryCap > 0 && eligible.length > initialHistoryCap
        ? eligible.slice(-initialHistoryCap)
        : eligible
    if (capped.length < eligible.length) {
      logForDebugging(
        `[remote-bridge] Capped initial flush: ${eligible.length} -> ${capped.length} (cap=${initialHistoryCap})`,
      )
    }
    const events = toSDKMessages(capped).map(m => ({
      ...m,
      session_id: sessionId,
      historical: true,
    }))
    if (events.length === 0) return
    // Mid-turn init: if Remote Control is enabled while a query is running,
    // the last eligible message is a user prompt or tool_result (both 'user'
    // type). Without this the init PUT's 'idle' sticks until the next user-
    // type message forwards via writeMessages — which for a pure-text turn
    // is never (only assistant chunks stream post-init). Check eligible (pre-
    // cap), not capped: the cap may truncate to a user message even when the
    // actual trailing message is assistant.
    if (eligible.at(-1)?.type === 'user') {
      reportState('running')
    }
    logForDebugging(`[remote-bridge] Flushing ${events.length} history events`)
    await transport.writeBatch(events)
  }

  // ── 9. Teardown ───────────────────────────────────────────────────────────
  // On SIGINT/SIGTERM/⁠/exit, gracefulShutdown races runCleanupFunctions()
  // against a 2s cap before forceExit kills the process. Budget accordingly:
  //   - archive: teardown_archive_timeout_ms (default 1500, cap 2000)
  //   - result write: fire-and-forget, archive latency covers the drain
  //   - 401 retry: only if first archive 401s, shares the same budget and is
  //     skipped when less than 200ms of it is left
  // Repeated calls get the in-flight promise, so every caller waits for the
  // archive to finish.
  let skipArchive = false
  function teardown(opts?: { skipArchive?: boolean }): Promise<void> {
    if (opts?.skipArchive) skipArchive = true
    if (teardownPromise) return teardownPromise
    tornDown = true
    teardownPromise = runTeardown()
    return teardownPromise
  }
  async function runTeardown(): Promise<void> {
    unsubscribeBranchChange?.()
    onTransportPersistenceTeardown?.()
    previewTunnel?.stop()
    refresh.cancelAll()
    clearTimeout(connectDeadline)
    flushGate.drop()

    // Fire the result message before archive — transport.write() only awaits
    // enqueue (SerialBatchEventUploader resolves once buffered, drain is
    // async). Archiving before close() gives the uploader's drain loop a
    // window (typical archive ≈ 100-500ms) to POST the result without an
    // explicit sleep. close() sets closed=true which interrupts drain at the
    // next while-check, so close-before-archive drops the result.
    reportState('idle')
    void transport.write(makeResultMessage(sessionId))

    if (skipArchive) {
      transport.close()
      logForDebugging(
        `[remote-bridge] Teardown complete (skipArchive): session=${sessionId}`,
      )
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_teardown')
      logEvent('tengu_bridge_repl_teardown', {
        v2: true,
        archive_status:
          'skipped_teleport' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        archive_ok: false,
      })
      unregister()
      return
    }

    const budgetMs = cfg.teardown_archive_timeout_ms
    const startedAt = Date.now()
    let token = getAccessToken()
    let status = await archiveSession(
      sessionId,
      baseUrl,
      token,
      orgUUID,
      budgetMs,
    )
    const remainingMs = budgetMs - (Date.now() - startedAt)

    // Token is usually fresh (refresh scheduler runs 5min before expiry) but
    // laptop-wake past the refresh window leaves getAccessToken() returning a
    // stale string. Retry once on 401 — onAuth401 (= handleOAuth401Error)
    // clears keychain cache + force-refreshes. No proactive refresh on the
    // happy path: handleOAuth401Error force-refreshes even valid tokens,
    // which would waste budget 99% of the time. try/catch mirrors
    // recoverFromAuthFailure: keychain reads can throw (macOS locked after
    // wake); an uncaught throw here would skip transport.close + telemetry.
    if (status === 401 && onAuth401 && remainingMs >= 200) {
      try {
        await Promise.race([onAuth401(token ?? ''), sleep(remainingMs)])
        token = getAccessToken()
        status = await archiveSession(
          sessionId,
          baseUrl,
          token,
          orgUUID,
          Math.max(1, budgetMs - (Date.now() - startedAt)),
        )
      } catch (err) {
        logForDebugging(
          `[remote-bridge] Teardown 401 retry threw: ${errorMessage(err)}`,
          { level: 'error' },
        )
      }
    }

    transport.close()

    const archiveStatus: ArchiveTelemetryStatus =
      status === 'no_token'
        ? 'skipped_no_token'
        : status === 'timeout' || status === 'error'
          ? 'network_error'
          : status >= 500
            ? 'server_5xx'
            : status >= 400
              ? 'server_4xx'
              : 'ok'

    logForDebugging(`[remote-bridge] Torn down (archive=${status})`)
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_teardown')
    logEvent(
      feature('CCR_MIRROR') && outboundOnly
        ? 'tengu_ccr_mirror_teardown'
        : 'tengu_bridge_repl_teardown',
      {
        v2: true,
        archive_status:
          archiveStatus as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        archive_ok: typeof status === 'number' && status < 400,
        archive_http_status: typeof status === 'number' ? status : undefined,
        archive_timeout: status === 'timeout',
        archive_no_token: status === 'no_token',
      },
    )
    unregister()
  }

  if (feature('CCR_MIRROR') && outboundOnly) {
    logEvent('tengu_ccr_mirror_started', {
      v2: true,
      expires_in_s: credentials.expires_in,
    })
  } else {
    logEvent('tengu_bridge_repl_started', {
      has_initial_messages: !!(initialMessages && initialMessages.length > 0),
      v2: true,
      expires_in_s: credentials.expires_in,
      inProtectedNamespace: isInProtectedNamespace(),
      ...getCooAnalyticsFields(),
    })
  }
  logFeatureOk('bridge_connect')

  // ── 10. Handle ──────────────────────────────────────────────────────────
  const handle: ReplBridgeHandle & {
    [Symbol.asyncDispose](): Promise<void>
  } = {
    bridgeSessionId: sessionId,
    environmentId: '',
    sessionIngressUrl: credentials.api_base_url,
    getLastSequenceNum: () => transport.getLastSequenceNum(),
    flush: () => transport.flush(),
    writeMessages(messages) {
      const filtered = messages.filter(
        m =>
          isEligibleBridgeMessage(m) &&
          !initialMessageUUIDs.has(m.uuid) &&
          !recentPostedUUIDs.has(m.uuid),
      )
      if (filtered.length === 0) return

      // Fire onUserMessage for title derivation. Scan before the flushGate
      // check — prompts are title-worthy even if they queue. Keeps calling
      // on every title-worthy message until the callback returns true; the
      // caller owns the policy (derive at 1st and 3rd, skip if explicit).
      if (!userMessageCallbackDone) {
        for (const m of filtered) {
          const text = extractTitleText(m)
          if (text !== undefined && onUserMessage?.(text, sessionId)) {
            userMessageCallbackDone = true
            break
          }
        }
      }

      if (flushGate.enqueue(...filtered)) {
        logForDebugging(
          `[remote-bridge] Queued ${filtered.length} message(s) during flush`,
        )
        return
      }

      for (const msg of filtered) recentPostedUUIDs.add(msg.uuid)
      const events = toSDKMessages(filtered).map(m => ({
        ...m,
        session_id: sessionId,
      }))
      // v2 does not derive worker_status from events server-side (unlike v1
      // session-ingress session_status_updater.go). Push it from here so the
      // CCR web session list shows Running instead of stuck on Idle. A user
      // message in the batch marks turn start. CCRClient.reportState dedupes
      // consecutive same-state pushes.
      if (filtered.some(m => m.type === 'user')) {
        reportState('running')
      }
      logForDebugging(`[remote-bridge] Sending ${filtered.length} message(s)`)
      void transport.writeBatch(events)
    },
    reportMetadata(metadata) {
      transport.reportMetadata(metadata)
    },
    refreshGitBranch() {
      reportBranch?.()
    },
    writeSdkMessages(messages: SDKMessage[]) {
      const filtered = messages.filter(
        m => !m.uuid || !recentPostedUUIDs.has(m.uuid),
      )
      if (filtered.length === 0) return
      for (const msg of filtered) {
        if (msg.uuid) recentPostedUUIDs.add(msg.uuid)
      }
      const events = filtered.map(m => ({ ...m, session_id: sessionId }))
      void transport.writeBatch(events)
    },
    sendControlRequest(request: SDKControlRequest) {
      if (authRecoveryInFlight) {
        logForDebugging(
          `[remote-bridge] Dropping control_request during 401 recovery: ${request.request_id}`,
        )
        return
      }
      const event = { ...request, session_id: sessionId }
      const req = request.request as SDKControlPermissionRequest
      if (req.subtype === 'can_use_tool') {
        let details: RequiresActionDetails | undefined
        if (
          getFeatureValue_CACHED_MAY_BE_STALE(
            'tengu_bridge_requires_action_details',
            false,
          )
        ) {
          const isShellTool =
            req.tool_name === BASH_TOOL_NAME ||
            req.tool_name === POWERSHELL_TOOL_NAME
          // Fixed label and body for tools that wait on the user's answer
          let interactive: { label: string; body: string } | undefined
          if (req.tool_name === ASK_USER_QUESTION_TOOL_NAME) {
            const questions = (
              Array.isArray(req.input?.questions) ? req.input.questions : []
            ) as Array<{ header?: string; question?: string }>
            const first = questions[0]
            const text = first?.header || first?.question
            interactive = {
              label: 'Question',
              body: text
                ? text +
                  (questions.length > 1
                    ? ` (+${questions.length - 1} more)`
                    : '')
                : 'Tap to answer',
            }
          } else if (req.tool_name === EXIT_PLAN_MODE_TOOL_NAME) {
            interactive = { label: 'Plan', body: 'Plan ready for review' }
          }
          const command =
            isShellTool && typeof req.input?.command === 'string'
              ? req.input.command
              : undefined
          const inputDescription =
            isShellTool && typeof req.input?.description === 'string'
              ? req.input.description
              : undefined
          details = {
            tool_name: req.tool_name as string,
            display_tool_name: (interactive?.label ??
              req.display_name ??
              req.tool_name) as string,
            action_description:
              interactive?.body ??
              ((req.description ||
                inputDescription ||
                (command && truncate(command, 120)) ||
                '') as string),
            raw_command: interactive ? undefined : command,
            tool_use_id: req.tool_use_id,
            request_id: interactive ? '' : (request.request_id as string),
            input: req.input,
          }
        }
        reportState('requires_action', details)
      }
      void transport.write(event)
      logForDebugging(
        `[remote-bridge] Sent control_request request_id=${request.request_id}`,
      )
    },
    sendControlResponse(response: SDKControlResponse) {
      if (authRecoveryInFlight) {
        logForDebugging(
          '[remote-bridge] Dropping control_response during 401 recovery',
        )
        return
      }
      const event = { ...response, session_id: sessionId }
      reportState('running')
      void transport.write(event)
      logForDebugging('[remote-bridge] Sent control_response')
    },
    sendControlCancelRequest(requestId: string) {
      if (authRecoveryInFlight) {
        logForDebugging(
          `[remote-bridge] Dropping control_cancel_request during 401 recovery: ${requestId}`,
        )
        return
      }
      const event = {
        type: 'control_cancel_request' as const,
        request_id: requestId,
        session_id: sessionId,
      }
      // Hook/classifier/channel/recheck resolved the permission locally —
      // interactiveHandler calls only cancelRequest (no sendResponse) on
      // those paths, so without this the server stays on requires_action.
      reportState('running')
      void transport.write(event)
      logForDebugging(
        `[remote-bridge] Sent control_cancel_request request_id=${requestId}`,
      )
    },
    sendResult() {
      if (authRecoveryInFlight) {
        logForDebugging('[remote-bridge] Dropping result during 401 recovery')
        return
      }
      reportState('idle')
      void transport.write(makeResultMessage(sessionId))
      logForDebugging(`[remote-bridge] Sent result`)
    },
    async subscribePR(repo, prNumber, agentId) {
      const key = `${repo}#${prNumber}`
      const previousTarget = prWebhookTargets.get(key)
      if (agentId) prWebhookTargets.set(key, { agentId, repo, prNumber })
      const subscribed = await setPrSubscription(
        'subscribe',
        sessionId,
        repo,
        prNumber,
        baseUrl,
        getAccessToken,
      )
      if (!subscribed && agentId) {
        if (previousTarget) prWebhookTargets.set(key, previousTarget)
        else prWebhookTargets.delete(key)
      }
      return subscribed
    },
    async unsubscribePR(repo, prNumber) {
      const unsubscribed = await setPrSubscription(
        'unsubscribe',
        sessionId,
        repo,
        prNumber,
        baseUrl,
        getAccessToken,
      )
      if (unsubscribed) prWebhookTargets.delete(`${repo}#${prNumber}`)
      return unsubscribed
    },
    getPRWebhookTargets() {
      return [...prWebhookTargets.values()]
    },
    subscribeSlackThread(channel, threadTs) {
      return setSlackThreadSubscription(
        'subscribe',
        sessionId,
        channel,
        threadTs,
        baseUrl,
        getAccessToken,
      )
    },
    unsubscribeSlackThread(channel, threadTs) {
      return setSlackThreadSubscription(
        'unsubscribe',
        sessionId,
        channel,
        threadTs,
        baseUrl,
        getAccessToken,
      )
    },
    teardown,
    async archive() {
      await archiveSession(
        sessionId,
        baseUrl,
        getAccessToken(),
        orgUUID,
        cfg.teardown_archive_timeout_ms,
      )
    },
    [Symbol.asyncDispose]() {
      return handle.teardown()
    },
  }
  // Registering the handle (rather than teardown itself) runs whatever the
  // caller has wrapped around handle.teardown at exit.
  const unregister = registerCleanup(handle)
  return handle
}

// ─── Session API (v2 /code/sessions, no env) ─────────────────────────────────

/** Retry an async init call with exponential backoff + jitter. */
async function withRetry<T>(
  fn: () => Promise<T | null>,
  label: string,
  cfg: EnvLessBridgeConfig,
): Promise<T | null> {
  const max = cfg.init_retry_max_attempts
  for (let attempt = 1; attempt <= max; attempt++) {
    const result = await fn()
    if (result !== null) return result
    if (attempt < max) {
      const base = cfg.init_retry_base_delay_ms * 2 ** (attempt - 1)
      const jitter =
        base * cfg.init_retry_jitter_fraction * (2 * Math.random() - 1)
      const delay = Math.min(base + jitter, cfg.init_retry_max_delay_ms)
      logForDebugging(
        `[remote-bridge] ${label} failed (attempt ${attempt}/${max}), retrying in ${Math.round(delay)}ms`,
      )
      await sleep(delay)
    }
  }
  return null
}

function getCredentialsFailureMessage(
  failure: TerminalCredentialsFailure,
): string | undefined {
  switch (failure.reason) {
    case 'untrusted_device':
      if (isProactiveEnrollmentDisabled()) {
        return PROACTIVE_ENROLLMENT_DISABLED_MESSAGE
      }
      return 'run /login to enroll this device'
    case 'session_stale_relogin':
      return 'session expired for trusted-device check — run /login to re-authenticate'
  }
}

// Moved to codeSessionApi.ts so the SDK /bridge subpath can bundle them
// without pulling in this file's heavy CLI tree (analytics, transport).
export {
  createCodeSession,
  type RemoteCredentials,
} from './codeSessionApi.js'
import { getBridgeBaseUrlOverride } from './bridgeConfig.js'
import {
  createCodeSession,
  fetchRemoteCredentials as fetchRemoteCredentialsRaw,
  isTerminalCredentialsFailure,
  type RemoteCredentials,
  type TerminalCredentialsFailure,
} from './codeSessionApi.js'

// CLI-side wrapper that applies the CLAUDE_BRIDGE_BASE_URL dev override and
// injects the trusted-device token (both are env/GrowthBook reads that the
// SDK-facing codeSessionApi.ts export must stay free of).
export async function fetchRemoteCredentials(
  sessionId: string,
  baseUrl: string,
  accessToken: string,
  timeoutMs: number,
): Promise<RemoteCredentials | TerminalCredentialsFailure | null> {
  const token = await getTrustedDeviceToken()
  let creds = await fetchRemoteCredentialsRaw(
    sessionId,
    baseUrl,
    accessToken,
    timeoutMs,
    token,
  )
  // Untrusted-device failure with the gate on: drop the memoized token and
  // re-read the keychain, enrolling when there is still none or the rejected
  // one comes back. Retry once if the token changed; a retry with no result
  // keeps the first result.
  if (
    isTerminalCredentialsFailure(creds) &&
    creds.reason === 'untrusted_device' &&
    isTrustedDeviceGateEnabled()
  ) {
    clearTrustedDeviceTokenCache()
    let freshToken = await getTrustedDeviceToken()
    if (!freshToken || freshToken === token) {
      await enrollTrustedDevice()
      freshToken = await getTrustedDeviceToken()
    }
    if (freshToken !== token) {
      logForDebugging(
        '[remote-bridge] Trusted-device token changed (cache bust or lazy enrollment); retrying',
      )
      creds =
        (await fetchRemoteCredentialsRaw(
          sessionId,
          baseUrl,
          accessToken,
          timeoutMs,
          freshToken,
        )) ?? creds
    }
  }
  if (!creds) return null
  // Untrusted device is only terminal while the trusted-device gate is on;
  // otherwise it's an ordinary failure.
  if (isTerminalCredentialsFailure(creds)) {
    if (creds.reason === 'untrusted_device' && !isTrustedDeviceGateEnabled())
      return null
    return creds
  }
  return getBridgeBaseUrlOverride()
    ? { ...creds, api_base_url: baseUrl }
    : creds
}

type ArchiveStatus = number | 'timeout' | 'error' | 'no_token'

// Single categorical for BQ `GROUP BY archive_status`. The booleans on
// _teardown predate this and are redundant with it (except archive_timeout,
// which distinguishes ECONNABORTED from other network errors — both map to
// 'network_error' here since the dominant cause in a 1.5s window is timeout).
type ArchiveTelemetryStatus =
  | 'ok'
  | 'skipped_no_token'
  | 'network_error'
  | 'server_4xx'
  | 'server_5xx'

async function archiveSession(
  sessionId: string,
  baseUrl: string,
  accessToken: string | undefined,
  orgUUID: string,
  timeoutMs: number,
): Promise<ArchiveStatus> {
  if (!accessToken) return 'no_token'
  // Archive lives at the compat layer (/v1/sessions/*, not /v1/code/sessions).
  // compat.parseSessionID only accepts TagSession (session_*), so retag cse_*.
  // anthropic-beta + x-organization-uuid are required — without them the
  // compat gateway 404s before reaching the handler.
  //
  // Unlike bridgeMain.ts (which caches compatId in sessionCompatIds to keep
  // in-memory titledSessions/logger keys consistent across a mid-session
  // gate flip), this compatId is only a server URL path segment — no
  // in-memory state. Fresh compute matches whatever the server currently
  // validates: if the gate is OFF, the server has been updated to accept
  // cse_* and we correctly send it.
  const compatId = toCompatSessionId(sessionId)
  try {
    const response = await axios.post(
      `${baseUrl}/v1/sessions/${compatId}/archive`,
      {},
      {
        headers: {
          ...oauthHeaders(accessToken),
          'anthropic-beta': 'ccr-byoc-2025-07-29',
          'x-organization-uuid': orgUUID,
        },
        timeout: timeoutMs,
        validateStatus: () => true,
      },
    )
    logForDebugging(
      `[remote-bridge] Archive ${compatId} status=${response.status}`,
    )
    return response.status
  } catch (err) {
    const msg = errorMessage(err)
    logForDebugging(`[remote-bridge] Archive failed: ${msg}`)
    return axios.isAxiosError(err) && err.code === 'ECONNABORTED'
      ? 'timeout'
      : 'error'
  }
}

/** Bring an archived session back before reconnecting to it. */
async function unarchiveBridgeSession(
  sessionId: string,
  baseUrl: string,
  accessToken: string | undefined,
  orgUUID: string,
  timeoutMs: number,
): Promise<void> {
  if (!accessToken) return
  const compatId = toCompatSessionId(sessionId)
  try {
    const response = await axios.post(
      `${baseUrl}/v1/sessions/${compatId}/unarchive`,
      {},
      {
        headers: {
          ...oauthHeaders(accessToken),
          'anthropic-beta': 'ccr-byoc-2025-07-29',
          'x-organization-uuid': orgUUID,
        },
        timeout: timeoutMs,
        validateStatus: () => true,
      },
    )
    logForDebugging(
      `[remote-bridge] Unarchive ${compatId} status=${response.status}`,
    )
    logForDiagnosticsNoPII(
      'info',
      response.status < 300 || response.status === 409
        ? 'bridge_repl_v2_unarchive_ok'
        : 'bridge_repl_v2_unarchive_failed',
    )
  } catch (err) {
    logForDebugging(`[remote-bridge] Unarchive failed: ${errorMessage(err)}`)
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_unarchive_failed')
  }
}
