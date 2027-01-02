import { AsyncLocalStorage } from 'async_hooks'
import { mkdir } from 'fs/promises'
import { join } from 'path'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { lock } from '../lockfile.js'
import { withResolvers } from '../withResolvers.js'
import { getSecureStorageConfigDir } from './macOsKeychainHelpers.js'
import type { SecureStorage, SecureStorageData } from './types.js'

// Set while the callback of a lock holder runs, so nested calls run directly
const writeLockHeld = new AsyncLocalStorage<boolean>()

// Resolves when the previous writer in this process is done
let previousWrite: Promise<void> = Promise.resolve()

/**
 * Runs `fn` holding the credential write lock: writers in this process queue
 * up, then take a file lock on `<credential dir>/.storage-write`.
 */
async function withStorageWriteLock<T>(
  fn: () => T | Promise<T>,
): Promise<T> {
  if (writeLockHeld.getStore()) return fn()
  const previous = previousWrite
  const current = withResolvers<void>()
  previousWrite = current.promise
  try {
    await previous
    const storageDir = getSecureStorageConfigDir()
    await mkdir(storageDir, { recursive: true })
    const release = await lock(join(storageDir, '.storage-write'), {
      realpath: false,
      retries: { retries: 10, minTimeout: 100, maxTimeout: 1000 },
      stale: 15000,
      onCompromised: error =>
        logForDebugging(
          `[secureStorage] write lock compromised: ${errorMessage(error)}`,
          { level: 'warn' },
        ),
    })
    try {
      return await writeLockHeld.run(true, fn)
    } finally {
      await release().catch(error =>
        logForDebugging(
          `[secureStorage] write lock release failed: ${errorMessage(error)}`,
          { level: 'warn' },
        ),
      )
    }
  } finally {
    current.resolve()
  }
}

/**
 * Read-modify-write of the credential store under the write lock. The cache is
 * dropped before reading; `updater` returns its argument to skip the write.
 */
export function mutateSecureStorage(
  storage: SecureStorage,
  updater: (current: SecureStorageData) => SecureStorageData,
): Promise<{ success: boolean; warning?: string }> {
  return withStorageWriteLock(async () => {
    storage.invalidateCache?.()
    const current = (await storage.readAsync()) ?? {}
    const next = updater(current)
    return next === current ? { success: true } : await storage.update(next)
  })
}
