import type { SDKMessage } from 'src/entrypoints/agentSdkTypes.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../../../services/analytics/featureHealth.js'
import { checkGate_CACHED_OR_BLOCKING } from '../../../services/analytics/growthbook.js'
import { isPolicyAllowed } from '../../../services/policyLimits/index.js'
import { getCwd } from '../../cwd.js'
import { detectCurrentRepositoryWithHost } from '../../detectRepository.js'
import { isEnvTruthy } from '../../envUtils.js'
import { findGitRoot } from '../../git.js'
import { getInitialSettings } from '../../settings/settings.js'
import type { EnvironmentResource } from '../../teleport/environments.js'
import type { TodoList } from '../../todo/types.js'
import {
  checkGithubAppInstalled,
  checkNeedsClaudeAiLogin,
  fetchRemoteEnvironmentsForEligibility,
  isInsideGitRepo,
} from './preconditions.js'

/**
 * Background remote session type for managing teleport sessions
 */
export type BackgroundRemoteSession = {
  id: string
  command: string
  startTime: number
  status: 'starting' | 'running' | 'completed' | 'failed' | 'killed'
  todoList: TodoList
  title: string
  type: 'remote_session'
  log: SDKMessage[]
}

/**
 * Precondition failures for background remote sessions
 */
export type BackgroundRemoteSessionPrecondition =
  | { type: 'not_logged_in' }
  | { type: 'not_in_git_repo'; cwd: string }
  | { type: 'no_git_remote' }
  | { type: 'github_app_not_installed' }
  | { type: 'policy_blocked' }

/**
 * Checks eligibility for creating a background remote session
 * Returns an array of failed preconditions (empty array means all checks passed)
 *
 * @returns Array of failed preconditions
 */
export async function checkBackgroundRemoteSessionEligibility({
  allowBundle = false,
  cwd,
}: {
  allowBundle?: boolean
  /** Repository directory; defaults to the current working directory */
  cwd?: string
} = {}): Promise<BackgroundRemoteSessionPrecondition[]> {
  const errors: BackgroundRemoteSessionPrecondition[] = []

  // Check policy first - if blocked, no need to check other preconditions
  if (!isPolicyAllowed('allow_remote_sessions')) {
    errors.push({ type: 'policy_blocked' })
    logFeatureSad('bg_remote_eligibility_check', 'policy_blocked')
    return errors
  }

  const [needsLogin, repository] = await Promise.all([
    checkNeedsClaudeAiLogin(),
    detectCurrentRepositoryWithHost(cwd),
  ])
  let environments: EnvironmentResource[] | null = null

  if (needsLogin) {
    errors.push({ type: 'not_logged_in' })
  } else {
    // Only query environments with a valid login.
    // fetchRemoteEnvironmentsForEligibility rethrows 401s, which are reported
    // as not_logged_in.
    try {
      // An empty list is not a failure: teleportToRemote auto-creates the
      // default cloud environment.
      environments = await fetchRemoteEnvironmentsForEligibility()
    } catch {
      errors.push({ type: 'not_logged_in' })
    }
  }

  // A configured default environment of kind byoc skips the GitHub App check.
  const defaultEnvironmentId =
    getInitialSettings()?.remote?.defaultEnvironmentId
  const defaultEnvironmentIsByoc =
    defaultEnvironmentId !== undefined &&
    environments !== null &&
    environments.some(
      env =>
        env.environment_id === defaultEnvironmentId && env.kind === 'byoc',
    )

  // When bundle seeding is on, a local git root is enough — CCR can seed from
  // a local bundle. No GitHub remote or app needed. Same gate as
  // teleport.tsx bundleSeedGateOn.
  const bundleSeedGateOn =
    allowBundle &&
    (isEnvTruthy(process.env.CCR_FORCE_BUNDLE) ||
      isEnvTruthy(process.env.CCR_ENABLE_BUNDLE) ||
      (await checkGate_CACHED_OR_BLOCKING('tengu_ccr_bundle_seed_enabled')))

  if (!(await isInsideGitRepo(cwd))) {
    errors.push({ type: 'not_in_git_repo', cwd: cwd ?? getCwd() })
  } else if (bundleSeedGateOn && findGitRoot(cwd ?? getCwd()) !== null) {
    // has .git/, bundle will work — skip remote+app checks
  } else if (repository === null) {
    errors.push({ type: 'no_git_remote' })
  } else if (!defaultEnvironmentIsByoc && repository.host === 'github.com') {
    const hasGithubApp = await checkGithubAppInstalled(
      repository.owner,
      repository.name,
    )
    if (!hasGithubApp) {
      errors.push({ type: 'github_app_not_installed' })
    }
  }

  if (errors.length === 0) {
    logFeatureOk('bg_remote_eligibility_check')
  } else {
    logFeatureBad('bg_remote_eligibility_check', errors[0]!.type)
  }
  return errors
}
