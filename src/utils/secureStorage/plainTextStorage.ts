import { chmod } from 'fs/promises'
import { join } from 'path'
import { atomicWriteFile } from '../atomicWrite.js'
import { getErrnoCode } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import { getSecureStorageConfigDir } from './macOsKeychainHelpers.js'
import type { SecureStorage, SecureStorageData } from './types.js'
import { mutateSecureStorage } from './writeLock.js'

function getStoragePath(): { storageDir: string; storagePath: string } {
  const storageDir = getSecureStorageConfigDir()
  const storageFileName = '.credentials.json'
  return { storageDir, storagePath: join(storageDir, storageFileName) }
}

export const plainTextStorage = {
  name: 'plaintext',
  read(): SecureStorageData | null {
    // sync IO: called from sync context (SecureStorage interface)
    const { storagePath } = getStoragePath()
    try {
      const data = getFsImplementation().readFileSync(storagePath, {
        encoding: 'utf8',
      })
      return jsonParse(data)
    } catch {
      return null
    }
  },
  async readAsync(): Promise<SecureStorageData | null> {
    const { storagePath } = getStoragePath()
    try {
      const data = await getFsImplementation().readFile(storagePath, {
        encoding: 'utf8',
      })
      return jsonParse(data)
    } catch {
      return null
    }
  },
  mutate(
    updater: (current: SecureStorageData) => SecureStorageData,
  ): Promise<{ success: boolean; warning?: string }> {
    return mutateSecureStorage(plainTextStorage, updater)
  },
  async update(
    data: SecureStorageData,
  ): Promise<{ success: boolean; warning?: string }> {
    try {
      const { storageDir, storagePath } = getStoragePath()
      await getFsImplementation().mkdir(storageDir)

      await atomicWriteFile(storagePath, jsonStringify(data), 0o600)
      await chmod(storagePath, 0o600)
      return {
        success: true,
        warning: 'Warning: Storing credentials in plaintext.',
      }
    } catch {
      return { success: false }
    }
  },
  async delete(): Promise<boolean> {
    const { storagePath } = getStoragePath()
    try {
      await getFsImplementation().unlink(storagePath)
      return true
    } catch (e: unknown) {
      const code = getErrnoCode(e)
      if (code === 'ENOENT') {
        return true
      }
      return false
    }
  },
} satisfies SecureStorage
