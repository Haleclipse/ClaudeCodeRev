/**
 * policyHelper: an admin-configured executable that computes managed settings
 * at startup, and again on an interval when the config asks for it.
 */

import { isAbsolute } from 'path'
import { z } from 'zod/v4'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../../services/analytics/featureHealth.js'
import { logForDebugging } from '../debug.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { safeParseJSON } from '../json.js'
import { lazySchema } from '../lazySchema.js'
import { logError } from '../log.js'
import { getPlatform } from '../platform.js'
import { createSignal } from '../signal.js'
import { clone } from '../slowOperations.js'
import { resetSettingsCache } from './settingsCache.js'
import type { PolicySettingsOrigin } from './settingsCascade.js'
import { settingsChanged } from './settingsChanged.js'
import { type SettingsJson, SettingsSchema } from './types.js'
import {
  filterInvalidSettingsEntries,
  type ValidationError,
} from './validation.js'

/** Emitted after a periodic refresh replaces the helper's output. */
export const policyHelperRefreshed = createSignal()

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_STDOUT_BYTES = 1024 * 1024

const PolicyHelperOutputSchema = lazySchema(() =>
  z.looseObject({
    managedSettings: z.unknown().optional(),
    claudeMd: z.string().optional(),
    appendSystemPrompt: z.string().optional(),
  }),
)

/** Path of the memory entry that carries the helper's claudeMd. */
export const POLICY_HELPER_MEMORY_PATH = '<policyHelper>'

type PolicyHelperConfig = NonNullable<SettingsJson['policyHelper']>

type PolicyHelperOutput = {
  managedSettings?: SettingsJson
  claudeMd?: string
  appendSystemPrompt?: string
}

type PolicyHelperRun =
  | { output: PolicyHelperOutput; warnings: ValidationError[] }
  | {
      error: string
      code:
        | 'exit_nonzero'
        | 'oversize'
        | 'parse_failed'
        | 'envelope_invalid'
        | 'schema_rejected'
    }

let applied: {
  config: PolicyHelperConfig
  output: PolicyHelperOutput
  warnings: ValidationError[]
} | null = null
let hasRun = false
let refreshTimer: ReturnType<typeof setInterval> | null = null
let isRefreshing = false

const ADMIN_ORIGINS: ReadonlySet<PolicySettingsOrigin> = new Set([
  'plist',
  'hklm',
  'file',
] as const)

/**
 * Runs the helper named by the base policy settings, once per process; later
 * calls return null. A config delivered by any other source than plist, HKLM or
 * the managed settings file is ignored. Returns the message to fail startup
 * with, or null.
 */
export async function loadPolicyHelper(
  settings: SettingsJson | null,
  origin: PolicySettingsOrigin | null,
): Promise<string | null> {
  if (hasRun) return null
  hasRun = true
  const config = settings?.policyHelper
  if (!config) return null
  if (origin === null || !ADMIN_ORIGINS.has(origin)) {
    logForDebugging(
      `policyHelper ignored: delivered via non-admin source '${origin ?? 'unknown'}'`,
      { level: 'warn' },
    )
    return null
  }
  const pathError = validatePolicyHelperPath(config.path)
  if (pathError) {
    logFeatureBad('settings_policy_helper', 'bad_path')
    return `policyHelper failed: ${pathError}`
  }
  const run = await executePolicyHelper(config)
  if ('error' in run) {
    logFeatureBad('settings_policy_helper', run.code)
    return `policyHelper failed: ${run.error}`
  }
  applied = { config, output: run.output, warnings: run.warnings }
  resetSettingsCache()
  startPolicyHelperRefresh(config)
  logForDebugging(
    `policyHelper applied (keys: ${Object.keys(run.output).join(',')})`,
    { level: 'debug' },
  )
  logFeatureOk('settings_policy_helper')
  return null
}

export function getPolicyHelperManagedSettings(): SettingsJson | null {
  return applied?.output.managedSettings ?? null
}

export function getPolicyHelperClaudeMd(): string | null {
  return applied?.output.claudeMd ?? null
}

export function getPolicyHelperAppendSystemPrompt(): string | null {
  return applied?.output.appendSystemPrompt ?? null
}

export function hasPolicyHelperOutput(): boolean {
  return applied !== null
}

/** Entries of the helper's managedSettings that failed validation. */
export function getPolicyHelperWarnings(): ValidationError[] {
  return applied?.warnings ?? []
}

async function executePolicyHelper(
  config: PolicyHelperConfig,
): Promise<PolicyHelperRun> {
  const timeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const { stdout, stderr, code, error } = await execFileNoThrowWithCwd(
    config.path,
    [],
    {
      timeout,
      cwd: undefined,
      maxBuffer: MAX_STDOUT_BYTES + 1,
      env: { ...process.env, CLAUDE_CODE_VERSION: MACRO.VERSION },
    },
  )
  if (stderr) {
    logForDebugging(`policyHelper stderr: ${stderr}`, { level: 'debug' })
  }
  if (code !== 0) {
    return {
      error: `exited with code ${code}: ${stderr || stdout || error || ''}`,
      code: 'exit_nonzero',
    }
  }
  if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
    return {
      error: `stdout exceeded ${MAX_STDOUT_BYTES} bytes`,
      code: 'oversize',
    }
  }
  const parsed = safeParseJSON(stdout, false)
  if (parsed === null || typeof parsed !== 'object') {
    return { error: 'stdout is not a JSON object', code: 'parse_failed' }
  }
  const envelope = PolicyHelperOutputSchema().safeParse(parsed)
  if (!envelope.success) {
    return {
      error: `invalid envelope: ${envelope.error.message}`,
      code: 'envelope_invalid',
    }
  }
  const output: PolicyHelperOutput = {}
  let warnings: ValidationError[] = []
  if (envelope.data.managedSettings !== undefined) {
    const data = clone(envelope.data.managedSettings)
    warnings = filterInvalidSettingsEntries(data, 'policyHelper')
    for (const warning of warnings) {
      logForDebugging(`policyHelper: ${warning.message}`, { level: 'warn' })
    }
    const result = SettingsSchema().safeParse(data)
    if (!result.success) {
      return {
        error: `managedSettings rejected: ${result.error.message}`,
        code: 'schema_rejected',
      }
    }
    // A policyHelper key in the output is dropped
    const { policyHelper: _, ...managedSettings } = result.data
    output.managedSettings = managedSettings
  }
  if (envelope.data.claudeMd !== undefined) {
    output.claudeMd = envelope.data.claudeMd
  }
  if (envelope.data.appendSystemPrompt !== undefined) {
    output.appendSystemPrompt = envelope.data.appendSystemPrompt
  }
  return { output, warnings }
}

function validatePolicyHelperPath(path: string): string | null {
  if (!isAbsolute(path)) return `path must be absolute: ${path}`
  if (getPlatform() === 'windows' && !path.toLowerCase().endsWith('.exe')) {
    return `path must end in .exe on Windows: ${path}`
  }
  return null
}

// One run at a time; a failed refresh keeps the current output
function startPolicyHelperRefresh(config: PolicyHelperConfig): void {
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
  const interval = config.refreshIntervalMs ?? 0
  if (interval <= 0) return
  refreshTimer = setInterval(
    (config: PolicyHelperConfig) => {
      if (isRefreshing) return
      isRefreshing = true
      void executePolicyHelper(config)
        .then(run => {
          if ('error' in run) {
            logForDebugging(
              `policyHelper refresh failed (retaining current policy): ${run.error}`,
              { level: 'warn' },
            )
            logFeatureSad('settings_policy_helper', 'refresh_failed')
            return
          }
          if (applied) {
            applied.output = run.output
            applied.warnings = run.warnings
            resetSettingsCache()
            try {
              settingsChanged.emit('policySettings')
              policyHelperRefreshed.emit()
            } catch (error) {
              logError(error)
            }
          }
        })
        .finally(() => {
          isRefreshing = false
        })
    },
    interval,
    config,
  )
  refreshTimer.unref?.()
}
