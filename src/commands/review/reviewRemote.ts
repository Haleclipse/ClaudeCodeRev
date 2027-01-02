/**
 * Teleported /ultrareview execution. Creates a CCR session with the current repo,
 * sends the review prompt as the initial message, and registers a
 * RemoteAgentTask so the polling loop pipes results back into the local
 * session via task-notification. Mirrors the /ultraplan → CCR flow.
 *
 * TODO(#22051): pass useBundleMode once landed so local-only / uncommitted
 * repo state is captured. The GitHub-clone path (current) only works for
 * pushed branches on repos with the Claude GitHub app installed.
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { fetchUltrareviewPreflight } from '../../services/api/ultrareviewQuota.js'
import type { ToolUseContext } from '../../Tool.js'
import {
  checkRemoteAgentEligibility,
  formatPreconditionError,
  getRemoteTaskSessionUrl,
  registerRemoteAgentTask,
} from '../../tasks/RemoteAgentTask/RemoteAgentTask.js'
import { isInsideGitRepo } from '../../utils/background/remote/preconditions.js'
import { getCwd } from '../../utils/cwd.js'
import { detectCurrentRepositoryWithHost } from '../../utils/detectRepository.js'
import { execFileNoThrow } from '../../utils/execFileNoThrow.js'
import { getBranch, getDefaultBranch, gitExe } from '../../utils/git.js'
import { isRepoTooLargeToBundle } from '../../utils/teleport/gitBundle.js'
import { teleportToRemote } from '../../utils/teleport.js'
import {
  getUltrareviewConfig,
  getUltrareviewCostNote,
  getUltrareviewDurationNote,
  getUltrareviewModel,
  isUltrareviewEnabled,
} from './ultrareviewEnabled.js'

export { getUltrareviewCostNote, getUltrareviewDurationNote }

// One-time session flag: once the user confirms overage billing via the
// dialog, all subsequent /ultrareview invocations in this session proceed
// without re-prompting.
let sessionOverageConfirmed = false

export function confirmOverage(): void {
  sessionOverageConfirmed = true
}

export type ReviewScope =
  | { mode: 'pr'; prNumber: string; repo: string }
  | {
      mode: 'branch'
      headBranch: string
      baseBranch: string
      mergeBaseSha: string
      diffStat: string
    }

/**
 * Work out what to review from the command args: a bare number selects that
 * PR of the current GitHub repository; anything else reviews the current branch
 * against the fork point with the named base branch (the default branch when
 * no name is given), and fails early when there is no fork point or nothing
 * changed.
 */
export async function resolveReviewScope(
  args: string,
): Promise<{ ok: true; scope: ReviewScope } | { ok: false; error: string }> {
  if (!(await isInsideGitRepo())) {
    logEvent('tengu_review_remote_precondition_failed', {})
    return {
      ok: false,
      error: `/ultrareview needs a git repository so it can clone your code into a cloud sandbox, but ${getCwd()} is not inside one. Run "git init" here to create a repository, or cd into an existing one.`,
    }
  }
  const trimmed = args.trim()
  if (/^\d+$/.test(trimmed)) {
    const repo = await detectCurrentRepositoryWithHost()
    if (!repo) {
      logEvent('tengu_review_remote_precondition_failed', {})
      return {
        ok: false,
        error:
          '/ultrareview <PR#> needs a GitHub remote so it knows which repository the PR is in. If this project is not on GitHub yet, run "gh repo create --source=. --push" to create one; if a GitHub repo already exists, run "git remote add origin REPO_URL". Or run /ultrareview with no argument to review your current branch instead.',
      }
    }
    if (repo.host !== 'github.com') {
      logEvent('tengu_review_remote_precondition_failed', {})
      return {
        ok: false,
        error: `PR mode only supports github.com repositories — this remote is on ${repo.host}. Run \`/ultrareview\` (no number) to review your current branch instead.`,
      }
    }
    return {
      ok: true,
      scope: {
        mode: 'pr',
        prNumber: trimmed,
        repo: `${repo.owner}/${repo.name}`,
      },
    }
  }

  if (await isRepoTooLargeToBundle()) {
    logEvent('tengu_review_remote_precondition_failed', {})
    return {
      ok: false,
      error:
        'Repo is too large to bundle. Push a PR and use `/ultrareview <PR#>` instead.',
    }
  }

  // A named base branch must exist, on origin or locally
  if (trimmed) {
    const refExists = async (ref: string) =>
      (
        await execFileNoThrow(
          gitExe(),
          ['rev-parse', '--verify', '--quiet', ref],
          { preserveOutputOnError: false },
        )
      ).code === 0
    if (!(await refExists(`origin/${trimmed}`)) && !(await refExists(trimmed))) {
      logEvent('tengu_review_remote_precondition_failed', {})
      return {
        ok: false,
        error: `"${trimmed}" is not a branch in this repo. /ultrareview takes a PR number, a branch name, or no argument (reviews your current branch). Try /ultrareview by itself.`,
      }
    }
  }

  const baseBranch = trimmed || (await getDefaultBranch()) || 'main'
  const headBranch = (await getBranch()) || 'HEAD'
  const runMergeBase = async (ref: string) =>
    execFileNoThrow(gitExe(), ['merge-base', ref, 'HEAD'], {
      preserveOutputOnError: false,
    })
  let { stdout: mbOut, code: mbCode } = await runMergeBase(
    `origin/${baseBranch}`,
  )
  if (mbCode !== 0) {
    ;({ stdout: mbOut, code: mbCode } = await runMergeBase(baseBranch))
  }
  // Env-manager's `git remote remove origin` after bundle-clone
  // deletes refs/remotes/origin/* — the base branch name won't resolve
  // in the container. Pass the merge-base SHA instead: it's reachable
  // from HEAD's history so `git diff <sha>` works without a named ref.
  const mergeBaseSha = mbOut.trim()
  if (mbCode !== 0 || !mergeBaseSha) {
    logEvent('tengu_review_remote_precondition_failed', {})
    const hint = trimmed
      ? `Make sure ${baseBranch} exists locally or on origin (try \`git fetch origin ${baseBranch}\`).`
      : `Pass the base branch explicitly (e.g. \`/ultrareview develop\`) or make sure you're in a git repo with a ${baseBranch} branch.`
    return {
      ok: false,
      error: `Could not find merge-base with ${baseBranch}. ${hint}`,
    }
  }

  // Bail early on empty diffs instead of launching a container that
  // will just echo "no changes".
  const { stdout: diffStat, code: diffCode } = await execFileNoThrow(
    gitExe(),
    ['diff', '--shortstat', mergeBaseSha],
    { preserveOutputOnError: false },
  )
  if (diffCode === 0 && !diffStat.trim()) {
    logEvent('tengu_review_remote_precondition_failed', {})
    return {
      ok: false,
      error: `It doesn't look like you have any new commits or changes to review against your ${baseBranch} branch. Stage or commit them first?`,
    }
  }

  return {
    ok: true,
    scope: {
      mode: 'branch',
      headBranch,
      baseBranch,
      mergeBaseSha,
      diffStat: diffStat.trim(),
    },
  }
}

export type OverageGate =
  | { kind: 'proceed'; billingNote: string }
  | {
      kind: 'blocked'
      reason: string
      message: string
      actionUrl: string | null
    }
  | { kind: 'needs-confirm'; body: string; billingNote: string }

/**
 * Determine whether the user can launch an ultrareview and under what
 * billing terms, from the server-side preflight.
 */
export async function checkOverageGate(): Promise<OverageGate> {
  const preflight = await fetchUltrareviewPreflight()
  // No preflight info (not available or endpoint down) — let it through,
  // server-side billing will handle it.
  if (!preflight) {
    return { kind: 'proceed', billingNote: '' }
  }
  const billingNote = preflight.billing_note ?? ''
  switch (preflight.action) {
    case 'proceed':
      return { kind: 'proceed', billingNote }
    case 'blocked':
      return {
        kind: 'blocked',
        reason: preflight.blocked?.reason ?? 'server',
        message:
          preflight.blocked?.message ??
          'Ultrareview is unavailable for your organization.',
        actionUrl: preflight.blocked?.action_url ?? null,
      }
    case 'confirm': {
      if (sessionOverageConfirmed) {
        return { kind: 'proceed', billingNote }
      }
      return {
        kind: 'needs-confirm',
        body: `This review bills as usage credits (${getUltrareviewCostNote()}).`,
        billingNote,
      }
    }
  }
}

export type RemoteReviewLaunchResult =
  | { launched: false; blocks: ContentBlockParam[] }
  | {
      launched: true
      sessionId: string
      sessionUrl: string
      taskId: string | undefined
      title: string
      blocks: ContentBlockParam[]
    }

/**
 * Launch a teleported review session. Returns the launch outcome as
 * ContentBlockParam[] for injection into the local conversation (model is then
 * queried with this content, so it can narrate the launch to the user),
 * together with whether the session was actually launched.
 *
 * Recoverable failures (failed preconditions, bundle too large) return
 * launched: false with a user-facing message; null is returned on other
 * failures, and the caller reports that the remote session failed to launch.
 * Reason is captured in analytics.
 *
 * Caller must run checkOverageGate() BEFORE calling this function
 * (ultrareviewCommand.tsx handles the dialog).
 */
export async function launchRemoteReview(
  scope: ReviewScope,
  context: ToolUseContext,
  billingNote: string,
  options?: { skipTaskRegistration?: boolean },
): Promise<RemoteReviewLaunchResult | null> {
  const failed = (text: string): RemoteReviewLaunchResult => ({
    launched: false,
    blocks: [{ type: 'text', text }],
  })
  const eligibility = await checkRemoteAgentEligibility({ allowBundle: true })
  // Synthetic DEFAULT_CODE_REVIEW_ENVIRONMENT_ID works without per-org CCR
  // setup. Server-side quota consume at session creation routes billing:
  // first N zero-rate, then anthropic:cccr org-service-key (overage-only).
  if (!eligibility.eligible) {
    const blockers = eligibility.errors
    if (blockers.length > 0) {
      logEvent('tengu_review_remote_precondition_failed', {
        precondition_errors: blockers
          .map(e => e.type)
          .join(
            ',',
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      // Missing repository or remote: spell out how to set one up
      const reasons = blockers
        .map(e => {
          if (e.type === 'not_in_git_repo') {
            return `/ultrareview needs a git repository so it can clone your code into a cloud sandbox, but ${getCwd()} is not inside one. Run "git init" here to create a repository, or cd into an existing one.`
          }
          if (e.type === 'no_git_remote') {
            return '/ultrareview needs a GitHub remote so it can clone this repository into the cloud. If this project is not on GitHub yet, run "gh repo create --source=. --push" to create one; if a GitHub repo already exists, run "git remote add origin REPO_URL && git push -u origin HEAD".'
          }
          return formatPreconditionError(e)
        })
        .join('\n')
      return failed(`Ultrareview cannot launch:\n${reasons}`)
    }
  }

  // Synthetic code_review env. Go taggedid.FromUUID(TagEnvironment,
  // UUID{...,0x02}) encodes with version prefix '01' — NOT Python's
  // legacy tagged_id() format. Verified in prod.
  const CODE_REVIEW_ENV_ID = 'env_011111111111111111111113'
  // Lite-review bypasses bughunter.go entirely, so it doesn't see the
  // webhook's bug_hunter_config (different GB project). These env vars are
  // the only tuning surface — without them, run_hunt.sh's bash defaults
  // apply (60min, 120s agent timeout), and 120s kills verifiers mid-run
  // which causes infinite respawn.
  //
  // total_wallclock must stay below RemoteAgentTask's 30min poll timeout
  // with headroom for finalization (~3min synthesis). Per-field guards
  // match autoDream.ts — GB cache can return stale wrong-type values.
  const raw = getUltrareviewConfig()
  const posInt = (v: unknown, fallback: number, max: number): number => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
    const n = Math.floor(v)
    if (n <= 0) return fallback
    return n > max ? fallback : n
  }
  // Upper bounds: 27min on wallclock leaves ~3min for finalization under
  // RemoteAgentTask's 30min poll timeout. If GB is set above that, the
  // hang we're fixing comes back — fall to the safe default instead.
  const model = getUltrareviewModel()
  const commonEnvVars = {
    BUGHUNTER_DRY_RUN: '1',
    BUGHUNTER_FLEET_SIZE: String(posInt(raw?.fleet_size, 5, 20)),
    BUGHUNTER_MAX_DURATION: String(posInt(raw?.max_duration_minutes, 10, 25)),
    BUGHUNTER_AGENT_TIMEOUT: String(
      posInt(raw?.agent_timeout_seconds, 600, 1800),
    ),
    BUGHUNTER_TOTAL_WALLCLOCK: String(
      posInt(raw?.total_wallclock_minutes, 22, 27),
    ),
    ...(model && { BUGHUNTER_MODEL: model }),
    ...(process.env.BUGHUNTER_DEV_BUNDLE_B64 && {
      BUGHUNTER_DEV_BUNDLE_B64: process.env.BUGHUNTER_DEV_BUNDLE_B64,
    }),
  }

  let session
  let command
  let target
  let scopeNote = ''
  let createFailMessage: string | undefined
  if (scope.mode === 'pr') {
    // PR mode: refs/pull/N/head via github.com. Orchestrator --pr N.
    const repo = await detectCurrentRepositoryWithHost()
    if (!repo || repo.host !== 'github.com') {
      logEvent('tengu_review_remote_precondition_failed', {})
      return null
    }
    session = await teleportToRemote({
      initialMessage: null,
      source: 'ultrareview',
      description: `ultrareview: ${repo.owner}/${repo.name}#${scope.prNumber}`,
      signal: context.abortController.signal,
      branchName: `refs/pull/${scope.prNumber}/head`,
      environmentId: CODE_REVIEW_ENV_ID,
      tags: ['ultrareview'],
      environmentVariables: {
        BUGHUNTER_PR_NUMBER: scope.prNumber,
        BUGHUNTER_REPOSITORY: `${repo.owner}/${repo.name}`,
        ...commonEnvVars,
      },
      onCreateFail: message => {
        createFailMessage = message
      },
    })
    command = `/ultrareview ${scope.prNumber}`
    target = `${repo.owner}/${repo.name}#${scope.prNumber}`
  } else {
    // Branch mode: bundle the working tree, orchestrator diffs against
    // the fork point. No PR, no existing comments, no dedup.
    const { headBranch, baseBranch, mergeBaseSha, diffStat } = scope
    scopeNote = diffStat
    let bundleFailMessage: string | undefined
    session = await teleportToRemote({
      initialMessage: null,
      source: 'ultrareview',
      description: `ultrareview: ${headBranch}`,
      signal: context.abortController.signal,
      useBundle: true,
      bundleBaseRef: mergeBaseSha,
      environmentId: CODE_REVIEW_ENV_ID,
      tags: ['ultrareview'],
      environmentVariables: {
        BUGHUNTER_BASE_BRANCH: mergeBaseSha,
        ...commonEnvVars,
      },
      onBundleFail: message => {
        bundleFailMessage = message
      },
      onCreateFail: message => {
        createFailMessage = message
      },
    })
    if (!session) {
      logEvent('tengu_review_remote_teleport_failed', {})
      return failed(
        bundleFailMessage ??
          (createFailMessage
            ? `Ultrareview could not start the remote session: ${createFailMessage}`
            : 'Repo is too large. Push a PR and use `/ultrareview <PR#>` instead.'),
      )
    }
    command = '/ultrareview'
    target =
      headBranch === baseBranch ? headBranch : `${headBranch} → ${baseBranch}`
  }

  if (!session) {
    logEvent('tengu_review_remote_teleport_failed', {})
    if (createFailMessage) {
      return failed(
        `Ultrareview could not start the remote session: ${createFailMessage}`,
      )
    }
    return null
  }
  let taskId: string | undefined
  if (!options?.skipTaskRegistration) {
    taskId = registerRemoteAgentTask({
      remoteTaskType: 'ultrareview',
      session,
      command,
      context,
      isRemoteReview: true,
    }).taskId
  }
  logEvent('tengu_review_remote_launched', {})
  const sessionUrl = getRemoteTaskSessionUrl(session.id)
  // Concise — the tool-output block is visible to the user. The instruction to
  // acknowledge the launch without repeating the target, URL or billing note is
  // sent separately as metaMessages (launchAndDone in ultrareviewCommand.tsx).
  const billingLine = billingNote.trim() ? `${billingNote.trim()}\n` : ''
  const scopeLine = scopeNote ? `\nScope: ${scopeNote}` : ''
  return {
    launched: true,
    sessionId: session.id,
    sessionUrl,
    taskId,
    title: session.title,
    blocks: [
      {
        type: 'text',
        text: `${billingLine}Ultrareview launched for ${target} (${getUltrareviewDurationNote()}, runs in the cloud). Track: ${sessionUrl}${scopeLine}`,
      },
    ],
  }
}

export type UltrareviewLaunchResult =
  | { status: 'error'; message: string }
  | {
      status: 'blocked'
      message: string
      actionUrl: string | null
    }
  | { status: 'needs-confirm'; body: string; billingNote: string }
  | {
      status: 'launched'
      sessionId: string
      sessionUrl: string
      taskId: string | undefined
      title: string
      message: string
      billingNote: string
    }

/**
 * SDK-side /ultrareview entry (the `ultrareview_launch` control request).
 * Same flow as the slash command, but the confirm step is driven by the
 * caller: without `confirm`, the launch is reported back as `needs-confirm`
 * (with the overage dialog's text when the overage gate needs confirmation)
 * instead of rendering the dialog.
 */
export async function launchUltrareviewFromSdk(
  args: string,
  options: {
    confirm: boolean
    context: ToolUseContext
    skipTaskRegistration?: boolean
  },
): Promise<UltrareviewLaunchResult> {
  if (!isUltrareviewEnabled()) {
    return { status: 'error', message: 'Ultrareview is currently unavailable.' }
  }
  const resolved = await resolveReviewScope(args)
  if (!resolved.ok) {
    return {
      status: 'error',
      message: (resolved as { ok: false; error: string }).error,
    }
  }
  const gate = await checkOverageGate()
  if (gate.kind === 'blocked') {
    logEvent('tengu_review_overage_blocked', {
      reason:
        gate.reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      status: 'blocked',
      message: gate.message,
      actionUrl: gate.actionUrl,
    }
  }
  if (gate.kind === 'needs-confirm') {
    logEvent('tengu_review_overage_dialog_shown', {})
    if (!options.confirm) {
      return {
        status: 'needs-confirm',
        body: gate.body,
        billingNote: gate.billingNote,
      }
    }
    confirmOverage()
  }
  // Without `confirm` nothing is launched: report what would be reviewed, and
  // the expected duration and cost
  if (!options.confirm) {
    return {
      status: 'needs-confirm',
      body: `${
        resolved.scope.mode === 'pr'
          ? `Reviewing PR ${resolved.scope.repo}#${resolved.scope.prNumber}`
          : `Reviewing current branch against ${resolved.scope.baseBranch}\nScope: ${resolved.scope.diffStat}`
      }\n${getUltrareviewDurationNote()} \u00b7 Est. cost ${getUltrareviewCostNote()} USD`,
      billingNote: gate.billingNote,
    }
  }
  const result = await launchRemoteReview(
    resolved.scope,
    options.context,
    gate.billingNote,
    { skipTaskRegistration: options.skipTaskRegistration },
  )
  if (!result?.launched) {
    return {
      status: 'error',
      message:
        result?.blocks
          .map(b => (b.type === 'text' ? b.text : ''))
          .join('')
          .trim() || 'Failed to launch remote review session.',
    }
  }
  return {
    status: 'launched',
    sessionId: result.sessionId,
    sessionUrl: result.sessionUrl,
    taskId: result.taskId,
    title: result.title,
    message: result.blocks
      .map(b => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim(),
    billingNote: gate.billingNote,
  }
}
