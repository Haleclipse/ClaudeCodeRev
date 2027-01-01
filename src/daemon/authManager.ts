// OAuth for the daemon: the supervisor holds and refreshes the token and passes
// it to its workers over IPC.

import type { ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { join } from 'path'
import { getConfigFs } from '../utils/configFs.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { isENOENT } from '../utils/errors.js'
import { jsonStringify } from '../utils/slowOperations.js'

/** The token of the signed-in account, as handed to workers. */
export type AuthSnapshot = {
  accessToken: string
  scopes: string[]
  subscriptionType: string | null
  rateLimitTier: string | null
}

/** What a worker uses to get tokens. */
export type WorkerAuthClient = {
  getAccessToken(): string | undefined
  reportAuth401(failedToken: string): Promise<boolean>
}

export type AuthManager = ReturnType<typeof createAuthManager>

/** A token with more lifetime than this left counts as still valid. */
const FRESH_TOKEN_MARGIN_MS = 300000
/** How long before expiry the proactive refresh runs. */
const REFRESH_LEAD_MS = 240000
/** Pause between two re-authentication notifications. */
const REAUTH_COOLDOWN_MS = 300000
/** How often the keychain is read while there is no token. */
const KEYCHAIN_RECHECK_MS = 30000
const MAX_REFRESH_DELAY_MS = 86400000

function isAuthResultMessage(
  message: unknown,
): message is
  | { type: 'token_update'; accessToken: string }
  | { type: 'auth_401_result'; requestId: string; refreshed: boolean } {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    (message.type === 'token_update' || message.type === 'auth_401_result')
  )
}

function isAuth401Message(
  message: unknown,
): message is { type: 'auth_401'; failedToken: string; requestId: string } {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'auth_401'
  )
}

/**
 * The supervisor's side. Refreshes the token ahead of expiry and pushes every
 * new one to the attached workers; when it cannot be refreshed, asks the user
 * to sign in again and watches the keychain.
 */
export function createAuthManager(
  signal: AbortSignal,
  log: (message: string) => void,
  hasOAuthConsumer: () => boolean = () => true,
) {
  let snapshot: AuthSnapshot | undefined
  let thirdPartyProvider = false
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  const workers = new Set<ChildProcess>()
  let recheckTimer: ReturnType<typeof setInterval> | null = null
  let authModule: Promise<typeof import('../utils/auth.js')> | null = null

  function loadAuth() {
    return (authModule ??= import('../utils/auth.js'))
  }

  function broadcastToken(accessToken: string) {
    const message = { type: 'token_update', accessToken }
    for (const worker of workers) {
      try {
        worker.send(message)
      } catch {}
    }
  }

  async function readTokens() {
    const auth = await loadAuth()
    const tokens = await auth.getClaudeAIOAuthTokensAsync()
    if (tokens?.accessToken && tokens.accessToken !== snapshot?.accessToken) {
      snapshot = {
        accessToken: tokens.accessToken,
        scopes: tokens.scopes,
        subscriptionType: tokens.subscriptionType ?? null,
        rateLimitTier: tokens.rateLimitTier ?? null,
      }
      broadcastToken(snapshot.accessToken)
    }
    scheduleRefresh(tokens?.expiresAt ?? null)
  }

  let rejectedToken: string | undefined

  function startKeychainRecheck(failedToken?: string) {
    rejectedToken = failedToken
    if (recheckTimer || signal.aborted) return
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    log('auth: no token found, will re-check keychain every 30s')
    const recheck = function () {
      loadAuth()
        .then(async auth => {
          auth.clearOAuthTokenCache()
          const tokens = await auth.getClaudeAIOAuthTokensAsync()
          let recovered: string | undefined
          if (
            tokens?.accessToken &&
            tokens.accessToken !== rejectedToken &&
            tokens.expiresAt &&
            tokens.expiresAt > Date.now()
          ) {
            recovered = 'auth: token found via keychain re-check'
          } else if (
            tokens?.refreshToken &&
            (await auth.checkAndRefreshOAuthTokenIfNeeded())
          ) {
            recovered = 'auth: token refreshed via keychain re-check retry'
          }
          if (recovered) {
            await readTokens()
            if (snapshot && recheckTimer) {
              clearInterval(recheckTimer)
              recheckTimer = null
              log(recovered)
            }
          }
        })
        .catch(error => log(`auth: keychain re-check error: ${error}`))
    }
    recheckTimer = setInterval(recheck, KEYCHAIN_RECHECK_MS)
    recheckTimer.unref()
  }

  function scheduleRefresh(expiresAt: number | null) {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    if (!expiresAt || signal.aborted) return
    const delay = Math.min(
      Math.max(expiresAt - Date.now() - REFRESH_LEAD_MS, 5000),
      MAX_REFRESH_DELAY_MS,
    )
    log(`auth: scheduling proactive refresh in ${Math.round(delay / 1000)}s`)
    refreshTimer = setTimeout(refresh, delay)
    refreshTimer.unref()
  }

  async function refresh() {
    if (signal.aborted) return
    try {
      log('auth: proactive refresh starting')
      const auth = await loadAuth()
      const previousToken = snapshot?.accessToken
      const refreshed = await auth.checkAndRefreshOAuthTokenIfNeeded()
      auth.clearOAuthTokenCache()
      const tokens = await auth.getClaudeAIOAuthTokensAsync()
      const expiresAt = tokens?.expiresAt ?? null
      const fresh =
        expiresAt === null || expiresAt > Date.now() + FRESH_TOKEN_MARGIN_MS
      if (
        tokens?.accessToken &&
        (refreshed || tokens.accessToken !== previousToken || fresh) &&
        (expiresAt === null || expiresAt > Date.now() + REFRESH_LEAD_MS)
      ) {
        await readTokens()
        log(
          refreshed
            ? 'auth: proactive refresh succeeded'
            : 'auth: token still valid (cross-process refresh or not yet due)',
        )
        return
      }
      // The current token still works: try again in about a minute
      if (tokens?.accessToken && expiresAt !== null && expiresAt > Date.now()) {
        log('auth: proactive refresh failed, retrying in ~60s (token still valid)')
        scheduleRefresh(Date.now() + 60000 + REFRESH_LEAD_MS)
        return
      }
      log('auth: proactive refresh failed, signalling re-auth required')
      const failedToken = tokens?.accessToken ?? previousToken
      snapshot = undefined
      await requestReauth()
      startKeychainRecheck(failedToken)
    } catch (error) {
      log(`auth: proactive refresh error: ${error}`)
      scheduleRefresh(Date.now() + 60000 + REFRESH_LEAD_MS)
    }
  }

  async function handle401(failedToken: string) {
    if (thirdPartyProvider) {
      log('auth: 401 ignored (3P provider active, no OAuth)')
      return false
    }
    log('auth: handling 401')
    const auth = await loadAuth()
    const recovered = await auth.handleOAuth401Error(failedToken)
    if (recovered) {
      auth.clearOAuthTokenCache()
      await readTokens()
      log('auth: 401 recovery succeeded')
      return true
    }
    log('auth: 401 recovery failed, signalling re-auth required')
    snapshot = undefined
    await requestReauth()
    auth.clearOAuthTokenCache()
    const tokens = await auth.getClaudeAIOAuthTokensAsync()
    if (
      tokens?.accessToken !== undefined &&
      tokens.accessToken !== failedToken
    ) {
      await readTokens()
      return true
    }
    startKeychainRecheck(failedToken)
    return false
  }

  let pendingReauth: Promise<void> | null = null

  function requestReauth() {
    if (pendingReauth) return pendingReauth
    pendingReauth = reauthenticate().finally(() => {
      pendingReauth = null
    })
    return pendingReauth
  }

  async function reauthenticate() {
    const auth = await loadAuth()
    if (auth.getAnthropicApiKey()) {
      log('auth: browser login skipped (API key auth available)')
      return
    }
    if (auth.isUsing3PServices() && !hasOAuthConsumer()) {
      log('auth: browser login skipped (3P provider, no OAuth-consuming worker)')
      return
    }
    const configDir = getClaudeConfigHomeDir()
    const cooldownPath = join(configDir, 'daemon-auth-cooldown')
    const statusPath = join(configDir, 'daemon-auth-status.json')
    try {
      const raw = await getConfigFs().read(cooldownPath)
      const notifiedAt = parseInt(raw, 10)
      if (
        !Number.isNaN(notifiedAt) &&
        Date.now() - notifiedAt < REAUTH_COOLDOWN_MS
      ) {
        log('auth: browser login skipped (cooldown)')
        return
      }
    } catch (error) {
      if (!isENOENT(error)) log(`auth: cooldown read error: ${error}`)
    }
    try {
      await getConfigFs().mkdir(configDir)
      await getConfigFs().write(cooldownPath, String(Date.now()))
    } catch (error) {
      log(`auth: cooldown write error: ${error}`)
    }
    try {
      const { execFileNoThrow } = await import('../utils/execFileNoThrow.js')
      void execFileNoThrow('osascript', [
        '-e',
        'display notification "Your Claude assistant needs re-authentication" with title "Claude"',
      ])
    } catch {}
    try {
      await getConfigFs().write(
        statusPath,
        jsonStringify({ status: 'auth_required', since: Date.now() }),
      )
    } catch (error) {
      log(`auth: status write error: ${error}`)
    }
    log(
      'auth: headless daemon cannot complete OAuth — run `claude auth login` to refresh',
    )
  }

  function onWorkerMessage(message: unknown) {
    if (!isAuth401Message(message)) return
    handle401(message.failedToken)
      .then(refreshed => {
        for (const worker of workers) {
          try {
            const result = {
              type: 'auth_401_result',
              refreshed,
              requestId: message.requestId,
            }
            worker.send(result)
          } catch {}
        }
      })
      .catch(error => {
        log(`auth: 401 handler error: ${error}`)
        for (const worker of workers) {
          try {
            const result = {
              type: 'auth_401_result',
              refreshed: false,
              requestId: message.requestId,
            }
            worker.send(result)
          } catch {}
        }
      })
  }

  function attachWorker(worker: ChildProcess) {
    workers.add(worker)
    worker.on('message', onWorkerMessage)
    if (snapshot) {
      try {
        const message = {
          type: 'token_update',
          accessToken: snapshot.accessToken,
        }
        worker.send(message)
      } catch {}
    }
  }

  function detachWorker(worker: ChildProcess) {
    worker.removeListener('message', onWorkerMessage)
    workers.delete(worker)
  }

  const ready = (async () => {
    if (signal.aborted) return
    try {
      const auth = await loadAuth()
      const tokens = await auth.getClaudeAIOAuthTokensAsync()
      if (!tokens?.accessToken && auth.isUsing3PServices()) {
        thirdPartyProvider = true
        log('auth: 3P provider active, skipping OAuth refresh loop')
        return
      }
      if (tokens?.accessToken) {
        snapshot = {
          accessToken: tokens.accessToken,
          scopes: tokens.scopes,
          subscriptionType: tokens.subscriptionType ?? null,
          rateLimitTier: tokens.rateLimitTier ?? null,
        }
        scheduleRefresh(tokens.expiresAt ?? null)
      }
      await auth.checkAndRefreshOAuthTokenIfNeeded()
      await readTokens()
    } catch (error) {
      log(`auth: init error: ${error}`)
    }
  })()
  void ready.then(() => {
    if (signal.aborted || snapshot || thirdPartyProvider) return
    startKeychainRecheck()
  })
  signal.addEventListener(
    'abort',
    () => {
      if (refreshTimer) {
        clearTimeout(refreshTimer)
        refreshTimer = null
      }
      if (recheckTimer) {
        clearInterval(recheckTimer)
        recheckTimer = null
      }
    },
    { once: true },
  )
  return {
    ready,
    getAccessToken() {
      return snapshot?.accessToken
    },
    getAuthSnapshot() {
      return snapshot
    },
    attachWorker,
    detachWorker,
    dispose,
    [Symbol.dispose]: dispose,
  }

  function dispose() {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    if (recheckTimer) {
      clearInterval(recheckTimer)
      recheckTimer = null
    }
    for (const worker of workers) {
      worker.removeListener('message', onWorkerMessage)
    }
    workers.clear()
  }
}

/**
 * The worker's side: tokens pushed by the supervisor over IPC, and 401s
 * reported back to it. Without an IPC channel it uses the local auth functions.
 */
export function createWorkerAuthClient(
  initialAccessToken?: string,
): WorkerAuthClient {
  if (typeof process.send === 'function') {
    let accessToken = initialAccessToken
    process.on('message', message => {
      if (!isAuthResultMessage(message)) return
      if (message.type === 'token_update') accessToken = message.accessToken
    })
    const pending = new Map<
      string,
      {
        resolve: (refreshed: boolean) => void
        timer: ReturnType<typeof setTimeout>
      }
    >()
    function expire(requestId: string) {
      const request = pending.get(requestId)
      if (request) {
        pending.delete(requestId)
        request.resolve(false)
      }
    }
    process.on('message', message => {
      if (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        message.type === 'auth_401_result'
      ) {
        const result = message as unknown as {
          requestId: string
          refreshed: boolean
        }
        const request = pending.get(result.requestId)
        if (request) {
          clearTimeout(request.timer)
          pending.delete(result.requestId)
          request.resolve(result.refreshed)
        }
      }
    })
    process.channel?.unref()
    return {
      getAccessToken() {
        return accessToken
      },
      reportAuth401(failedToken: string) {
        const requestId = randomUUID()
        const message = { type: 'auth_401', failedToken, requestId }
        return new Promise<boolean>(resolve => {
          const timer = setTimeout(expire, 30000, requestId)
          timer.unref()
          pending.set(requestId, { resolve, timer })
          try {
            process.send!(message)
          } catch {
            clearTimeout(timer)
            pending.delete(requestId)
            resolve(false)
          }
        })
      },
    }
  }

  let authModule: typeof import('../utils/auth.js') | null = null
  async function loadAuth() {
    return (authModule ??= await import('../utils/auth.js'))
  }
  void loadAuth()
  return {
    getAccessToken() {
      return authModule?.getClaudeAIOAuthTokens()?.accessToken
    },
    async reportAuth401(failedToken: string) {
      return (await loadAuth()).handleOAuth401Error(failedToken)
    },
  }
}
