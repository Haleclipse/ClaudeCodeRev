/**
 * Markers of the plugin versions running sessions use: each session writes
 * <version>/.in_use/<pid>. The orphan cleanup skips versions with a live
 * marker; the refresh of a stale cached version waits while another session
 * has one.
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { z } from 'zod'
import { logForDebugging } from '../debug.js'
import { isFsInaccessible } from '../errors.js'
import {
  ownProcStartAsync,
  isProcessRunning,
  isSameProcessAsync,
} from '../genericProcessUtils.js'
import { safeParseJSON } from '../json.js'
import { lazySchema } from '../lazySchema.js'
import { jsonStringify } from '../slowOperations.js'

export const IN_USE_DIR_NAME = '.in_use'

const InUseMarkerSchema = lazySchema(() =>
  z.object({
    pid: z.number(),
    procStart: z.string().optional(),
  }),
)

export async function writeInUseMarker(versionPath: string): Promise<void> {
  try {
    const markerDir = join(versionPath, IN_USE_DIR_NAME)
    await mkdir(markerDir, { recursive: true })
    await writeFile(
      join(markerDir, String(process.pid)),
      jsonStringify({
        pid: process.pid,
        procStart: await ownProcStartAsync(),
      }),
      'utf-8',
    )
  } catch (error) {
    logForDebugging(
      `Failed to write ${IN_USE_DIR_NAME} marker: ${versionPath}: ${error}`,
    )
  }
}

/**
 * Whether a marker names a live process (pid 1 always counts) with the recorded
 * start time. Unreadable and stale markers are removed. With `excludeSelf`,
 * a marker of this process is left alone and does not count.
 */
export async function hasLiveInUseMarker(
  versionPath: string,
  options?: { excludeSelf?: boolean },
): Promise<boolean> {
  const markerDir = join(versionPath, IN_USE_DIR_NAME)
  let entries: string[]
  try {
    entries = await readdir(markerDir)
  } catch (error) {
    if (isFsInaccessible(error)) return false
    throw error
  }
  let inUse = false
  for (const entry of entries) {
    const markerPath = join(markerDir, entry)
    let content: string | undefined
    try {
      content = await readFile(markerPath, 'utf-8')
    } catch {}
    const marker = InUseMarkerSchema().safeParse(safeParseJSON(content, false))
    if (
      options?.excludeSelf &&
      marker.success &&
      marker.data.pid === process.pid
    ) {
      continue
    }
    if (
      marker.success &&
      (marker.data.pid === 1 || isProcessRunning(marker.data.pid)) &&
      (await isSameProcessAsync(marker.data.pid, marker.data.procStart))
    ) {
      inUse = true
      continue
    }
    await rm(markerPath, { force: true })
  }
  return inUse
}
