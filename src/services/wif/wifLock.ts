// Cross-process lock around token fetches for user_oauth profiles.
import {
  type AccessTokenProvider,
  WorkloadIdentityError,
} from '@anthropic-ai/sdk/lib/credentials/types'
import { dirname } from 'path'
import { logForDebugging } from '../../utils/debug.js'
import { lock } from '../../utils/lockfile.js'
import { logError } from '../../utils/log.js'
import { sleep } from '../../utils/sleep.js'
import { logEvent } from '../analytics/index.js'

const MAX_LOCK_RETRIES = 5

/** Holds a lock on the credentials file's directory while provider runs. */
export function withCredentialsLock(
  provider: AccessTokenProvider,
  credentialsPath: string,
): AccessTokenProvider {
  const lockDir = dirname(credentialsPath)
  return async options => {
    const release = await acquireCredentialsLock(lockDir)
    try {
      logEvent('tengu_wif_user_oauth_lock_acquired', {})
      return await provider(options)
    } finally {
      logEvent('tengu_wif_user_oauth_lock_released', {})
      try {
        await release()
      } catch (error) {
        logError(error)
      }
    }
  }
}

async function acquireCredentialsLock(lockDir: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await lock(lockDir, {
        onCompromised: error =>
          logForDebugging(`WIF credentials lock compromised: ${error}`, {
            level: 'error',
          }),
      })
    } catch (error) {
      if ((error as { code?: string }).code !== 'ELOCKED') throw error
      if (attempt >= MAX_LOCK_RETRIES) {
        logEvent('tengu_wif_user_oauth_lock_retry_limit', { attempt })
        throw new WorkloadIdentityError(
          `Could not acquire credentials lock at ${lockDir} after ${MAX_LOCK_RETRIES} retries`,
        )
      }
      logEvent('tengu_wif_user_oauth_lock_retry', { attempt })
      await sleep(1000 + Math.random() * 1000)
    }
  }
}
