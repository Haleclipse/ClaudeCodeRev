import { readFile } from 'fs/promises'
import { join } from 'path'
import { z } from 'zod'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../services/analytics/index.js'
import { atomicWriteFile } from './atomicWrite.js'
import { limit } from './concurrency.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { getErrnoCode } from './errors.js'
import { execFileNoThrow } from './execFileNoThrow.js'
import {
  getBranch,
  getDefaultBranch,
  getIsGit,
  getRemoteUrl,
  normalizeGitRemoteUrl,
} from './git.js'
import { clearGithubToken, getGithubToken } from './githubToken.js'
import { lazySchema } from './lazySchema.js'
import { memoizeWithTTLAsync } from './memoize.js'
import { isEssentialTrafficOnly } from './privacyLevel.js'
import { getProxyFetchOptions } from './proxy.js'
import { createSignal } from './signal.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import { getClaudeCodeUserAgent } from './userAgent.js'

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

/** Emitted after a tracked command that changes PR state, such as `git push`. */
export const prStatusChanged = createSignal()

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
 * PR status for the current branch, from the REST API or `gh pr view` (see
 * isPrStatusRestEnabled). Null outside a git repo, on the default branch or
 * without an open PR; 'needs-auth' when the REST API has no token to use.
 */
export async function fetchBranchPrStatus(): Promise<
  PrStatus | 'needs-auth' | null
> {
  const isGit = await getIsGit()
  if (!isGit) return null

  // Skip on the default branch — `gh pr view` returns the most recently
  // merged PR there, which is misleading.
  const [branch, defaultBranch] = await Promise.all([
    getBranch(),
    getDefaultBranch(),
  ])
  if (branch === defaultBranch) return null
  if (isPrStatusRestEnabled()) return fetchPrStatusViaRest(branch)
  return fetchPrStatus(defaultBranch)
}

/** Whether PR status comes from the GitHub REST API rather than `gh pr view`. */
export function isPrStatusRestEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_harbor_prism', false)
}

/**
 * Fetch PR status for the current branch using `gh pr view`.
 * Returns null on any failure (gh not installed, no PR, etc).
 * Also returns null if the PR's head branch is the default branch (e.g., main/master).
 */
async function fetchPrStatus(defaultBranch: string): Promise<PrStatus | null> {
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

type Repo = { owner: string; repo: string }
type HostedRepo = Repo & { host: string }

/** A PR's reviewDecision is fetched again after this long, if unchanged, or at the next poll after a failed fetch. */
const REVIEW_REFRESH_MS = 300_000
const GITHUB_API_VERSION = '2022-11-28'

/** The last REST answer, for the branch it was about. */
let restCache: {
  branch: string
  etag: string | null
  pr: { number: number; url: string; isDraft: boolean } | null
  reviewDecision: string
  lastReviewFetchAt: number
} | null = null

const pullListSchema = lazySchema(() =>
  z.array(
    z.object({
      number: z.number(),
      html_url: z.string(),
      draft: z.boolean(),
    }),
  ),
)

const reviewDecisionSchema = lazySchema(() =>
  z.object({
    data: z.object({
      repository: z
        .object({
          pullRequest: z
            .object({ reviewDecision: z.string().nullable() })
            .nullable(),
        })
        .nullable(),
    }),
  }),
)

/**
 * The open PR for `branch` in the base repository, over the REST API with the
 * list's ETag. Null when there is none, on any failure, while rate-limited or
 * with non-essential traffic off; 'needs-auth' when there is no token for
 * github.com or the `GH_HOST` host.
 */
async function fetchPrStatusViaRest(
  branch: string,
): Promise<PrStatus | 'needs-auth' | null> {
  if (isEssentialTrafficOnly() || isPrStatusRateLimited()) return null
  if (branch === 'main' || branch === 'master') return null
  const origin = await getOriginRepo()
  if (!origin) return null
  const token = await getGithubToken(origin.host)
  if (!token) {
    if (origin.host !== 'github.com' && process.env.GH_HOST !== origin.host) {
      return null
    }
    clearGithubToken(origin.host)
    return 'needs-auth'
  }
  const base = await resolveBaseRepo(origin, token)
  if (restCache?.branch !== branch) {
    restCache = {
      branch,
      etag: null,
      pr: null,
      reviewDecision: '',
      lastReviewFetchAt: 0,
    }
  }
  const apiBase =
    origin.host === 'github.com'
      ? 'https://api.github.com'
      : `https://${origin.host}/api/v3`
  const url = `${apiBase}/repos/${base.owner}/${base.repo}/pulls?head=${encodeURIComponent(origin.owner)}:${encodeURIComponent(branch)}&state=open&per_page=1`
  let listChanged = false
  try {
    const response = await fetch(url, {
      ...getProxyFetchOptions({ url }),
      // No connection reuse
      keepalive: false,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': getClaudeCodeUserAgent(),
        ...(restCache.etag && { 'If-None-Match': restCache.etag }),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
    })
    if (response.status === 304) {
      // The cached PR still holds
    } else if (response.ok) {
      restCache.etag = response.headers.get('etag')
      listChanged = true
      const parsed = pullListSchema().safeParse(await response.json()),
        first = parsed.success ? parsed.data[0] : undefined
      // Another PR's decision does not carry over
      if (first && restCache.pr?.number !== first.number) {
        restCache.reviewDecision = ''
      }
      restCache.pr = first
        ? { number: first.number, url: first.html_url, isDraft: first.draft }
        : null
    } else {
      if (response.status === 401) clearGithubToken(origin.host)
      else if (response.status === 403 || response.status === 429) {
        noteRateLimit(response)
      }
      logFeatureBad(
        'github_pr_status_direct',
        response.status === 401
          ? 'unauthorized'
          : response.status === 403 || response.status === 429
            ? 'rate_limited'
            : 'http_error',
        {
          http_status: String(
            response.status,
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        },
      )
      logForDebugging(
        `[ghPrStatus] REST list ${response.status} on ${origin.host}`,
        { level: 'debug' },
      )
      return null
    }
  } catch (error) {
    logFeatureBad('github_pr_status_direct', 'fetch_threw', {
      error_name: ((error as Error)?.name ??
        'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      errno_code: (getErrnoCode(error) ??
        getErrnoCode((error as Error)?.cause) ??
        '') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return null
  }
  if (!restCache.pr) {
    logFeatureOk('github_pr_status_direct')
    return null
  }
  let reviewDecisionUnavailable = false
  const reviewIsStale =
    listChanged ||
    Date.now() - restCache.lastReviewFetchAt >= REVIEW_REFRESH_MS
  if (reviewIsStale) {
    const decision = await fetchReviewDecision(
      { host: origin.host, owner: base.owner, repo: base.repo },
      token,
      restCache.pr.number,
    )
    // After a failure the old decision stays and the next poll asks again
    if (decision !== null) {
      restCache.reviewDecision = decision
      restCache.lastReviewFetchAt = Date.now()
    } else {
      reviewDecisionUnavailable = true
    }
  }
  if (reviewDecisionUnavailable) {
    logFeatureSad('github_pr_status_direct', 'review_decision_unavailable')
  } else {
    logFeatureOk('github_pr_status_direct')
  }
  return {
    number: restCache.pr.number,
    url: restCache.pr.url,
    reviewState: deriveReviewState(
      restCache.pr.isDraft,
      restCache.reviewDecision,
    ),
  }
}

/**
 * The PR's reviewDecision over GraphQL: '' when it has none, null on any
 * failure.
 */
async function fetchReviewDecision(
  repo: HostedRepo,
  token: string,
  number: number,
): Promise<string | null> {
  const url =
      repo.host === 'github.com'
        ? 'https://api.github.com/graphql'
        : `https://${repo.host}/api/graphql`,
    body = jsonStringify({
      query:
        'query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewDecision}}}',
      variables: { o: repo.owner, r: repo.repo, n: number },
    })
  try {
    const response = await fetch(url, {
      ...getProxyFetchOptions({ url }),
      keepalive: false,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': getClaudeCodeUserAgent(),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const parsed = reviewDecisionSchema().safeParse(await response.json())
    return parsed.success
      ? (parsed.data.data.repository?.pullRequest?.reviewDecision ?? '')
      : null
  } catch {
    return null
  }
}

async function getOriginRepo(): Promise<HostedRepo | null> {
  const url = await getRemoteUrl()
  return url ? parseRemoteRepo(url) : null
}

/** Host, owner and repo of a remote URL; null for an IP address host. */
function parseRemoteRepo(url: string): HostedRepo | null {
  const normalized = normalizeGitRemoteUrl(url)
  if (!normalized) return null
  const parts = normalized.split('/')
  if (parts.length < 3) return null
  const host = parts[0]!
  if (/^[\d.]+$/.test(host) || /^\[?[0-9a-f:]+\]?$/i.test(host)) return null
  return { host, owner: parts[1]!, repo: parts[2]! }
}

const parentRepoSchema = lazySchema(() =>
  z.object({
    parent: z
      .object({ name: z.string(), owner: z.object({ login: z.string() }) })
      .nullish(),
  }),
)

/** The last one resolved, with the origin it was resolved for. */
let baseRepo: (Repo & { forOrigin: string }) | undefined

/**
 * The repository PRs are opened against: the `upstream` remote on the same
 * host, else the fork parent of origin, else origin.
 */
async function resolveBaseRepo(
  origin: HostedRepo,
  token: string,
): Promise<Repo> {
  const forOrigin = `${origin.host}/${origin.owner}/${origin.repo}`
  if (baseRepo?.forOrigin === forOrigin) return baseRepo
  const upstreamUrl = await getUpstreamRemoteUrl(),
    upstream = upstreamUrl ? parseRemoteRepo(upstreamUrl) : null
  if (upstream && upstream.host === origin.host) {
    baseRepo = { forOrigin, owner: upstream.owner, repo: upstream.repo }
    return baseRepo
  }
  const parent = await fetchParentRepo(origin, token)
  baseRepo = {
    forOrigin,
    ...(parent ?? { owner: origin.owner, repo: origin.repo }),
  }
  return baseRepo
}

async function getUpstreamRemoteUrl(): Promise<string | null> {
  const { stdout, code } = await execFileNoThrow(
    'git',
    ['config', '--get', 'remote.upstream.url'],
    { timeout: 2000, preserveOutputOnError: false },
  )
  return code === 0 && stdout.trim() ? stdout.trim() : null
}

/** The fork parent of `repo` over the REST API, or null. */
async function fetchParentRepo(
  repo: HostedRepo,
  token: string,
): Promise<Repo | null> {
  const apiBase =
    repo.host === 'github.com'
      ? 'https://api.github.com'
      : `https://${repo.host}/api/v3`
  const url = `${apiBase}/repos/${repo.owner}/${repo.repo}`
  try {
    const response = await fetch(url, {
      ...getProxyFetchOptions({ url }),
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': getClaudeCodeUserAgent(),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const parsed = parentRepoSchema().safeParse(await response.json()),
      parent = parsed.success ? parsed.data.parent : null
    return parent ? { owner: parent.owner.login, repo: parent.name } : null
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
 * How a PR should be colored: failing checks and requested changes are errors;
 * all checks done and no review required is success; other open PRs are
 * warnings.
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
        details.review === 'CHANGES_REQUESTED'
      ) {
        return 'error'
      }
      if (
        details.checks.pending === 0 &&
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
 * `gh pr view <ref>` with state, check rollup and review decision, cached for
 * 30 seconds per ref. Returns null when gh exits non-zero, prints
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
        'number,title,state,isDraft,statusCheckRollup,reviewDecision,additions,deletions',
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
        additions: data.additions,
        deletions: data.deletions,
      }
    } catch {
      return null
    }
  },
  30_000,
)

/**
 * fetchPrDetails that resolves to null with non-essential traffic off, while
 * rate-limited or on error.
 */
export function fetchPrDetailsSafe(url: string): Promise<PrDetails | null> {
  if (isEssentialTrafficOnly() || isPrStatusRateLimited()) {
    return Promise.resolve(null)
  }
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
  reviewDecision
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
 * Hold off after a 403 or 429 REST answer: for `retry-after`, else until
 * `x-ratelimit-reset`, else 60 seconds.
 */
function noteRateLimit(response: Response): void {
  const retryAfter = Number(response.headers.get('retry-after')),
    reset = Number(response.headers.get('x-ratelimit-reset'))
  rateLimitedUntil =
    Number.isFinite(retryAfter) && retryAfter > 0
      ? Date.now() + retryAfter * 1000
      : Number.isFinite(reset) && reset > 0
        ? reset * 1000
        : Date.now() + RATE_LIMIT_BACKOFF_MS
}

/**
 * Query many PRs with one aliased GraphQL request per host and batch of
 * PR_BATCH_SIZE, PR_BATCH_CONCURRENCY batches at a time. A batch that fails, or
 * starts while rate-limited, records null for its PRs, so the caller keeps
 * what it knew; every PR is null with non-essential traffic off. Non-matching
 * `/pull/<n>` URLs are returned in `unbatched` for the caller to fetch one by
 * one.
 */
export async function fetchPrStatusesBatch(urls: string[]): Promise<{
  statuses: Map<string, PrDetails | null>
  rateLimit: GhRateLimit | null
  unbatched: string[]
}> {
  const statuses = new Map<string, PrDetails | null>()
  const unbatched: string[] = []
  let rateLimit: GhRateLimit | null = null
  if (
    urls.length === 0 ||
    isEssentialTrafficOnly() ||
    Date.now() < rateLimitedUntil
  ) {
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
