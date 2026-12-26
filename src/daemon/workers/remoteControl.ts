// The `remoteControl` daemon worker and its entries in daemon.json.

import { pickBy } from 'lodash-es'
import { z } from 'zod/v4'
import { getBridgeTokenOverride } from '../../bridge/bridgeConfig.js'
import { BRIDGE_LOGIN_ERROR } from '../../bridge/types.js'
import { withFeatureHealth } from '../../services/analytics/featureHealth.js'
import { EXTERNAL_PERMISSION_MODES } from '../../types/permissions.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { toDirEntries, writeDaemonJson } from '../daemonJson.js'
import { EXIT_CODE_PERMANENT } from '../exitCodes.js'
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
  return withFeatureHealth('daemon_rc_add', async () => {
    let result: 'added' | 'updated' = 'added'
    await writeDaemonJson(config => {
      const entries = toDirEntries(config.remoteControl)
      const index = entries.findIndex(other => other.dir === entry.dir)
      if (index >= 0) {
        const defined = pickBy(entry, value => value !== undefined)
        entries[index] = { ...entries[index], ...defined }
        result = 'updated'
      } else {
        entries.push(entry)
        result = 'added'
      }
      config.remoteControl = entries
    }, configPath)
    return result
  })
}

/** Remove the remote control server of `dir`, if daemon.json has one. */
export async function removeRemoteControlEntry(
  dir: string,
  configPath?: string,
): Promise<void> {
  return withFeatureHealth('daemon_rc_remove', async () => {
    await writeDaemonJson(config => {
      const entries = toDirEntries(config.remoteControl)
      const remaining = entries.filter(other => other.dir !== dir)
      if (remaining.length === entries.length) return false
      if (remaining.length === 0) delete config.remoteControl
      else config.remoteControl = remaining
    }, configPath)
  })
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
