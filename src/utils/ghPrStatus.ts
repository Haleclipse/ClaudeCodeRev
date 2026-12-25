import { readFile } from 'fs/promises'
import { join } from 'path'
import { atomicWriteFile } from './atomicWrite.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { execFileNoThrow } from './execFileNoThrow.js'
import { getBranch, getDefaultBranch, getIsGit } from './git.js'
import { memoizeWithTTLAsync } from './memoize.js'
import { jsonParse, jsonStringify } from './slowOperations.js'

export type PrReviewState =
  | 'approved'
  | 'pending'
  | 'changes_requested'
  | 'draft'
  | 'merged'
  | 'closed'

export type PrStatus = {
  number: number
  url: string
  reviewState: PrReviewState
}

const GH_TIMEOUT_MS = 5000

/**
 * `fn` with at most `n` calls in flight. Further calls wait their turn and are
 * released in order as calls settle.
 */
function limit<A extends unknown[], R>(
  n: number,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  let active = 0
  const queue: Array<() => void> = []
  function acquire(): Promise<void> {
    if (active < n) {
      active++
      return Promise.resolve()
    }
    return new Promise(resolve => queue.push(resolve))
  }
  function release(): void {
    const next = queue.shift()
    if (next) next()
    else active--
  }
  return async (...args: A) => {
    await acquire()
    try {
      return await fn(...args)
    } finally {
      release()
    }
  }
}

/**
 * Derive review state from GitHub API values.
 * Draft PRs always show as 'draft' regardless of reviewDecision.
 * reviewDecision can be: APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or empty string.
 */
export function deriveReviewState(
  isDraft: boolean,
  reviewDecision: string,
): PrReviewState {
  if (isDraft) return 'draft'
  switch (reviewDecision) {
    case 'APPROVED':
      return 'approved'
    case 'CHANGES_REQUESTED':
      return 'changes_requested'
    default:
      return 'pending'
  }
}

/**
 * Fetch PR status for the current branch using `gh pr view`.
 * Returns null on any failure (gh not installed, no PR, not in git repo, etc).
 * Also returns null if the PR's head branch is the default branch (e.g., main/master).
 */
export async function fetchPrStatus(): Promise<PrStatus | null> {
  const isGit = await getIsGit()
  if (!isGit) return null

  // Skip on the default branch — `gh pr view` returns the most recently
  // merged PR there, which is misleading.
  const [branch, defaultBranch] = await Promise.all([
    getBranch(),
    getDefaultBranch(),
  ])
  if (branch === defaultBranch) return null

  const { stdout, code } = await execFileNoThrow(
    'gh',
    [
      'pr',
      'view',
      '--json',
      'number,url,reviewDecision,isDraft,headRefName,state',
    ],
    { timeout: GH_TIMEOUT_MS, preserveOutputOnError: false },
  )

  if (code !== 0 || !stdout.trim()) return null

  try {
    const data = jsonParse(stdout) as {
      number: number
      url: string
      reviewDecision: string
      isDraft: boolean
      headRefName: string
      state: string
    }

    // Don't show PR status for PRs from the default branch (e.g., main, master)
    // This can happen when someone opens a PR from main to another branch
    if (
      data.headRefName === defaultBranch ||
      data.headRefName === 'main' ||
      data.headRefName === 'master'
    ) {
      return null
    }

    // Don't show PR status for merged or closed PRs — `gh pr view` returns
    // the most recently associated PR for a branch, which may be merged/closed.
    // The status line should only display open PRs.
    if (data.state === 'MERGED' || data.state === 'CLOSED') {
      return null
    }

    return {
      number: data.number,
      url: data.url,
      reviewState: deriveReviewState(data.isDraft, data.reviewDecision),
    }
  } catch {
    return null
  }
}

export type PrChecksSummary = {
  passed: number
  failed: number
  pending: number
}

export type PrDetails = {
  number: number
  title: string
  state: 'MERGED' | 'CLOSED' | 'DRAFT' | 'OPEN'
  checks: PrChecksSummary
  review: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null
  /** mergeStateStatus is CLEAN, HAS_HOOKS or UNSTABLE. */
  mergeable: boolean
  mergeStateStatus: string
  additions: number
  deletions: number
}

export type PrStatusTone =
  | 'merged'
  | 'inactive'
  | 'error'
  | 'success'
  | 'warning'

/**
 * How a PR should be colored: failing checks, requested changes and an
 * unmergeable branch are errors; all checks done, mergeable and no review
 * required is success; other open PRs are warnings.
 */
export function getPrStatusTone(details: PrDetails): PrStatusTone {
  switch (details.state) {
    case 'MERGED':
      return 'merged'
    case 'CLOSED':
    case 'DRAFT':
      return 'inactive'
    case 'OPEN': {
      if (
        details.checks.failed > 0 ||
        details.review === 'CHANGES_REQUESTED' ||
        details.mergeStateStatus === 'DIRTY' ||
        details.mergeStateStatus === 'BEHIND'
      ) {
        return 'error'
      }
      if (
        details.checks.pending === 0 &&
        details.mergeable &&
        details.review !== 'REVIEW_REQUIRED'
      ) {
        return 'success'
      }
      return 'warning'
    }
  }
}

type StatusCheck = {
  conclusion?: string | null
  status?: string | null
  state?: string | null
}

function summarizeStatusChecks(
  rollup: StatusCheck[] | null | undefined,
): PrChecksSummary {
  let passed = 0
  let failed = 0
  let pending = 0
  for (const check of rollup ?? []) {
    const conclusion = (check.conclusion ?? check.state)?.toUpperCase()
    if (
      conclusion === 'SUCCESS' ||
      conclusion === 'NEUTRAL' ||
      conclusion === 'SKIPPED'
    ) {
      passed++
    } else if (conclusion === 'FAILURE' || conclusion === 'ERROR') {
      failed++
    } else if (
      conclusion == null ||
      conclusion === 'ACTION_REQUIRED' ||
      conclusion === 'PENDING' ||
      conclusion === 'EXPECTED' ||
      check.status?.toUpperCase() !== 'COMPLETED'
    ) {
      pending++
    } else {
      failed++
    }
  }
  return { passed, failed, pending }
}

/**
 * `gh pr view <ref>` with state, check rollup, review decision and merge state,
 * cached for 30 seconds per ref. Returns null when gh exits non-zero, prints
 * nothing, or the output cannot be parsed.
 */
export const fetchPrDetails = memoizeWithTTLAsync(
  async (ref: string): Promise<PrDetails | null> => {
    const { stdout, code } = await execFileNoThrow(
      'gh',
      [
        'pr',
        'view',
        ref,
        '--json',
        'number,title,state,isDraft,statusCheckRollup,reviewDecision,mergeStateStatus,additions,deletions',
      ],
      { timeout: GH_TIMEOUT_MS, preserveOutputOnError: false },
    )
    if (code !== 0 || !stdout.trim()) {
      return null
    }
    try {
      const data = jsonParse(stdout) as {
        number: number
        title: string
        state: string
        isDraft: boolean
        statusCheckRollup: StatusCheck[] | null
        reviewDecision: string
        mergeStateStatus: string
        additions: number
        deletions: number
      }
      return {
        number: data.number,
        title: data.title,
        state:
          data.state === 'MERGED'
            ? 'MERGED'
            : data.state === 'CLOSED'
              ? 'CLOSED'
              : data.isDraft
                ? 'DRAFT'
                : 'OPEN',
        checks: summarizeStatusChecks(data.statusCheckRollup),
        review:
          data.reviewDecision === 'APPROVED' ||
          data.reviewDecision === 'CHANGES_REQUESTED' ||
          data.reviewDecision === 'REVIEW_REQUIRED'
            ? data.reviewDecision
            : null,
        mergeable:
          data.mergeStateStatus === 'CLEAN' ||
          data.mergeStateStatus === 'HAS_HOOKS' ||
          data.mergeStateStatus === 'UNSTABLE',
        mergeStateStatus: data.mergeStateStatus,
        additions: data.additions,
        deletions: data.deletions,
      }
    } catch {
      return null
    }
  },
  30_000,
)

/** fetchPrDetails that resolves to null while rate-limited or on error. */
export function fetchPrDetailsSafe(url: string): Promise<PrDetails | null> {
  if (isPrStatusRateLimited()) return Promise.resolve(null)
  return fetchPrDetails(url).catch(() => null)
}

export type PrUrlParts = {
  url: string
  host: string
  owner: string
  repo: string
  num: number
}

const PR_URL_RE =
  /^https:\/\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\b/

/** Parts of an `https://<host>/<owner>/<repo>/pull/<n>` URL, or null. */
export function parseGitHubPrUrl(url: string): PrUrlParts | null {
  const match = url.match(PR_URL_RE)
  if (!match) return null
  return {
    url,
    host: match[1]!,
    owner: match[2]!,
    repo: match[3]!,
    num: Number(match[4]),
  }
}

/**
 * The link for a PR URL under `template` (the prUrlTemplate setting), with
 * {host}, {owner}, {repo}, {number} and {url} substituted. The URL is returned
 * unchanged without a template or when it is not a PR URL.
 */
export function applyPrUrlTemplate(
  url: string,
  template: string | undefined,
): string {
  if (!template) return url
  const parts = parseGitHubPrUrl(url)
  if (!parts) return url
  return template
    .replaceAll('{host}', parts.host)
    .replaceAll('{owner}', parts.owner)
    .replaceAll('{repo}', parts.repo)
    .replaceAll('{number}', String(parts.num))
    .replaceAll('{url}', url)
}

type StateCount = { state: string; count: number }

/** A pullRequest node of the batched GraphQL query (fragment `pr`). */
type GraphQLPullRequest = {
  number: number
  title: string
  state: string
  isDraft: boolean
  additions: number
  deletions: number
  reviewDecision: string | null
  mergeStateStatus: string
  commits: {
    nodes: Array<{
      commit: {
        statusCheckRollup: {
          state: string
          contexts?: {
            checkRunCountsByState?: StateCount[]
            statusContextCountsByState?: StateCount[]
          }
        } | null
      }
    }>
  }
}

export type GhRateLimit = {
  cost: number
  remaining: number
  resetAt: string
}

function summarizeCheckCounts(
  checkRuns: StateCount[] | undefined,
  statusContexts: StateCount[] | undefined,
): PrChecksSummary {
  let passed = 0
  let failed = 0
  let pending = 0
  for (const { state, count } of checkRuns ?? []) {
    switch (state) {
      case 'SUCCESS':
      case 'NEUTRAL':
      case 'SKIPPED':
        passed += count
        break
      case 'FAILURE':
      case 'CANCELLED':
      case 'TIMED_OUT':
      case 'STALE':
      case 'STARTUP_FAILURE':
        failed += count
        break
      case 'ACTION_REQUIRED':
      case 'IN_PROGRESS':
      case 'QUEUED':
      case 'PENDING':
      case 'WAITING':
      case 'REQUESTED':
      case 'COMPLETED':
        pending += count
        break
      default:
        failed += count
    }
  }
  for (const { state, count } of statusContexts ?? []) {
    switch (state) {
      case 'SUCCESS':
        passed += count
        break
      case 'FAILURE':
      case 'ERROR':
        failed += count
        break
      default:
        pending += count
    }
  }
  return { passed, failed, pending }
}

/** The GraphQL node in the shape fetchPrDetails returns. */
function toPrDetails(pr: GraphQLPullRequest): PrDetails {
  const rollup = pr.commits.nodes[0]?.commit.statusCheckRollup ?? null
  return {
    number: pr.number,
    title: pr.title,
    state:
      pr.state === 'MERGED'
        ? 'MERGED'
        : pr.state === 'CLOSED'
          ? 'CLOSED'
          : pr.isDraft
            ? 'DRAFT'
            : 'OPEN',
    checks: summarizeCheckCounts(
      rollup?.contexts?.checkRunCountsByState,
      rollup?.contexts?.statusContextCountsByState,
    ),
    review:
      pr.reviewDecision === 'APPROVED' ||
      pr.reviewDecision === 'CHANGES_REQUESTED' ||
      pr.reviewDecision === 'REVIEW_REQUIRED'
        ? pr.reviewDecision
        : null,
    mergeable:
      pr.mergeStateStatus === 'CLEAN' ||
      pr.mergeStateStatus === 'HAS_HOOKS' ||
      pr.mergeStateStatus === 'UNSTABLE',
    mergeStateStatus: pr.mergeStateStatus,
    additions: pr.additions,
    deletions: pr.deletions,
  }
}

function isPrNode(node: unknown): node is GraphQLPullRequest {
  return (
    node !== null &&
    typeof node === 'object' &&
    'number' in node &&
    typeof node.number === 'number' &&
    'state' in node &&
    typeof node.state === 'string'
  )
}

/** Whether a `data` entry is a repository node (not rateLimit). */
function isRepositoryNode(node: unknown): node is Record<string, unknown> {
  return node !== null && typeof node === 'object' && !('cost' in node)
}

const PR_FRAGMENT = `fragment pr on PullRequest {
  number title state isDraft additions deletions
  reviewDecision mergeStateStatus
  commits(last:1){nodes{commit{statusCheckRollup{
    state
    contexts(first:0){
      checkRunCountsByState{state count}
      statusContextCountsByState{state count}
    }
  }}}}
}`
const PR_BATCH_SIZE = 20
const PR_BATCH_CONCURRENCY = 6
const PR_BATCH_TIMEOUT_MS = 15_000
const PR_BATCH_CACHE_TTL = '30s'
const RATE_LIMIT_BACKOFF_MS = 60_000
const RATE_LIMIT_RE = /rate limit/i
let rateLimitedUntil = 0
let lastWrittenCache = ''
const getPrStatusCachePath = () =>
  join(getClaudeConfigHomeDir(), 'gh-pr-status-cache.json')

function groupBy<T, K>(items: T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return groups
}

export function isPrStatusRateLimited(): boolean {
  return Date.now() < rateLimitedUntil
}

/**
 * Query many PRs with one aliased GraphQL request per host and batch of
 * PR_BATCH_SIZE, PR_BATCH_CONCURRENCY batches at a time. A batch that fails, or
 * starts while rate-limited, records null for its PRs, so the caller keeps
 * what it knew. Non-matching `/pull/<n>` URLs are returned in `unbatched` for
 * the caller to fetch one by one.
 */
export async function fetchPrStatusesBatch(urls: string[]): Promise<{
  statuses: Map<string, PrDetails | null>
  rateLimit: GhRateLimit | null
  unbatched: string[]
}> {
  const statuses = new Map<string, PrDetails | null>()
  const unbatched: string[] = []
  let rateLimit: GhRateLimit | null = null
  if (urls.length === 0 || Date.now() < rateLimitedUntil) {
    for (const url of urls) statuses.set(url, null)
    return { statuses, rateLimit, unbatched: [] }
  }
  const parsed: PrUrlParts[] = []
  for (const url of urls) {
    const parts = parseGitHubPrUrl(url)
    if (parts) parsed.push(parts)
    else if (/\/pull\/\d+/.test(url)) unbatched.push(url)
  }
  parsed.sort((a, b) => a.url.localeCompare(b.url))
  const chunks: Array<{ host: string; chunk: PrUrlParts[] }> = []
  for (const [host, prs] of groupBy(parsed, pr => pr.host)) {
    for (let start = 0; start < prs.length; start += PR_BATCH_SIZE) {
      chunks.push({ host, chunk: prs.slice(start, start + PR_BATCH_SIZE) })
    }
  }
  const fetchChunk = limit(
    PR_BATCH_CONCURRENCY,
    async ({ host, chunk }: { host: string; chunk: PrUrlParts[] }) => {
      if (Date.now() < rateLimitedUntil) {
        for (const pr of chunk) statuses.set(pr.url, null)
        return
      }
      const aliases = new Map<string, string>()
      const byRepo = groupBy(chunk, pr => `${pr.owner}/${pr.repo}`)
      const repositories = [...byRepo].map(([slug, repoPrs], r) => {
        const [owner, name] = slug.split('/')
        const fields = repoPrs
          .map((pr, p) => {
            const alias = `p${r}_${p}`
            aliases.set(alias, pr.url)
            return `${alias}: pullRequest(number: ${pr.num}) { ...pr }`
          })
          .join(' ')
        return `r${r}: repository(owner:"${owner}", name:"${name}") { ${fields} }`
      })
      const query = `${PR_FRAGMENT}
query { rateLimit{cost remaining resetAt} ${repositories.join(' ')} }`
      const { stdout, stderr, code } = await execFileNoThrow(
        'gh',
        [
          'api',
          'graphql',
          '--hostname',
          host,
          '--cache',
          PR_BATCH_CACHE_TTL,
          '-F',
          'query=@-',
        ],
        {
          timeout: PR_BATCH_TIMEOUT_MS,
          input: query,
          preserveOutputOnError: true,
        },
      )
      let response: {
        data?: Record<string, unknown> & { rateLimit?: GhRateLimit }
      } | null = null
      if (stdout.trim()) {
        try {
          response = jsonParse(stdout) as typeof response
        } catch {
          response = null
        }
      }
      if (!response?.data) {
        if (RATE_LIMIT_RE.test(stderr) || RATE_LIMIT_RE.test(stdout)) {
          rateLimitedUntil = Date.now() + RATE_LIMIT_BACKOFF_MS
          logForDebugging(
            `[ghPrStatus] GitHub rate-limited on ${host}; backing off 60s`,
            { level: 'warn' },
          )
        } else {
          logForDebugging(
            `[ghPrStatus] batch query failed on ${host} (exit ${code}); keeping last-known`,
          )
        }
        for (const pr of chunk) statuses.set(pr.url, null)
        return
      }
      const used = response.data.rateLimit
      if (used) {
        // The lowest remaining quota of the batches
        if (!rateLimit || used.remaining < rateLimit.remaining) {
          rateLimit = used
        }
        if (used.remaining < 50) {
          rateLimitedUntil =
            Date.parse(used.resetAt) || Date.now() + RATE_LIMIT_BACKOFF_MS
        }
      }
      for (const [key, node] of Object.entries(response.data)) {
        if (!key.startsWith('r') || !isRepositoryNode(node)) continue
        for (const [alias, value] of Object.entries(node)) {
          const url = aliases.get(alias)
          if (!url) continue
          statuses.set(url, isPrNode(value) ? toPrDetails(value) : null)
        }
      }
      for (const url of aliases.values()) {
        if (!statuses.has(url)) statuses.set(url, null)
      }
    },
  )
  await Promise.all(chunks.map(fetchChunk))
  return { statuses, rateLimit, unbatched }
}

/** Write the non-null statuses, unless unchanged since the last write. */
export function writePrStatusCache(
  statuses: Map<string, PrDetails | null>,
): Promise<void> {
  const entries: Record<string, PrDetails> = {}
  for (const [url, details] of statuses) {
    if (details) entries[url] = details
  }
  const json = jsonStringify(entries)
  if (json === '{}' || json === lastWrittenCache) return Promise.resolve()
  lastWrittenCache = json
  return atomicWriteFile(getPrStatusCachePath(), json).catch(() => {})
}

export async function loadPrStatusCache(): Promise<Map<string, PrDetails>> {
  try {
    const raw = await readFile(getPrStatusCachePath(), 'utf8')
    return new Map(
      Object.entries(jsonParse(raw) as Record<string, PrDetails>),
    )
  } catch {
    return new Map()
  }
}
