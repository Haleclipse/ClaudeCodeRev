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
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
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
import { detectCurrentRepositoryWithHost } from '../../utils/detectRepository.js'
import { execFileNoThrow } from '../../utils/execFileNoThrow.js'
import { getDefaultBranch, gitExe } from '../../utils/git.js'
import { teleportToRemote } from '../../utils/teleport.js'

// One-time session flag: once the user confirms overage billing via the
// dialog, all subsequent /ultrareview invocations in this session proceed
// without re-prompting.
let sessionOverageConfirmed = false

export function confirmOverage(): void {
  sessionOverageConfirmed = true
}

export type ReviewScope =
  | { mode: 'pr'; prNumber: string }
  | {
      mode: 'branch'
      baseBranch: string
      mergeBaseSha: string
      diffStat: string
    }

/**
 * Work out what to review from the command args: a bare number selects that
 * PR; anything else reviews the current branch against the default branch's
 * fork point, and fails early when there is no fork point or nothing changed.
 */
export async function resolveReviewScope(
  args: string,
): Promise<{ ok: true; scope: ReviewScope } | { ok: false; error: string }> {
  const trimmed = args.trim()
  if (/^\d+$/.test(trimmed)) {
    return { ok: true, scope: { mode: 'pr', prNumber: trimmed } }
  }

  const baseBranch = (await getDefaultBranch()) || 'main'
  // Env-manager's `git remote remove origin` after bundle-clone
  // deletes refs/remotes/origin/* — the base branch name won't resolve
  // in the container. Pass the merge-base SHA instead: it's reachable
  // from HEAD's history so `git diff <sha>` works without a named ref.
  const { stdout: mbOut, code: mbCode } = await execFileNoThrow(
    gitExe(),
    ['merge-base', baseBranch, 'HEAD'],
    { preserveOutputOnError: false },
  )
  const mergeBaseSha = mbOut.trim()
  if (mbCode !== 0 || !mergeBaseSha) {
    logEvent('tengu_review_remote_precondition_failed', {})
    return {
      ok: false,
      error: `Could not find merge-base with ${baseBranch}. Make sure you're in a git repo with a ${baseBranch} branch.`,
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
      error: `No changes against the ${baseBranch} fork point. Make some commits or stage files first.`,
    }
  }

  return {
    ok: true,
    scope: {
      mode: 'branch',
      baseBranch,
      mergeBaseSha,
      diffStat: diffStat.trim(),
    },
  }
}

export type OverageGate =
  | { kind: 'proceed'; billingNote: string }
  | { kind: 'blocked'; message: string; actionUrl: string | null }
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
      logEvent('tengu_review_overage_blocked', {
        reason: (preflight.blocked?.reason ??
          'server') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {
        kind: 'blocked',
        message:
          preflight.blocked?.message ??
          'Ultrareview is unavailable for your organization.',
        actionUrl: preflight.blocked?.action_url ?? null,
      }
    case 'confirm':
      if (sessionOverageConfirmed) {
        return { kind: 'proceed', billingNote }
      }
      logEvent('tengu_review_overage_dialog_shown', {})
      return {
        kind: 'needs-confirm',
        body: preflight.confirm?.body ?? 'This review bills as usage (~$10).',
        billingNote,
      }
  }
}

export type RemoteReviewLaunchResult = {
  launched: boolean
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
  billingNote?: string,
): Promise<RemoteReviewLaunchResult | null> {
  const failed = (text: string): RemoteReviewLaunchResult => ({
    launched: false,
    blocks: [{ type: 'text', text }],
  })
  const eligibility = await checkRemoteAgentEligibility()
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
      const reasons = blockers.map(formatPreconditionError).join('\n')
      return failed(`Ultrareview cannot launch:\n${reasons}`)
    }
  }

  const resolvedBillingNote = billingNote ?? ''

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
  const raw = getFeatureValue_CACHED_MAY_BE_STALE<Record<
    string,
    unknown
  > | null>('tengu_review_bughunter_config', null)
  const posInt = (v: unknown, fallback: number, max?: number): number => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
    const n = Math.floor(v)
    if (n <= 0) return fallback
    return max !== undefined && n > max ? fallback : n
  }
  // Upper bounds: 27min on wallclock leaves ~3min for finalization under
  // RemoteAgentTask's 30min poll timeout. If GB is set above that, the
  // hang we're fixing comes back — fall to the safe default instead.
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
    ...(process.env.BUGHUNTER_DEV_BUNDLE_B64 && {
      BUGHUNTER_DEV_BUNDLE_B64: process.env.BUGHUNTER_DEV_BUNDLE_B64,
    }),
  }

  let session
  let command
  let target
  let scopeNote = ''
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
      environmentVariables: {
        BUGHUNTER_PR_NUMBER: scope.prNumber,
        BUGHUNTER_REPOSITORY: `${repo.owner}/${repo.name}`,
        ...commonEnvVars,
      },
    })
    command = `/ultrareview ${scope.prNumber}`
    target = `${repo.owner}/${repo.name}#${scope.prNumber}`
  } else {
    // Branch mode: bundle the working tree, orchestrator diffs against
    // the fork point. No PR, no existing comments, no dedup.
    const { baseBranch, mergeBaseSha, diffStat } = scope
    scopeNote = diffStat
    session = await teleportToRemote({
      initialMessage: null,
      source: 'ultrareview',
      description: `ultrareview: ${baseBranch}`,
      signal: context.abortController.signal,
      useBundle: true,
      bundleBaseRef: mergeBaseSha,
      environmentId: CODE_REVIEW_ENV_ID,
      environmentVariables: {
        BUGHUNTER_BASE_BRANCH: mergeBaseSha,
        ...commonEnvVars,
      },
    })
    if (!session) {
      logEvent('tengu_review_remote_teleport_failed', {})
      return failed(
        'Repo is too large. Push a PR and use `/ultrareview <PR#>` instead.',
      )
    }
    command = '/ultrareview'
    target = baseBranch
  }

  if (!session) {
    logEvent('tengu_review_remote_teleport_failed', {})
    return null
  }
  registerRemoteAgentTask({
    remoteTaskType: 'ultrareview',
    session,
    command,
    context,
    isRemoteReview: true,
  })
  logEvent('tengu_review_remote_launched', {})
  const sessionUrl = getRemoteTaskSessionUrl(session.id)
  // Concise — the tool-output block is visible to the user. The instruction to
  // acknowledge the launch without repeating the target, URL or billing note is
  // sent separately as metaMessages (launchAndDone in ultrareviewCommand.tsx).
  const billingLine = resolvedBillingNote.trim()
    ? `${resolvedBillingNote.trim()}\n`
    : ''
  const scopeLine = scopeNote ? `\nScope: ${scopeNote}` : ''
  return {
    launched: true,
    blocks: [
      {
        type: 'text',
        text: `${billingLine}Ultrareview launched for ${target} (~10–20 min, runs in the cloud). Track: ${sessionUrl}${scopeLine}`,
      },
    ],
  }
}
