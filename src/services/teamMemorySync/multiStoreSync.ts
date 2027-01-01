/**
 * Sync of the team memory with the stores of CLAUDE_MEMORY_STORES. Each store
 * is mounted in its own subdirectory of the team memory directory; a round
 * pulls all of them, then pushes all of them.
 */

import { createHash } from 'crypto'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'fs/promises'
import { dirname, join, relative, sep } from 'path'
import {
  getTeamMemPath,
  PathTraversalError,
  validateTeamMemKey,
} from '../../memdir/teamMemPaths.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage, getErrnoCode } from '../../utils/errors.js'
import { scan } from '../../utils/redact.js'
import { logFeatureBad, logFeatureOk } from '../analytics/featureHealth.js'
import { logEvent } from '../analytics/index.js'
import type {
  MemoryListing,
  MemoryRef,
  MemoryServiceBackend,
} from './backendClient.js'
import {
  ConflictError,
  NotFoundError,
  PermanentError,
  UnavailableError,
} from './memoryBackendErrors.js'

const MAX_FILE_SIZE_BYTES = 102_400
const SYNC_CONCURRENCY = 6

export type MultiStoreEntry = {
  backend: MemoryServiceBackend
  mountName: string
  mountDir: string
  // The memories as last seen on the server, by path within the store
  remoteHashes: Map<string, MemoryRef>
  // Set by the first complete pull; a store that never had one does not push
  pulled: boolean
  // A permanent failure that ends the sync of this store
  suppressedReason: string | null
}

export type MultiStoreState = {
  stores: MultiStoreEntry[]
}

export type MultiStorePullResult = {
  success: boolean
  entriesListed: number
  filesWritten: number
  filesDeleted: number
  permanent?: string
  error?: string
}

export type MultiStorePushResult = {
  success: boolean
  filesWritten: number
  filesDeleted: number
  conflicts: number
  secretsSkipped: number
  permanent?: string
  error?: string
}

function hashMemoryContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function createMultiStoreState(
  backends: MemoryServiceBackend[],
  mountNames: string[],
): MultiStoreState {
  if (backends.length !== mountNames.length) {
    throw Error('createMultiStoreState: length mismatch')
  }
  const teamDir = getTeamMemPath()
  return {
    stores: backends.map((backend, index) => ({
      backend,
      mountName: mountNames[index]!,
      mountDir: (join(teamDir, mountNames[index]!) + sep).normalize('NFC'),
      remoteHashes: new Map(),
      pulled: false,
      suppressedReason: null,
    })),
  }
}

const SYNCED_EXTENSIONS = ['.md', '.txt', '.json', '.jsonl']

// Visible files with one of the synced extensions
function isSyncedFile(name: string): boolean {
  if (name.startsWith('.')) return false
  return SYNCED_EXTENSIONS.some(extension => name.endsWith(extension))
}

function fileNameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? path : path.slice(slash + 1)
}

/**
 * The synced files under a mount directory, keyed by their path within the
 * store. Oversized files and files with secrets are on disk but not in
 * `entries`. `diskTrusted` is false when something could not be read for lack
 * of permission.
 */
async function readMountDir(mountDir: string): Promise<{
  entries: Map<string, { content: string; sha256: string }>
  diskPaths: Set<string>
  diskTrusted: boolean
  skippedSecretPaths: string[]
}> {
  const entries = new Map<string, { content: string; sha256: string }>()
  const diskPaths = new Set<string>()
  const skippedSecretPaths: string[] = []
  let diskTrusted = true

  async function walk(dir: string): Promise<void> {
    let dirEntries
    try {
      dirEntries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT') return
      if (code === 'EACCES' || code === 'EPERM') {
        diskTrusted = false
        return
      }
      throw error
    }
    await Promise.all(
      dirEntries.map(async entry => {
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(fullPath)
          return
        }
        if (!entry.isFile() || !isSyncedFile(entry.name)) return
        const path = '/' + relative(mountDir, fullPath).split(sep).join('/')
        diskPaths.add(path)
        try {
          const stats = await stat(fullPath)
          if (stats.size > MAX_FILE_SIZE_BYTES) {
            logForDebugging(
              `multi-store-sync: skipping oversized ${path} (${stats.size}B)`,
              { level: 'info' },
            )
            return
          }
          const content = await readFile(fullPath, 'utf8')
          if (scan(content).length > 0) {
            skippedSecretPaths.push(path)
            logForDebugging(
              `multi-store-sync: skipping ${path} (secret detected)`,
              { level: 'warn' },
            )
            return
          }
          entries.set(path, { content, sha256: hashMemoryContent(content) })
        } catch (error) {
          const code = getErrnoCode(error)
          if (code === 'ENOENT') return
          if (code === 'EACCES' || code === 'EPERM') {
            diskTrusted = false
            return
          }
          throw error
        }
      }),
    )
  }

  await walk(mountDir)
  return { entries, diskPaths, diskTrusted, skippedSecretPaths }
}

// The local file of a memory; throws when the path leaves the mount
async function resolveMountPath(
  store: MultiStoreEntry,
  path: string,
): Promise<string> {
  const key = join(store.mountName, path.replace(/^\/+/, ''))
    .split(sep)
    .join('/')
  const resolved = await validateTeamMemKey(key)
  if (!resolved.normalize('NFC').startsWith(store.mountDir)) {
    throw new PathTraversalError(
      `path escapes mount ${store.mountName}: ${path}`,
    )
  }
  return resolved
}

async function writeMountFile(
  store: MultiStoreEntry,
  path: string,
  content: string,
): Promise<void> {
  const filePath = await resolveMountPath(store, path)
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf8')
}

async function deleteMountFile(
  store: MultiStoreEntry,
  path: string,
): Promise<void> {
  try {
    const filePath = await resolveMountPath(store, path)
    await unlink(filePath)
  } catch (error) {
    if (error instanceof PathTraversalError) {
      logForDebugging(
        `multi-store-sync[${store.mountName}]: refusing to delete escaping path ${path}`,
        { level: 'warn' },
      )
      return
    }
    if (getErrnoCode(error) === 'ENOENT') return
    throw error
  }
}

// Runs `task` on every item with at most `concurrency` at a time
async function forEachConcurrent<T>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++
        await task(items[index]!)
      }
    },
  )
  await Promise.all(workers)
}

/**
 * Brings the mount up to the server: downloads the memories that differ from
 * both the local file and the last seen hash, and deletes local files whose
 * memory is gone.
 */
async function pullStore(
  store: MultiStoreEntry,
): Promise<MultiStorePullResult> {
  let listing: MemoryListing[]
  try {
    listing = await store.backend.list()
  } catch (error) {
    return {
      success: false,
      entriesListed: 0,
      filesWritten: 0,
      filesDeleted: 0,
      permanent: error instanceof PermanentError ? error.reason : undefined,
      error: errorMessage(error),
    }
  }
  listing = listing.filter(memory => isSyncedFile(fileNameOf(memory.path)))
  const remote = new Map<string, MemoryRef>()
  for (const memory of listing) {
    remote.set(memory.path, { id: memory.id, sha256: memory.sha256 })
  }
  const local = await readMountDir(store.mountDir)
  const toDownload = listing.filter(
    memory =>
      local.entries.get(memory.path)?.sha256 !== memory.sha256 &&
      store.remoteHashes.get(memory.path)?.sha256 !== memory.sha256,
  )
  const toDelete = local.diskTrusted
    ? [...local.diskPaths].filter(
        path => !remote.has(path) && store.remoteHashes.has(path),
      )
    : []
  let filesWritten = 0
  let filesDeleted = 0
  let failure: string | undefined
  let permanent: string | undefined
  await forEachConcurrent(toDownload, SYNC_CONCURRENCY, async memory => {
    try {
      const body = await store.backend.read(memory.id)
      await writeMountFile(store, memory.path, body.content)
      filesWritten++
    } catch (error) {
      if (error instanceof NotFoundError) {
        remote.delete(memory.path)
        return
      }
      if (error instanceof PathTraversalError) {
        logForDebugging(
          `multi-store-sync[${store.mountName}]: refusing to write escaping path ${memory.path}`,
          { level: 'warn' },
        )
        remote.delete(memory.path)
        return
      }
      if (error instanceof PermanentError) permanent ??= error.reason
      failure ??= errorMessage(error)
    }
  })
  for (const path of toDelete) {
    try {
      await deleteMountFile(store, path)
      filesDeleted++
    } catch (error) {
      failure ??= errorMessage(error)
    }
  }
  if (failure) {
    return {
      success: false,
      entriesListed: listing.length,
      filesWritten,
      filesDeleted,
      permanent,
      error: failure,
    }
  }
  store.remoteHashes = remote
  store.pulled = true
  return {
    success: true,
    entriesListed: listing.length,
    filesWritten,
    filesDeleted,
  }
}

// The push result of a store that does not push this round
const SKIPPED_PUSH_RESULT: MultiStorePushResult = {
  success: true,
  filesWritten: 0,
  filesDeleted: 0,
  conflicts: 0,
  secretsSkipped: 0,
}

/**
 * Sends the local changes of a writable mount that has been pulled: updates and
 * creates for files that differ from the last seen hash, deletes for memories
 * without a local file.
 */
export async function pushStore(
  store: MultiStoreEntry,
): Promise<MultiStorePushResult> {
  if (store.backend.mode === 'ro') return SKIPPED_PUSH_RESULT
  if (!store.pulled) return SKIPPED_PUSH_RESULT
  const local = await readMountDir(store.mountDir)
  const uploads: {
    path: string
    content: string
    known: MemoryRef | undefined
  }[] = []
  for (const [path, file] of local.entries) {
    const known = store.remoteHashes.get(path)
    if (known?.sha256 === file.sha256) continue
    uploads.push({ path, content: file.content, known })
  }
  const deletions: { path: string; ref: MemoryRef }[] = []
  if (local.diskTrusted) {
    for (const [path, ref] of store.remoteHashes) {
      if (!local.diskPaths.has(path)) deletions.push({ path, ref })
    }
  }
  let filesWritten = 0
  let filesDeleted = 0
  let conflicts = 0
  let failure: string | undefined
  let permanent: string | undefined

  function recordFailure(error: unknown): void {
    if (error instanceof PermanentError) {
      permanent ??= error.reason
      failure ??= error.message
      return
    }
    if (error instanceof UnavailableError) {
      failure ??= error.message
      return
    }
    failure ??= errorMessage(error)
  }

  await forEachConcurrent(uploads, SYNC_CONCURRENCY, async upload => {
    try {
      let written: MemoryRef
      if (upload.known) {
        written = await store.backend.update(
          upload.known.id,
          upload.content,
          upload.known.sha256,
        )
      } else {
        try {
          written = await store.backend.create(upload.path, upload.content)
        } catch (error) {
          if (error instanceof ConflictError && error.existingId) {
            written = await store.backend.update(
              error.existingId,
              upload.content,
              null,
            )
          } else {
            throw error
          }
        }
      }
      store.remoteHashes.set(upload.path, written)
      filesWritten++
    } catch (error) {
      if (error instanceof ConflictError) {
        if (error.actual && upload.known) {
          store.remoteHashes.set(upload.path, {
            id: upload.known.id,
            sha256: error.actual,
          })
        }
        conflicts++
        return
      }
      recordFailure(error)
    }
  })
  await forEachConcurrent(deletions, SYNC_CONCURRENCY, async deletion => {
    try {
      await store.backend.delete(deletion.ref.id, deletion.ref.sha256)
      store.remoteHashes.delete(deletion.path)
      filesDeleted++
    } catch (error) {
      if (error instanceof ConflictError) {
        if (error.actual) {
          store.remoteHashes.set(deletion.path, {
            id: deletion.ref.id,
            sha256: error.actual,
          })
        }
        conflicts++
        return
      }
      if (error instanceof NotFoundError) {
        store.remoteHashes.delete(deletion.path)
        return
      }
      recordFailure(error)
    }
  })
  return {
    success: !failure,
    filesWritten,
    filesDeleted,
    conflicts,
    secretsSkipped: local.skippedSecretPaths.length,
    permanent,
    error: failure,
  }
}

// The pull result of a suppressed store
const SKIPPED_PULL_RESULT: MultiStorePullResult = {
  success: true,
  entriesListed: 0,
  filesWritten: 0,
  filesDeleted: 0,
}

/** One round: pull every store, then push every store. */
export async function syncMultiStore(state: MultiStoreState): Promise<{
  pulls: Record<string, MultiStorePullResult>
  pushes: Record<string, MultiStorePushResult>
}> {
  const pulls: Record<string, MultiStorePullResult> = {}
  const pushes: Record<string, MultiStorePushResult> = {}
  await Promise.all(
    state.stores.map(async store => {
      if (store.suppressedReason !== null) {
        pulls[store.mountName] = SKIPPED_PULL_RESULT
        return
      }
      try {
        await mkdir(store.mountDir, { recursive: true })
        pulls[store.mountName] = await pullStore(store)
      } catch (error) {
        pulls[store.mountName] = {
          success: false,
          entriesListed: 0,
          filesWritten: 0,
          filesDeleted: 0,
          error: errorMessage(error),
        }
      }
    }),
  )
  await Promise.all(
    state.stores.map(async store => {
      if (store.suppressedReason !== null) {
        pushes[store.mountName] = SKIPPED_PUSH_RESULT
        return
      }
      try {
        pushes[store.mountName] = await pushStore(store)
      } catch (error) {
        pushes[store.mountName] = {
          ...SKIPPED_PUSH_RESULT,
          success: false,
          error: errorMessage(error),
        }
      }
    }),
  )
  for (const store of state.stores) {
    if (store.suppressedReason !== null) continue
    const reason =
      pulls[store.mountName]?.permanent ?? pushes[store.mountName]?.permanent
    if (reason) {
      store.suppressedReason = reason
      logForDebugging(
        `multi-store-sync[${store.mountName}]: suppressing further sync (${reason})`,
        { level: 'warn' },
      )
    }
  }
  const summary = {
    stores: state.stores.length,
    stores_suppressed: state.stores.filter(s => s.suppressedReason !== null)
      .length,
    pull_written: Object.values(pulls).reduce(
      (sum, r) => sum + r.filesWritten,
      0,
    ),
    pull_deleted: Object.values(pulls).reduce(
      (sum, r) => sum + r.filesDeleted,
      0,
    ),
    push_written: Object.values(pushes).reduce(
      (sum, r) => sum + r.filesWritten,
      0,
    ),
    push_deleted: Object.values(pushes).reduce(
      (sum, r) => sum + r.filesDeleted,
      0,
    ),
    conflicts: Object.values(pushes).reduce((sum, r) => sum + r.conflicts, 0),
    secrets_skipped: Object.values(pushes).reduce(
      (sum, r) => sum + r.secretsSkipped,
      0,
    ),
    pull_failures: Object.values(pulls).filter(r => !r.success).length,
    push_failures: Object.values(pushes).filter(r => !r.success).length,
  }
  logEvent('tengu_team_mem_multistore_sync', summary)
  if (summary.pull_failures === 0) {
    logFeatureOk('team_memory_multistore_pull')
  } else {
    logFeatureBad('team_memory_multistore_pull', 'multistore_pull_failed')
  }
  if (summary.push_failures === 0) {
    logFeatureOk('team_memory_multistore_push')
  } else {
    logFeatureBad('team_memory_multistore_push', 'multistore_push_failed')
  }
  logForDebugging(
    `multi-store-sync: ${summary.stores} store(s) — ` +
      `pull ↓${summary.pull_written}/−${summary.pull_deleted}, ` +
      `push ↑${summary.push_written}/−${summary.push_deleted}` +
      (summary.conflicts ? `, ${summary.conflicts} conflict(s)` : '') +
      (summary.pull_failures || summary.push_failures
        ? `, failures pull=${summary.pull_failures} push=${summary.push_failures}`
        : ''),
    { level: 'info' },
  )
  return { pulls, pushes }
}
