/**
 * The memory stores of CLAUDE_MEMORY_STORES, a JSON array whose elements are a
 * store path or `{ path, mode, mount }`.
 */

import { z } from 'zod/v4'
import { logForDebugging } from '../../utils/debug.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { jsonParse } from '../../utils/slowOperations.js'
import type { MemoryStoreConfig } from './backendClient.js'

// A store path must be absolute and stay on the host it is resolved against
function isHostRelativePath(path: string): boolean {
  if (!path.startsWith('/')) return false
  try {
    return (
      new URL(path, 'https://sentinel.invalid').origin ===
      'https://sentinel.invalid'
    )
  } catch {
    return false
  }
}

// The mount name of a store without `mount`: the last segment of its path
function mountNameFromPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const segment = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  if (segment === '') {
    throw Error(`cannot derive mount name from path: ${path}`)
  }
  const name = segment.replace(/[^A-Za-z0-9_-]/g, '-')
  if (name === '' || name === '.' || name === '..') {
    throw Error(`derived mount name is not a valid path segment: ${segment}`)
  }
  return name
}

/**
 * The stores of CLAUDE_MEMORY_STORES, or null when it is unset or blank. Throws
 * when the value is not valid JSON, does not match the shape, or names a mount
 * twice.
 */
export function parseMemoryStoresEnv(): MemoryStoreConfig[] | null {
  const value = process.env.CLAUDE_MEMORY_STORES
  if (!value || value.trim() === '') return null
  let parsed: unknown
  try {
    parsed = jsonParse(value)
  } catch (error) {
    throw Error(
      `CLAUDE_MEMORY_STORES is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const result = z.array(MemoryStoreEntrySchema()).safeParse(parsed)
  if (!result.success) {
    throw Error(
      `CLAUDE_MEMORY_STORES failed validation: ${result.error.message}`,
    )
  }
  const stores: MemoryStoreConfig[] = []
  const mounts = new Set<string>()
  for (const entry of result.data) {
    const store =
      typeof entry === 'string'
        ? { path: entry, mode: 'rw' as const }
        : entry
    const mount = store.mount ?? mountNameFromPath(store.path)
    if (mounts.has(mount)) {
      throw Error(`CLAUDE_MEMORY_STORES has duplicate mount: ${mount}`)
    }
    mounts.add(mount)
    stores.push({ path: store.path, mode: store.mode, mount })
  }
  logForDebugging(
    `memory-stores: parsed ${stores.length} store(s): ` +
      stores.map(s => `${s.mount}(${s.mode})`).join(', '),
    { level: 'debug' },
  )
  return stores
}

const MOUNT_NAME_MESSAGE = 'mount must match /^[A-Za-z0-9_-]+$/'

const StorePathSchema = lazySchema(() =>
  z.string().min(1).refine(isHostRelativePath, {
    message: 'path must be path-absolute and must not override the host',
  }),
)

const MemoryStoreEntrySchema = lazySchema(() =>
  z.union([
    StorePathSchema(),
    z.object({
      path: StorePathSchema(),
      mode: z.enum(['rw', 'ro']).default('rw'),
      mount: z
        .string()
        .min(1)
        .refine(mount => /^[A-Za-z0-9_-]+$/.test(mount), {
          message: MOUNT_NAME_MESSAGE,
        })
        .optional(),
    }),
  ]),
)
