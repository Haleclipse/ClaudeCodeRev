import { checkGate_CACHED_OR_BLOCKING } from '../../services/analytics/growthbook.js'
import { getCwd } from '../cwd.js'
import { detectCurrentRepositoryWithHost } from '../detectRepository.js'
import { isEnvTruthy } from '../envUtils.js'
import { findGitRoot } from '../git.js'
import { checkGithubAppInstalled } from '../background/remote/preconditions.js'

/**
 * Where an ultraplan session can source the repository from, for the
 * first-run launch dialog: whether bundle seeding is enabled, and whether
 * the git remote can be cloned.
 */
export type UltraplanSourceInfo = {
  cloneViable: boolean
  bundleSeedEnabled: boolean
}

/**
 * Bundle seeding is enabled inside a git repo when CCR_ENABLE_BUNDLE or the
 * tengu_ccr_bundle_seed_enabled gate is on. When it's off, cloneViable is
 * false. Otherwise the remote is clone-viable when there is one and it's
 * either not github.com or has the GitHub App installed.
 */
export async function probeUltraplanSource(): Promise<UltraplanSourceInfo> {
  const [repoInfo, bundleSeedGateOn] = await Promise.all([
    detectCurrentRepositoryWithHost(),
    checkGate_CACHED_OR_BLOCKING('tengu_ccr_bundle_seed_enabled'),
  ])
  const bundleSeedEnabled =
    findGitRoot(getCwd()) !== null &&
    (isEnvTruthy(process.env.CCR_ENABLE_BUNDLE) || bundleSeedGateOn)
  if (!bundleSeedEnabled) {
    return { cloneViable: false, bundleSeedEnabled }
  }
  return {
    cloneViable:
      repoInfo !== null &&
      (repoInfo.host !== 'github.com' ||
        (await checkGithubAppInstalled(repoInfo.owner, repoInfo.name))),
    bundleSeedEnabled,
  }
}
