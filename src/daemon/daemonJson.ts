// daemon.json as a plain object: reading, read-modify-write, and the entry
// lists of the worker kinds.

import { mkdir, readFile } from 'fs/promises'
import { dirname } from 'path'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { isENOENT } from '../utils/errors.js'
import { stripBOM } from '../utils/jsonRead.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { getDaemonConfigPath } from './files.js'

/**
 * daemon.json as a plain object. A missing or blank file, or one that does not
 * hold an object, is `{}`; a file that is not JSON throws.
 */
export async function readDaemonJson(
  configPath?: string,
): Promise<Record<string, any>> {
  const jsonPath = configPath ?? getDaemonConfigPath()
  let raw: string | undefined
  try {
    raw = await readFile(jsonPath, 'utf8')
  } catch (error) {
    if (!isENOENT(error)) throw error
  }
  if (raw === undefined || raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(stripBOM(raw))
  } catch {
    throw new Error(`daemon.json is malformed: ${jsonPath}`)
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, any>
  }
  return {}
}

/**
 * Apply `mutate` to the content of daemon.json and write it back. Nothing is
 * written when `mutate` returns false.
 */
export async function writeDaemonJson(
  mutate: (config: Record<string, any>) => unknown,
  configPath?: string,
): Promise<void> {
  const jsonPath = configPath ?? getDaemonConfigPath()
  const config = await readDaemonJson(jsonPath)
  if ((await mutate(config)) === false) return
  await mkdir(dirname(jsonPath), { recursive: true })
  await atomicWriteFile(jsonPath, jsonStringify(config, null, 2) + '\n')
}

/** A section that lists one entry per directory, as an array of entries. */
export function toDirEntries(section: any): any[] {
  if (Array.isArray(section)) {
    return section.filter(entry => !!entry && typeof entry.dir === 'string')
  }
  if (section && typeof section.dir === 'string') return [section]
  return []
}
