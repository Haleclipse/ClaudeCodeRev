import {
  getMacOsKeychainStorageServiceName,
  getUsername,
} from 'src/utils/secureStorage/macOsKeychainHelpers.js'
import { execaShell } from './safeExeca.js'

export async function maybeRemoveApiKeyFromMacOSKeychainThrows(): Promise<void> {
  if (process.platform === 'darwin') {
    const storageServiceName = getMacOsKeychainStorageServiceName()
    const result = await execaShell(
      `security delete-generic-password -a ${getUsername()} -s "${storageServiceName}"`,
      { reject: false },
    )
    if (result.exitCode !== 0) {
      throw new Error(
        result.stderr
          ? `Failed to delete keychain entry: ${result.stderr}`
          : 'Failed to delete keychain entry',
      )
    }
  }
}

export function normalizeApiKeyForConfig(apiKey: string): string {
  return apiKey.slice(-20)
}
