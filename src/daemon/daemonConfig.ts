import chokidar from 'chokidar'
import isEqual from 'lodash-es/isEqual.js'
import mapValues from 'lodash-es/mapValues.js'
import { basename, dirname, normalize } from 'path'
import { z } from 'zod/v4'
import { getConfigFs } from '../utils/configFs.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, getErrnoCode } from '../utils/errors.js'
import { safeParseJSON } from '../utils/json.js'
import { lazySchema } from '../utils/lazySchema.js'
import { getPlatform } from '../utils/platform.js'
import { WORKER_KINDS, type WorkerKind } from './workerRegistry.js'

/** `daemon.json`: per worker kind, the entries to run. */
export type DaemonConfig = { $schema?: string } & Partial<
  Record<WorkerKind, any[]>
>

export type DaemonConfigResult =
  | { ok: true; config: DaemonConfig; unknownKeys: string[] }
  | { ok: false; error: string }

/** Which workers a new configuration stops, starts and restarts. */
export type DaemonConfigDiff = {
  stop: string[]
  start: { id: string; kind: WorkerKind; config: unknown }[]
  restart: { id: string; kind: WorkerKind; config: unknown }[]
}

/** A kind takes one entry, an array of entries, or nothing. */
function oneOrMany<T extends z.ZodTypeAny>(schema: T) {
  return z
    .union([schema, z.array(schema)])
    .optional()
    .transform(value =>
      value === undefined ? [] : Array.isArray(value) ? value : [value],
    )
}

const daemonConfigSchema = lazySchema(() => {
  const kinds = mapValues(WORKER_KINDS, kind => oneOrMany(kind.schema()))
  return z.object({
    $schema: z.string().optional(),
    ...kinds,
  })
})

export function emptyDaemonConfig(): DaemonConfig {
  return daemonConfigSchema().parse({}) as DaemonConfig
}

/**
 * Read and validate `daemon.json`. A missing file is an empty configuration;
 * top-level keys that are not worker kinds are listed in `unknownKeys`.
 */
export async function readDaemonConfig(
  configPath: string,
): Promise<DaemonConfigResult> {
  let raw: string
  try {
    raw = await getConfigFs().read(configPath)
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return { ok: true, config: emptyDaemonConfig(), unknownKeys: [] }
    }
    return {
      ok: false,
      error: `failed to read ${configPath}: ${errorMessage(error)}`,
    }
  }
  const json = safeParseJSON(raw, false)
  if (json === null) {
    return { ok: false, error: `failed to parse ${configPath} as JSON` }
  }
  const parsed = daemonConfigSchema().safeParse(json)
  if (!parsed.success) {
    return {
      ok: false,
      error: `config validation failed: ${parsed.error.message}`,
    }
  }
  const knownKeys = new Set(Object.keys(daemonConfigSchema().shape))
  const unknownKeys =
    typeof json === 'object' && json !== null
      ? Object.keys(json).filter(key => !knownKeys.has(key))
      : []
  return { ok: true, config: parsed.data as DaemonConfig, unknownKeys }
}

/**
 * Watch `daemon.json` through its directory and call `onChange` when it is
 * added, changed or removed. Returns a function that stops watching.
 */
export function watchDaemonConfig(
  configPath: string,
  onChange: () => void,
): () => void {
  const configDir = dirname(configPath)
  const normalizedDir = normalize(configDir)
  const configName = basename(configPath)
  const watcher = chokidar.watch(configDir, {
    persistent: true,
    ignoreInitial: true,
    depth: 0,
    usePolling: getPlatform() === 'macos',
    interval: 100,
    ignored: (path: string) => {
      const normalized = normalize(path)
      return normalized !== normalizedDir && basename(normalized) !== configName
    },
    awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
    atomic: true,
    ignorePermissionErrors: true,
  })
  watcher.on('add', onChange)
  watcher.on('change', onChange)
  watcher.on('unlink', onChange)
  watcher.on('error', error =>
    logForDebugging(`[daemon-config] watcher error: ${errorMessage(error)}`, {
      level: 'warn',
    }),
  )
  return () => void watcher.close().catch(() => {})
}

/** Entries are compared by kind and position. */
export function diffDaemonConfig(
  previous: DaemonConfig,
  next: DaemonConfig,
): DaemonConfigDiff {
  const diff: DaemonConfigDiff = { stop: [], start: [], restart: [] }
  for (const kind of Object.keys(WORKER_KINDS) as WorkerKind[]) {
    const before = previous[kind] ?? []
    const after = next[kind] ?? []
    const length = Math.max(before.length, after.length)
    for (let i = 0; i < length; i++) {
      const id = `${kind}:${i}`
      const oldEntry = before[i]
      const entry = after[i]
      if (oldEntry !== undefined && entry === undefined) diff.stop.push(id)
      else if (oldEntry === undefined && entry !== undefined) {
        diff.start.push({ id, kind, config: entry })
      } else if (!isEqual(oldEntry, entry)) {
        diff.restart.push({ id, kind, config: entry })
      }
    }
  }
  return diff
}
