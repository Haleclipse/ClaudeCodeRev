import { mkdir, readFile, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { getIsNonInteractiveSession } from '../bootstrap/state.js'
import { uniq } from './array.js'
import { getGlobalConfig, saveGlobalConfig } from './config.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { isENOENT } from './errors.js'
import { execFileNoThrow } from './execFileNoThrow.js'
import { logError } from './log.js'
import { isEssentialTrafficOnly } from './privacyLevel.js'
import { jsonParse, jsonStringify } from './slowOperations.js'

export type ClosedIssue = {
  number: number
  title: string
  closedAt: string
}

const GH_TIMEOUT_MS = 5000
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const LOOKBACK_DAYS = 30

function getClosedIssuesCachePath(): string {
  return join(getClaudeConfigHomeDir(), 'cache', 'my-closed-issues.json')
}

function getSearchSinceDate(now: number): string {
  return new Date(now - LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
}

/**
 * Query the user's recently closed claude-code issues with `gh` and refresh the
 * cache file, at most once per check interval.
 * Returns the time spent in `gh`, or null when the check is skipped.
 */
export async function fetchClosedIssues(): Promise<number | null> {
  if (getIsNonInteractiveSession()) return null
  if (isEssentialTrafficOnly()) return null

  const config = getGlobalConfig()
  const now = Date.now()
  if (now - (config.closedIssuesLastChecked ?? 0) < CHECK_INTERVAL_MS) {
    return null
  }

  const startedAt = now
  const { stdout, code } = await execFileNoThrow(
    'gh',
    [
      'issue',
      'list',
      '-R',
      'anthropics/claude-code',
      '--author',
      '@me',
      '--state',
      'closed',
      '--search',
      `closed:>${getSearchSinceDate(now)}`,
      '--json',
      'number,title,closedAt,stateReason',
      '--limit',
      '30',
    ],
    { timeout: GH_TIMEOUT_MS, preserveOutputOnError: false },
  )
  const elapsedMs = Date.now() - startedAt

  let issues: ClosedIssue[] | null = null
  if (code === 0) {
    try {
      const results = jsonParse(stdout) as Array<
        ClosedIssue & { stateReason: string }
      >
      issues = results
        .filter(issue => issue.stateReason === 'COMPLETED')
        .map(issue => ({
          number: issue.number,
          title: issue.title,
          closedAt: issue.closedAt,
        }))
    } catch (error) {
      logForDebugging(`Failed to parse gh issue list output: ${error}`, {
        level: 'error',
      })
    }
  }

  if (issues !== null) {
    try {
      const cachePath = getClosedIssuesCachePath()
      await mkdir(dirname(cachePath), { recursive: true })
      await writeFile(cachePath, jsonStringify(issues), { encoding: 'utf-8' })
    } catch (error) {
      logForDebugging(`Failed to write closed-issues cache: ${error}`, {
        level: 'error',
      })
    }
  }

  // Drop acknowledged numbers that the query no longer returns
  const acknowledged = config.closedIssuesAcknowledged ?? []
  let nextAcknowledged = acknowledged
  if (issues !== null) {
    const closedNumbers = new Set(issues.map(issue => issue.number))
    nextAcknowledged = acknowledged.filter(n => closedNumbers.has(n))
  }
  const acknowledgedChanged =
    nextAcknowledged.length !== acknowledged.length ||
    nextAcknowledged.some((n, i) => n !== acknowledged[i])

  saveGlobalConfig(current => ({
    ...current,
    closedIssuesLastChecked: now,
    ...(acknowledgedChanged && { closedIssuesAcknowledged: nextAcknowledged }),
  }))
  return elapsedMs
}

export async function readCachedClosedIssues(): Promise<ClosedIssue[]> {
  try {
    const content = await readFile(getClosedIssuesCachePath(), {
      encoding: 'utf-8',
    })
    const parsed = jsonParse(content)
    return Array.isArray(parsed) ? parsed : []
  } catch (error) {
    if (!isENOENT(error)) logError(error)
    return []
  }
}

export function filterUnacknowledgedIssues(
  issues: ClosedIssue[],
): ClosedIssue[] {
  const acknowledged = new Set(
    getGlobalConfig().closedIssuesAcknowledged ?? [],
  )
  return issues.filter(issue => !acknowledged.has(issue.number))
}

export function acknowledgeClosedIssues(issueNumbers: number[]): void {
  if (issueNumbers.length === 0) return
  const acknowledged = getGlobalConfig().closedIssuesAcknowledged ?? []
  const next = uniq([...acknowledged, ...issueNumbers])
  if (next.length === acknowledged.length) return
  saveGlobalConfig(current => ({
    ...current,
    closedIssuesAcknowledged: next,
  }))
}
