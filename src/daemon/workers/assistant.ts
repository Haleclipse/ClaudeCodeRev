// The `assistant` entries of daemon.json.

import { z } from 'zod/v4'
// Side-effect import; no visible usage.
import '../../bridge/bridgeConfig.js'
import { withFeatureHealth } from '../../services/analytics/featureHealth.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { toDirEntries, writeDaemonJson } from '../daemonJson.js'

export const assistantEntrySchema = lazySchema(() =>
  z
    .object({
      dir: z.string(),
      name: z.string().optional(),
      userIdleMinutes: z.number().positive().default(5),
      cronHorizonMinutes: z.number().positive().default(10),
    })
    .strict(),
)

/** Add an assistant for `dir`, or update the one that has it. */
export async function upsertAssistantEntry(
  dir: string,
  configPath?: string,
  name?: string,
): Promise<'added' | 'updated'> {
  return withFeatureHealth('daemon_assistant_add', async () => {
    let result: 'added' | 'updated' = 'added'
    await writeDaemonJson(config => {
      const entries = toDirEntries(config.assistant)
      const next = name ? { dir, name } : { dir }
      const index = entries.findIndex(entry => entry.dir === dir)
      if (index >= 0) {
        entries[index] = { ...entries[index], ...next }
        result = 'updated'
      } else {
        entries.push(next)
        result = 'added'
      }
      config.assistant = entries
    }, configPath)
    return result
  })
}

/** Remove the assistant of `dir`, if daemon.json has one. */
export async function removeAssistantEntry(
  dir: string,
  configPath?: string,
): Promise<void> {
  return withFeatureHealth('daemon_assistant_remove', async () => {
    await writeDaemonJson(config => {
      const entries = toDirEntries(config.assistant)
      const remaining = entries.filter(entry => entry.dir !== dir)
      if (remaining.length === entries.length) return false
      if (remaining.length === 0) delete config.assistant
      else config.assistant = remaining
    }, configPath)
  })
}
