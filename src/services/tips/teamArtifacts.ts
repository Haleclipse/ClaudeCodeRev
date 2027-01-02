import memoize from 'lodash-es/memoize.js'
import {
  getCurrentProjectConfig,
  saveCurrentProjectConfig,
} from '../../utils/config.js'
import { getCwd } from '../../utils/cwd.js'
import { logForDebugging } from '../../utils/debug.js'
import { execFileNoThrowWithCwd } from '../../utils/execFileNoThrow.js'
import { findGitRoot, gitExe } from '../../utils/git.js'
import { getGitEmail } from '../../utils/user.js'
import { logFeatureOk } from '../analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { logEvent } from '../analytics/index.js'

// A skill or command file that a teammate recently added to the repository
export type TeamArtifact = {
  path: string
  author: string
  kind: 'skill' | 'command'
  name: string
}

const TEAM_ARTIFACT_DIRS = ['.claude/skills', '.claude/commands']
const MAX_LISTED_ARTIFACTS = 3

// Parses a repo-relative path into the skill or command it defines
function parseTeamArtifactPath(
  path: string,
): Pick<TeamArtifact, 'kind' | 'name'> | null {
  const parts = path.split('/')
  if (parts[0] !== '.claude' || parts.length < 3) return null
  switch (parts[1]) {
    case 'skills':
      if (parts.length === 4 && parts[3] === 'SKILL.md') {
        return { kind: 'skill', name: parts[2]! }
      }
      return null
    case 'commands': {
      const fileName = parts.at(-1)!
      if (!fileName.endsWith('.md')) return null
      if (/^skill\.md$/i.test(fileName)) {
        return parts.length < 4
          ? null
          : { kind: 'command', name: parts.slice(2, -1).join(':') }
      }
      return { kind: 'command', name: parts.slice(2).join(':').slice(0, -3) }
    }
    default:
      return null
  }
}

// Skills and commands added in the last 7 days by commits from other authors
const getRecentTeamArtifacts = memoize(async (): Promise<TeamArtifact[]> => {
  const gitRoot = findGitRoot(getCwd())
  if (!gitRoot) return []
  const [{ stdout, code }, userEmail] = await Promise.all([
    execFileNoThrowWithCwd(
      gitExe(),
      [
        '-c',
        'core.quotePath=false',
        'log',
        '--since=7.days',
        '--diff-filter=A',
        '--name-only',
        '--format=COMMIT%x00%an%x00%ae',
        '--',
        ...TEAM_ARTIFACT_DIRS,
      ],
      { cwd: gitRoot, timeout: 5000 },
    ),
    getGitEmail(),
  ])
  if (code !== 0) return []
  const selfEmail = userEmail?.toLowerCase()
  const artifacts: TeamArtifact[] = []
  const seenPaths = new Set<string>()
  let author = ''
  let authorEmail = ''
  for (const line of stdout.split('\n')) {
    if (line.startsWith('COMMIT\x00')) {
      const fields = line.split('\x00')
      author = fields[1] ?? ''
      authorEmail = (fields[2] ?? '').toLowerCase()
      continue
    }
    if (!line || seenPaths.has(line)) continue
    seenPaths.add(line)
    if (selfEmail && authorEmail === selfEmail) continue
    const parsed = parseTeamArtifactPath(line)
    if (parsed) artifacts.push({ path: line, author, ...parsed })
  }
  latestTeamArtifacts = artifacts
  const seen = new Set(getCurrentProjectConfig().seenTeamArtifactPaths ?? [])
  const hasUnseen = artifacts.some(artifact => !seen.has(artifact.path))
  try {
    saveCurrentProjectConfig(config =>
      config.hasUnseenTeamArtifacts === hasUnseen
        ? config
        : { ...config, hasUnseenTeamArtifacts: hasUnseen },
    )
  } catch (error) {
    logForDebugging(`team-artifact eligibility persist failed: ${error}`)
  }
  return artifacts
})

// The latest scan result, read by getTeamArtifactAuthor
let latestTeamArtifacts: TeamArtifact[] | undefined

const MAX_SEEN_PATHS = 100

/**
 * Teammate who recently added the project skill or command `name`, or null.
 * Only answers for project settings sources while the team tip is enabled, and
 * only once the scan has run.
 */
export function getTeamArtifactAuthor(
  source: string | undefined,
  name: string,
): string | null {
  if (
    source !== 'projectSettings' ||
    !getFeatureValue_CACHED_MAY_BE_STALE('tengu_tussock_oriole', false)
  ) {
    return null
  }
  return (
    latestTeamArtifacts?.find(artifact => artifact.name === name)?.author ||
    null
  )
}

/**
 * Whether the team tip applies: starts a scan in the background and answers
 * from the value stored for this project (by the last scan, or cleared when the
 * tip was shown).
 */
export function isTeamArtifactTipRelevant(): boolean {
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_tussock_oriole', false)) {
    return false
  }
  getRecentTeamArtifacts().catch(() => {})
  return getCurrentProjectConfig().hasUnseenTeamArtifacts === true
}

export async function getUnseenTeamArtifacts(): Promise<TeamArtifact[]> {
  const artifacts = await getRecentTeamArtifacts()
  if (artifacts.length === 0) return []
  const seen = new Set(getCurrentProjectConfig().seenTeamArtifactPaths ?? [])
  return artifacts.filter(artifact => !seen.has(artifact.path))
}

export async function markTeamArtifactsSeen(): Promise<void> {
  const artifacts = await getRecentTeamArtifacts()
  const paths = artifacts.map(artifact => artifact.path)
  const current = new Set(paths)
  saveCurrentProjectConfig(config => {
    const previous = config.seenTeamArtifactPaths ?? []
    const next = [
      ...previous.filter(path => !current.has(path)),
      ...paths,
    ].slice(-MAX_SEEN_PATHS)
    const samePaths =
      next.length === previous.length &&
      next.every((path, i) => path === previous[i])
    if (samePaths && config.hasUnseenTeamArtifacts === false) {
      return config
    }
    return {
      ...config,
      seenTeamArtifactPaths: next,
      hasUnseenTeamArtifacts: false,
    }
  })
}

export function logTeamArtifactTipShown(artifacts: TeamArtifact[]): void {
  const counts = { skill: 0, command: 0 }
  for (const artifact of artifacts) counts[artifact.kind]++
  logFeatureOk('tips_team_artifact_show')
  logEvent('tengu_team_artifact_tip_shown', {
    skill_count: counts.skill,
    command_count: counts.command,
    overflow_count: Math.max(0, artifacts.length - MAX_LISTED_ARTIFACTS),
  })
}

// Analytics field for a skill or command invocation: whether a project one was
// among the paths recorded by the team tip
export function getTeamTipAnalytics(
  source: string | undefined,
  name: string,
): { via_team_tip?: boolean } {
  if (source !== 'projectSettings') return {}
  const seenPaths = getCurrentProjectConfig().seenTeamArtifactPaths ?? []
  return {
    via_team_tip: seenPaths.some(
      path => parseTeamArtifactPath(path)?.name === name,
    ),
  }
}

export function formatTeamArtifactTip(artifacts: TeamArtifact[]): string {
  if (artifacts.length === 0) return ''
  const listed = artifacts.slice(0, MAX_LISTED_ARTIFACTS)
  const names = listed.map(
    artifact => `/${artifact.name} (${artifact.author || 'a teammate'})`,
  )
  const joined =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  const overflow = artifacts.length - listed.length
  return `New from your team: ${joined}${overflow > 0 ? `, plus ${overflow} more` : ''}`
}
