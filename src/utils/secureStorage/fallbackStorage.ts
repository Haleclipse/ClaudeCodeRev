import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../../services/analytics/featureHealth.js'
import type { SecureStorage, SecureStorageData } from './types.js'
import { mutateSecureStorage } from './writeLock.js'

/**
 * Creates a fallback storage that tries to use the primary storage first,
 * and if that fails, falls back to the secondary storage
 */
export function createFallbackStorage(
  primary: SecureStorage,
  secondary: SecureStorage,
): SecureStorage {
  const storage = {
    name: `${primary.name}-with-${secondary.name}-fallback`,
    read(): SecureStorageData {
      const result = primary.read()
      if (result !== null && result !== undefined) {
        return result
      }
      return secondary.read() || {}
    },
    async readAsync(): Promise<SecureStorageData | null> {
      const result = await primary.readAsync()
      if (result !== null && result !== undefined) {
        return result
      }
      return (await secondary.readAsync()) || {}
    },
    invalidateCache(): void {
      primary.invalidateCache?.()
      secondary.invalidateCache?.()
    },
    mutate(
      updater: (current: SecureStorageData) => SecureStorageData,
    ): Promise<{ success: boolean; warning?: string }> {
      return mutateSecureStorage(storage, updater)
    },
    async update(
      data: SecureStorageData,
    ): Promise<{ success: boolean; warning?: string }> {
      // Capture state before update
      const primaryDataBefore = await primary.readAsync()

      const result: {
        success: boolean
        warning?: string
        transient?: boolean
      } = await primary.update(data)

      if (result.success) {
        // Delete secondary when migrating to primary for the first time
        // This preserves credentials when sharing .claude between host and containers
        // See: https://github.com/anthropics/claude-code/issues/1414
        if (primaryDataBefore === null) {
          await secondary.delete()
        }
        logFeatureOk('secure_storage_credentials_write')
        return result
      }

      // A primary write that timed out is not retried on the secondary storage
      if (result.transient) {
        logFeatureSad(
          'secure_storage_credentials_write',
          'primary_transient_skip_fallback',
        )
        return result
      }

      const fallbackResult = await secondary.update(data)

      if (fallbackResult.success) {
        // Primary write failed but primary may still hold an *older* valid
        // entry. read() prefers primary whenever it returns non-null, so that
        // stale entry would shadow the fresh data we just wrote to secondary —
        // e.g. a refresh token the server has already rotated away, causing a
        // /login loop (#30337). Best-effort delete; if this also fails the
        // user's keychain is in a bad state we can't fix from here.
        if (primaryDataBefore !== null) {
          await primary.delete()
        }
        logFeatureSad(
          'secure_storage_credentials_write',
          'plaintext_fallback_used',
        )
        return {
          success: true,
          warning: fallbackResult.warning,
        }
      }

      logFeatureBad(
        'secure_storage_credentials_write',
        'primary_and_fallback_failed',
      )
      return { success: false }
    },
    async delete(): Promise<boolean> {
      const secondaryHadData = (await secondary.readAsync()) !== null
      const [primarySuccess, secondarySuccess] = await Promise.all([
        primary.delete(),
        secondary.delete(),
      ])

      // A failed primary delete still counts as success when the secondary
      // held data and its delete succeeded
      return primarySuccess || (secondaryHadData && secondarySuccess)
    },
  } satisfies SecureStorage
  return storage
}
