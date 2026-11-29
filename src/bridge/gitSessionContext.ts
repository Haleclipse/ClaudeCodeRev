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
 * outcome branch is the actual branch (or the default branch when none is
 * given); empty when no branch can be determined.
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
  const build = (
    host: string,
    owner: string,
    name: string,
    revision: string | undefined,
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
          branches: revision ? [revision] : [],
        },
      },
    ],
  })

  const parsed = parseGitRemote(gitRepoUrl)
  if (parsed) {
    const revision =
      branch || defaultBranch || (await getDefaultBranch()) || undefined
    return build(parsed.host, parsed.owner, parsed.name, revision)
  }
  // Fallback: try parseGitHubRepository for owner/repo format
  const ownerRepo = parseGitHubRepository(gitRepoUrl)
  if (ownerRepo) {
    const [owner, name] = ownerRepo.split('/')
    if (owner && name) {
      const revision =
        branch || defaultBranch || (await getDefaultBranch()) || undefined
      return build('github.com', owner, name, revision)
    }
  }
  return { sources: [], outcomes: [] }
}

