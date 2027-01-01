/**
 * Client of one memory store behind CLAUDE_MEMORY_STORES: the memories under
 * `<path>/memories` of the first-party API.
 */

import { z } from 'zod/v4'
import { logForDebugging } from '../../utils/debug.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { firstPartyApi, type FirstPartyResult } from '../http/firstParty.js'
import {
  ConflictError,
  NotFoundError,
  PermanentError,
  UnavailableError,
} from './memoryBackendErrors.js'

export type MemoryStoreMode = 'rw' | 'ro'

export type MemoryStoreConfig = {
  path: string
  mode: MemoryStoreMode
  mount: string
}

export type MemoryListing = {
  id: string
  path: string
  sha256: string
  sizeBytes: number | undefined
}

export type MemoryRef = {
  id: string
  sha256: string
}

// The leading slash added when missing, runs of slashes merged
function normalizeMemoryPath(path: string): string {
  return (path.startsWith('/') ? path : '/' + path).replace(/\/{2,}/g, '/')
}

function toQueryString(params: Record<string, unknown>): string {
  const pairs = Object.entries(params).map(
    ([key, value]) =>
      `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`,
  )
  return pairs.length ? '?' + pairs.join('&') : ''
}

// Maps an HTTP error status: 429 and 5xx may pass, the rest stay
function throwForStatus(
  status: number,
  context: string,
  body: unknown,
): never {
  if (status === 429 || status >= 500) {
    throw new UnavailableError(`${context}: HTTP ${status}`)
  }
  const detail =
    body && typeof body === 'object' && 'message' in body
      ? ` (${String(body.message)})`
      : ''
  throw new PermanentError(
    `http_${status}`,
    `${context}: HTTP ${status}${detail}`,
  )
}

// A request that was not sent
function throwForUnsentRequest(
  result: FirstPartyResult<unknown>,
  context: string,
): never {
  if (result.reason === 'no-auth') {
    throw new PermanentError('no_oauth', `${context}: ${result.detail}`)
  }
  throw new UnavailableError(`${context}: ${result.reason}`)
}

export class MemoryServiceBackend {
  readonly mode: MemoryStoreMode
  readonly label: string
  readonly listBase: string

  constructor(store: MemoryStoreConfig) {
    this.mode = store.mode
    this.label = store.mount
    const base = store.path.replace(/\/+$/, '')
    this.listBase = base + MEMORIES_SUFFIX
  }

  private entryPath(id: string): string {
    return `${this.listBase}/${encodeURIComponent(id)}`
  }

  private assertWritable(operation: string): void {
    if (this.mode === 'ro') {
      throw Error(
        `MemoryServiceBackend[${this.label}]: ${operation} refused on read-only mount`,
      )
    }
  }

  async list(): Promise<MemoryListing[]> {
    const memories: MemoryListing[] = []
    let cursor: string | undefined
    for (let page = 0; ; page++) {
      if (page >= MAX_LIST_PAGES) {
        throw new PermanentError(
          'list_page_limit',
          `list ${this.label}: exceeded ${MAX_LIST_PAGES} pages (stuck next_page cursor?)`,
        )
      }
      const params: { limit: number; page?: string } = { limit: LIST_PAGE_SIZE }
      if (cursor) params.page = cursor
      const response = await firstPartyApi.get(
        `${this.listBase}${toQueryString(params)}`,
        { timeout: REQUEST_TIMEOUT_MS, validateStatus: () => true },
      )
      if (!response.ok) throwForUnsentRequest(response, `list ${this.label}`)
      if (response.status === 404) {
        if (cursor === undefined) {
          logForDebugging(
            `memory-backend[${this.label}]: list 404 (store not provisioned) — treating as empty`,
            { level: 'debug' },
          )
          return []
        }
        throw new UnavailableError(
          `list ${this.label}: 404 on page ${page} (cursor expired or store deleted mid-walk)`,
        )
      }
      if (response.status >= 400) {
        throwForStatus(response.status, `list ${this.label}`, response.data)
      }
      const parsed = ListPageSchema().safeParse(response.data)
      if (!parsed.success) {
        throw new PermanentError(
          'malformed_response',
          `list ${this.label}: malformed response: ${parsed.error.message}`,
        )
      }
      for (const item of parsed.data.data) {
        if (item.type !== 'memory') continue
        const memory = MemorySchema().safeParse(item)
        if (!memory.success) {
          throw new PermanentError(
            'malformed_response',
            `list ${this.label}: malformed memory item: ${memory.error.message}`,
          )
        }
        memories.push({
          id: memory.data.id,
          path: normalizeMemoryPath(memory.data.path),
          sha256: memory.data.content_sha256,
          sizeBytes: memory.data.content_size_bytes,
        })
      }
      cursor = parsed.data.next_page ?? undefined
      if (!cursor) break
    }
    return memories
  }

  async read(id: string): Promise<{ content: string; sha256: string }> {
    const context = `read ${this.label}:${id}`
    const response = await firstPartyApi.get(this.entryPath(id), {
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
    })
    if (!response.ok) throwForUnsentRequest(response, context)
    if (response.status === 404) throw new NotFoundError(id)
    if (response.status >= 400) {
      throwForStatus(response.status, context, response.data)
    }
    const parsed = MemoryContentSchema().safeParse(response.data)
    if (!parsed.success) {
      throw new PermanentError(
        'malformed_response',
        `${context}: malformed response: ${parsed.error.message}`,
      )
    }
    return { content: parsed.data.content, sha256: parsed.data.content_sha256 }
  }

  async create(path: string, content: string): Promise<MemoryRef> {
    this.assertWritable('create')
    const memoryPath = normalizeMemoryPath(path)
    const context = `create ${this.label}:${memoryPath}`
    const response = await firstPartyApi.post(
      this.listBase,
      { path: memoryPath, content },
      { timeout: REQUEST_TIMEOUT_MS, validateStatus: () => true },
    )
    if (!response.ok) throwForUnsentRequest(response, context)
    if (response.status === 409) {
      const body = ConflictBodySchema().safeParse(response.data)
      const conflict = body.success ? body.data.error : undefined
      // The existing memory is reported only when it sits at the same path
      const existingId =
        conflict?.conflicting_memory_id &&
        conflict.conflicting_path !== undefined &&
        normalizeMemoryPath(conflict.conflicting_path) === memoryPath
          ? conflict.conflicting_memory_id
          : undefined
      throw new ConflictError(memoryPath, null, undefined, existingId)
    }
    if (response.status >= 400) {
      throwForStatus(response.status, context, response.data)
    }
    const parsed = WrittenMemorySchema().safeParse(response.data)
    if (!parsed.success) {
      throw new PermanentError(
        'malformed_response',
        `${context}: malformed response: ${parsed.error.message}`,
      )
    }
    return { id: parsed.data.id, sha256: parsed.data.content_sha256 }
  }

  async update(
    id: string,
    content: string,
    expectedSha256: string | null,
  ): Promise<MemoryRef> {
    this.assertWritable('update')
    const context = `update ${this.label}:${id}`
    const body: {
      content: string
      precondition?: { type: 'content_sha256'; content_sha256: string }
    } = { content }
    if (expectedSha256 !== null) {
      body.precondition = {
        type: 'content_sha256',
        content_sha256: expectedSha256,
      }
    }
    const response = await firstPartyApi.post(this.entryPath(id), body, {
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
    })
    if (!response.ok) throwForUnsentRequest(response, context)
    if (response.status === 404) throw new NotFoundError(id)
    if (response.status === 409) {
      throw new ConflictError(id, expectedSha256, undefined)
    }
    if (response.status >= 400) {
      throwForStatus(response.status, context, response.data)
    }
    const parsed = WrittenMemorySchema().safeParse(response.data)
    if (!parsed.success) {
      throw new PermanentError(
        'malformed_response',
        `${context}: malformed response: ${parsed.error.message}`,
      )
    }
    return { id: parsed.data.id, sha256: parsed.data.content_sha256 }
  }

  async delete(id: string, expectedSha256: string | null): Promise<void> {
    this.assertWritable('delete')
    const context = `delete ${this.label}:${id}`
    const params: { expected_content_sha256?: string } = {}
    if (expectedSha256 !== null) params.expected_content_sha256 = expectedSha256
    const response = await firstPartyApi.delete(
      `${this.entryPath(id)}${toQueryString(params)}`,
      { timeout: REQUEST_TIMEOUT_MS, validateStatus: () => true },
    )
    if (!response.ok) throwForUnsentRequest(response, context)
    if (response.status === 404) {
      // Already gone counts as deleted when no content was expected
      if (expectedSha256 !== null) throw new NotFoundError(id)
      return
    }
    if (response.status === 409) {
      throw new ConflictError(id, expectedSha256, undefined)
    }
    if (response.status >= 400) {
      throwForStatus(response.status, context, response.data)
    }
  }
}

export function createMemoryBackends(
  stores: MemoryStoreConfig[],
): MemoryServiceBackend[] {
  return stores.map(store => new MemoryServiceBackend(store))
}

const REQUEST_TIMEOUT_MS = 30_000
const LIST_PAGE_SIZE = 100
const MAX_LIST_PAGES = 50
const MEMORIES_SUFFIX = '/memories'

const MemoryIdSchema = lazySchema(() =>
  z.string().regex(/^mem_[A-Za-z0-9]+$/),
)

const MemorySchema = lazySchema(() =>
  z.looseObject({
    id: MemoryIdSchema(),
    path: z.string(),
    content_sha256: z.string(),
    content_size_bytes: z.number().int().nonnegative().optional(),
  }),
)

const ListPageSchema = lazySchema(() =>
  z.looseObject({
    data: z.array(z.looseObject({ type: z.string() })),
    next_page: z.string().nullish(),
  }),
)

const MemoryContentSchema = lazySchema(() =>
  MemorySchema().extend({ content: z.string() }),
)

// A create or update answers with the memory itself
const WrittenMemorySchema = MemorySchema

const ConflictBodySchema = lazySchema(() =>
  z.looseObject({
    error: z
      .looseObject({
        type: z.string().optional(),
        conflicting_path: z.string().optional(),
        conflicting_memory_id: MemoryIdSchema().optional(),
      })
      .optional(),
  }),
)
