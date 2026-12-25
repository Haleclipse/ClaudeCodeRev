/**
 * The GitHub token for a host: from the environment, else from `gh auth token`.
 * Results (including none) are kept per host until cleared.
 */
import { execFileNoThrow } from './execFileNoThrow.js'
import { which } from './which.js'

const tokens = new Map<string, string | null>()

export async function getGithubToken(host: string): Promise<string | null> {
  const known = tokens.get(host)
  if (known !== undefined) return known
  const token = await resolveGithubToken(host)
  tokens.set(host, token)
  return token
}

export function clearGithubToken(host: string): void {
  tokens.delete(host)
}

/**
 * `GH_TOKEN` / `GITHUB_TOKEN` for github.com, the enterprise variables for the
 * host named by `GH_HOST`, else what `gh` has stored for the host.
 */
async function resolveGithubToken(host: string): Promise<string | null> {
  const fromEnv =
    host === 'github.com'
      ? process.env.GH_TOKEN || process.env.GITHUB_TOKEN
      : process.env.GH_HOST === host
        ? process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN
        : undefined
  if (fromEnv) return fromEnv
  const ghPath = await which('gh')
  if (!ghPath) return null
  const { stdout, code } = await execFileNoThrow(
    'gh',
    ['auth', 'token', '--hostname', host],
    {
      timeout: 5000,
      preserveOutputOnError: false,
      env: {
        ...process.env,
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
        GH_ENTERPRISE_TOKEN: '',
        GITHUB_ENTERPRISE_TOKEN: '',
      },
    },
  )
  if (code !== 0) return null
  const token = stdout.trim()
  return token.length > 0 ? token : null
}
