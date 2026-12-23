// The `remoteControl` daemon worker and its entries in daemon.json.

import { mkdir, readFile } from 'fs/promises'
import { pickBy } from 'lodash-es'
import { dirname } from 'path'
import { z } from 'zod/v4'
import { getBridgeTokenOverride } from '../../bridge/bridgeConfig.js'
import { BRIDGE_LOGIN_ERROR } from '../../bridge/types.js'
import { EXTERNAL_PERMISSION_MODES } from '../../types/permissions.js'
import { atomicWriteFile } from '../../utils/atomicWrite.js'
import { isENOENT } from '../../utils/errors.js'
import { safeParseJSON } from '../../utils/json.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { EXIT_CODE_PERMANENT } from '../exitCodes.js'
import { getDaemonConfigPath } from '../files.js'
import type { DaemonWorkerRun } from '../workerRegistry.js'

export const remoteControlEntrySchema = lazySchema(() =>
  z
    .object({
      dir: z.string(),
      name: z.string().optional(),
      spawnMode: z.enum(['same-dir', 'worktree']).default('same-dir'),
      capacity: z.number().int().positive().default(32),
      permissionMode: z.enum(EXTERNAL_PERMISSION_MODES).optional(),
      sandbox: z.boolean().default(false),
      sessionTimeoutSeconds: z.number().int().positive().optional(),
      createSessionOnStart: z.boolean().default(false),
    })
    .strict(),
)

export type RemoteControlEntry = z.infer<
  ReturnType<typeof remoteControlEntrySchema>
>

/** Add a remote control server for a directory, or update the one that has it. */
export async function upsertRemoteControlEntry(
  entry: Partial<RemoteControlEntry> & { dir: string },
  configPath?: string,
): Promise<'added' | 'updated'> {
  const jsonPath = configPath ?? getDaemonConfigPath()
  let config: Record<string, any> = {}
  try {
    const raw = await readFile(jsonPath, 'utf8')
    const parsed = safeParseJSON(raw, false) as any
    if (parsed === null && raw.trim() !== '') {
      throw new Error(`daemon.json is malformed: ${jsonPath}`)
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      config = parsed
    }
  } catch (error) {
    if (!isENOENT(error)) throw error
  }
  const remoteControl = config.remoteControl
  const entries: any[] = Array.isArray(remoteControl)
    ? remoteControl.filter(other => other && typeof other.dir === 'string')
    : remoteControl && typeof remoteControl.dir === 'string'
      ? [remoteControl]
      : []
  const index = entries.findIndex(other => other.dir === entry.dir)
  let result: 'added' | 'updated'
  if (index >= 0) {
    const defined = pickBy(entry, value => value !== undefined)
    entries[index] = { ...entries[index], ...defined }
    result = 'updated'
  } else {
    entries.push(entry)
    result = 'added'
  }
  config.remoteControl = entries
  await mkdir(dirname(jsonPath), { recursive: true })
  await atomicWriteFile(jsonPath, jsonStringify(config, null, 2) + '\n')
  return result
}

/** Remove the remote control server of `dir`, if daemon.json has one. */
export async function removeRemoteControlEntry(
  dir: string,
  configPath?: string,
): Promise<void> {
  const jsonPath = configPath ?? getDaemonConfigPath()
  let config: Record<string, any>
  try {
    const raw = await readFile(jsonPath, 'utf8')
    const parsed = safeParseJSON(raw, false) as any
    if (parsed === null && raw.trim() !== '') {
      throw new Error(`daemon.json is malformed: ${jsonPath}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    config = parsed
  } catch (error) {
    if (isENOENT(error)) return
    throw error
  }
  const remoteControl = config.remoteControl
  const entries: any[] = Array.isArray(remoteControl)
    ? remoteControl.filter(other => other && typeof other.dir === 'string')
    : remoteControl && typeof remoteControl.dir === 'string'
      ? [remoteControl]
      : []
  const remaining = entries.filter(other => other.dir !== dir)
  if (remaining.length === entries.length) return
  if (remaining.length === 0) delete config.remoteControl
  else config.remoteControl = remaining
  await atomicWriteFile(jsonPath, jsonStringify(config, null, 2) + '\n')
}

/** Serve one directory over Remote Control with the headless bridge. */
export const runRemoteControlWorker: DaemonWorkerRun = async (
  config,
  signal,
  log,
  auth,
) => {
  const entry = remoteControlEntrySchema().parse(config)
  const { enableConfigs } = await import('../../utils/config.js')
  enableConfigs()
  const { initializeErrorLogSink } = await import('../../utils/errorLogSink.js')
  const { initializeAnalyticsSink } = await import(
    '../../services/analytics/sink.js'
  )
  initializeErrorLogSink()
  initializeAnalyticsSink()
  const getAccessToken = () => getBridgeTokenOverride() ?? auth.getAccessToken()
  if (!getAccessToken()) {
    log(BRIDGE_LOGIN_ERROR)
    process.exit(1)
  }
  const { runBridgeHeadless, BridgeHeadlessPermanentError } = await import(
    '../../bridge/bridgeMain.js'
  )
  try {
    await runBridgeHeadless(
      {
        dir: entry.dir,
        name: entry.name,
        spawnMode: entry.spawnMode,
        capacity: entry.capacity,
        permissionMode: entry.permissionMode,
        sandbox: entry.sandbox,
        createSessionOnStart: entry.createSessionOnStart,
        getAccessToken,
        onAuth401: auth.reportAuth401,
        log,
      },
      signal,
    )
  } catch (error) {
    if (error instanceof BridgeHeadlessPermanentError) {
      log(error.message)
      process.exit(EXIT_CODE_PERMANENT)
    }
    throw error
  }
}
