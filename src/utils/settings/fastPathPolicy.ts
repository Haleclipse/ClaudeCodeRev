/**
 * Settings and policyHelper loading for the entry points that do not go through
 * the CLI's preAction hook.
 */

import { enableConfigs } from '../config.js'
import { applySafeConfigEnvironmentVariables } from '../managedEnv.js'
// Side-effect import; no visible usage.
import '../secureStorage/keychainPrefetch.js'
import { ensureMdmSettingsLoaded } from './mdm/settings.js'
import { hasPolicyHelperOutput, loadPolicyHelper } from './policyHelper.js'
import {
  getBasePolicySettings,
  getBasePolicySettingsOrigin,
} from './settings.js'

let settingsLoaded = false
/** The one helper run of this process; `error` is its failure message. */
let helperRun: { error: string | null } | null = null

export async function ensureFastPathSettingsLoaded(): Promise<void> {
  if (settingsLoaded) return
  settingsLoaded = true
  enableConfigs()
  await ensureMdmSettingsLoaded()
  applySafeConfigEnvironmentVariables()
}

/** Runs the policyHelper once. Returns the message to fail with, or null. */
export async function runFastPathPolicyHelper(): Promise<string | null> {
  if (helperRun) return helperRun.error
  helperRun = { error: null }
  helperRun.error = await loadPolicyHelper(
    getBasePolicySettings(),
    getBasePolicySettingsOrigin(),
  )
  // Its managed settings may bring environment variables of their own
  if (hasPolicyHelperOutput()) applySafeConfigEnvironmentVariables()
  return helperRun.error
}

export async function loadFastPathPolicy(): Promise<string | null> {
  await ensureFastPathSettingsLoaded()
  return runFastPathPolicyHelper()
}

export function resetFastPathPolicyForTesting(): void {
  settingsLoaded = false
  helperRun = null
}
