// Vendored from the Anthropic TypeScript SDK: in-memory access token cache.
import { nowAsSeconds } from './runtime.js'
import {
  type AccessToken,
  type AccessTokenProvider,
  ADVISORY_REFRESH_BACKOFF_IN_SECONDS,
  ADVISORY_REFRESH_THRESHOLD_IN_SECONDS,
  MANDATORY_REFRESH_THRESHOLD_IN_SECONDS,
} from './types.js'

export class TokenCache {
  private provider: AccessTokenProvider
  private cached: AccessToken | null = null
  private pendingRefresh: Promise<AccessToken> | null = null
  private nextForce = false
  private lastAdvisoryError = 0
  private onAdvisoryRefreshError?: (error: unknown) => void

  constructor(
    provider: AccessTokenProvider,
    onAdvisoryRefreshError?: (error: unknown) => void,
  ) {
    this.provider = provider
    this.onAdvisoryRefreshError = onAdvisoryRefreshError
  }

  async getToken(): Promise<string> {
    const force = this.nextForce
    this.nextForce = false
    const cached = this.cached
    if (force || cached == null) return (await this.refresh(force)).token
    if (cached.expiresAt == null) return cached.token
    const remaining = cached.expiresAt - nowAsSeconds()
    if (remaining > ADVISORY_REFRESH_THRESHOLD_IN_SECONDS) return cached.token
    if (remaining > MANDATORY_REFRESH_THRESHOLD_IN_SECONDS) {
      this.backgroundRefresh()
      return cached.token
    }
    return (await this.refresh()).token
  }

  invalidate(): void {
    this.cached = null
    this.nextForce = true
  }

  private refresh(force = false): Promise<AccessToken> {
    if (this.pendingRefresh && !force) return this.pendingRefresh
    return this.doRefresh(force)
  }

  private backgroundRefresh(): void {
    if (this.pendingRefresh) return
    if (
      nowAsSeconds() - this.lastAdvisoryError <
      ADVISORY_REFRESH_BACKOFF_IN_SECONDS
    ) {
      return
    }
    this.doRefresh().catch(error => {
      this.lastAdvisoryError = nowAsSeconds()
      this.onAdvisoryRefreshError?.(error)
    })
  }

  private doRefresh(force = false): Promise<AccessToken> {
    this.pendingRefresh = this.provider(
      force ? { forceRefresh: true } : undefined,
    ).then(
      token => {
        this.cached = token
        this.pendingRefresh = null
        return token
      },
      error => {
        this.pendingRefresh = null
        throw error
      },
    )
    return this.pendingRefresh
  }
}
