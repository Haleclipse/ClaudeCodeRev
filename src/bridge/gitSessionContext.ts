// Git source / outcome context (session sources and outcomes) for remote
// sessions, shared by createBridgeSession and createCodeSession.

export type GitSource = {
  type: 'git_repository'
  url: string
  revision?: string
}

export type GitOutcome = {
  type: 'git_repository'
  git_info: { type: 'github'; repo: string; branches: string[] }
}

/**
 * Build the git sources / outcomes for a session from the remote URL. The
 * source revision is the actual branch (or the default branch when none is
 * given). The outcome lists it only when it differs from the default branch.
 */
export async function buildGitSessionContext(
  gitRepoUrl: string | null,
  branch: string,
  defaultBranch?: string,
): Promise<{ sources: GitSource[]; outcomes: GitOutcome[] }> {
  if (!gitRepoUrl) return { sources: [], outcomes: [] }
  const { parseGitRemote, parseGitHubRepository } = await import(
    '../utils/detectRepository.js'
  )
  const { getDefaultBranch } = await import('../utils/git.js')
  const baseBranch = defaultBranch || (await getDefaultBranch()) || ''
  const revision = branch || baseBranch || undefined
  const outcomeBranches = revision && revision !== baseBranch ? [revision] : []
  const build = (
    host: string,
    owner: string,
    name: string,
  ): { sources: GitSource[]; outcomes: GitOutcome[] } => ({
    sources: [
      {
        type: 'git_repository',
        url: `https://${host}/${owner}/${name}`,
        revision,
      },
    ],
    outcomes: [
      {
        type: 'git_repository',
        git_info: {
          type: 'github',
          repo: `${owner}/${name}`,
          branches: outcomeBranches,
        },
      },
    ],
  })

  const parsed = parseGitRemote(gitRepoUrl)
  if (parsed) return build(parsed.host, parsed.owner, parsed.name)
  // Fallback: try parseGitHubRepository for owner/repo format
  const ownerRepo = parseGitHubRepository(gitRepoUrl)
  if (ownerRepo) {
    const [owner, name] = ownerRepo.split('/')
    if (owner && name) return build('github.com', owner, name)
  }
  return { sources: [], outcomes: [] }
}

