// The `assistant` entries of daemon.json.

import { mkdir, readFile } from 'fs/promises'
import { dirname } from 'path'
import { z } from 'zod/v4'
import { atomicWriteFile } from '../../utils/atomicWrite.js'
import { isENOENT } from '../../utils/errors.js'
import { safeParseJSON } from '../../utils/json.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { getDaemonConfigPath } from '../files.js'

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
  const assistant = config.assistant
  const entries: any[] = Array.isArray(assistant)
    ? assistant.filter(entry => typeof entry?.dir === 'string')
    : assistant && typeof assistant.dir === 'string'
      ? [assistant]
      : []
  const next = name ? { dir, name } : { dir }
  const index = entries.findIndex(entry => entry.dir === dir)
  let result: 'added' | 'updated'
  if (index >= 0) {
    entries[index] = { ...entries[index], ...next }
    result = 'updated'
  } else {
    entries.push(next)
    result = 'added'
  }
  config.assistant = entries
  await mkdir(dirname(jsonPath), { recursive: true })
  await atomicWriteFile(jsonPath, jsonStringify(config, null, 2) + '\n')
  return result
}

/** Remove the assistant of `dir`, if daemon.json has one. */
export async function removeAssistantEntry(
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
  const assistant = config.assistant
  const entries: any[] = Array.isArray(assistant)
    ? assistant.filter(entry => typeof entry?.dir === 'string')
    : assistant && typeof assistant.dir === 'string'
      ? [assistant]
      : []
  const remaining = entries.filter(entry => entry.dir !== dir)
  if (remaining.length === entries.length) return
  if (remaining.length === 0) delete config.assistant
  else config.assistant = remaining
  await atomicWriteFile(jsonPath, jsonStringify(config, null, 2) + '\n')
}
