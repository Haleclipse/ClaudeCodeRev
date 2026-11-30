import isEqual from 'lodash-es/isEqual.js'
import { sep } from 'path'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import {
  addWatchedRepo,
  getCachedBranchForRepo,
  onRepoBranchChange,
} from '../utils/git/gitFilesystem.js'
import { jsonParse } from '../utils/slowOperations.js'

/**
 * Repo checkouts of a multi-repo session.
 *
 * CLAUDE_CODE_REPO_CHECKOUTS maps checkout name → directory (JSON object);
 * unset means a single checkout "" at the cwd. CLAUDE_CODE_BASE_REFS maps
 * checkout name → base ref for diffs. Both are parsed once and cached.
 */

export type RepoBranchesMetadata = {
  current_branches: Record<string, string | null>
}

// JSON object → Map of its string-valued entries; empty on unset or invalid.
function parseEnvMap(json: string | undefined): Map<string, string> {
  const map = new Map<string, string>()
  if (!json) return map
  try {
    const parsed = jsonParse(json)
    if (parsed && typeof parsed === 'object') {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') map.set(key, value)
      }
    }
  } catch (error) {
    logForDebugging(
      `[repo-checkouts] Failed to parse env map: ${errorMessage(error)}`,
      { level: 'error' },
    )
  }
  return map
}

export function getRepoCheckouts(): Map<string, string> {
  if (checkouts) return checkouts
  const env = process.env.CLAUDE_CODE_REPO_CHECKOUTS
  if (!env) {
    checkouts = new Map([['', getCwd()]])
    return checkouts
  }
  checkouts = parseEnvMap(env)
  return checkouts
}

export function getBaseRefs(): Map<string, string> {
  if (baseRefs) return baseRefs
  baseRefs = parseEnvMap(process.env.CLAUDE_CODE_BASE_REFS)
  return baseRefs
}

/** Name of the checkout whose directory is path or contains it. */
export function findCheckoutKeyForPath(path: string): string | undefined {
  for (const [key, dir] of getRepoCheckouts()) {
    if (path === dir || path.startsWith(dir + sep)) return key
  }
  return undefined
}

/**
 * Watch every checkout's HEAD; on a branch change, re-read the branches and
 * report them through onChange when they differ from the last report.
 */
export async function startRepoBranchTracking(
  onChange: (metadata: RepoBranchesMetadata) => void,
): Promise<void> {
  onBranchesChanged = onChange
  for (const [, dir] of getRepoCheckouts()) await addWatchedRepo(dir)
  onRepoBranchChange(() => void refreshRepoBranches())
}

export async function refreshRepoBranches(): Promise<void> {
  const repos = getRepoCheckouts()
  if (repos.size === 0) return
  const branches: Record<string, string | null> = {}
  for (const [key, dir] of repos) {
    const branch = await getCachedBranchForRepo(dir)
    if (branch !== undefined) branches[key] = branch
  }
  if (isEqual(branches, lastReportedBranches)) return
  lastReportedBranches = branches
  onBranchesChanged?.({ current_branches: branches })
}

let checkouts: Map<string, string> | null = null
let baseRefs: Map<string, string> | null = null
let onBranchesChanged: ((metadata: RepoBranchesMetadata) => void) | null =
  null
let lastReportedBranches: Record<string, string | null> = {}
