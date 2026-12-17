import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.js'
import React from 'react'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { hasClaudeAiBillingAccess } from '../../utils/billing.js'
import { isExtraUsageAllowed } from '../extra-usage/index.js'
import {
  checkOverageGate,
  confirmOverage,
  getUltrareviewDurationNote,
  launchRemoteReview,
  type ReviewScope,
  resolveReviewScope,
} from './reviewRemote.js'
import { UltrareviewOverageDialog } from './UltrareviewOverageDialog.js'

function contentBlocksToString(blocks: ContentBlockParam[]): string {
  return blocks
    .map(b => (b.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
}

async function launchAndDone(
  scope: ReviewScope,
  context: Parameters<LocalJSXCommandCall>[1],
  onDone: LocalJSXCommandOnDone,
  billingNote: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await launchRemoteReview(scope, context, billingNote)
  // User hit Escape during the ~5s launch — the dialog already showed
  // "cancelled" and unmounted, so skip onDone (would write to a dead
  // transcript slot) and let the caller skip confirmOverage.
  if (signal?.aborted) return
  if (result) {
    onDone(contentBlocksToString(result.blocks), {
      shouldQuery: true,
      metaMessages: result.launched
        ? [
            'The output above is already visible to the user. Briefly acknowledge it without repeating the target, URL, or billing note. Findings will arrive via task-notification.',
          ]
        : undefined,
    })
  } else {
    // Precondition failures now return specific content blocks above.
    // null only reaches here on teleport failure (PR mode) or non-github
    // repo — both are CCR/repo connectivity issues.
    onDone(
      'Ultrareview failed to launch the remote session. Check that this is a GitHub repo and try again.',
      { display: 'system' },
    )
  }
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  if (!isPolicyAllowed('allow_remote_sessions')) {
    onDone(
      "Remote sessions are disabled by your organization's policy. Contact your organization admin to enable them.",
      { display: 'system' },
    )
    return null
  }

  const [resolved, gate] = await Promise.all([
    resolveReviewScope(args),
    checkOverageGate(),
  ])
  if (!resolved.ok) {
    onDone((resolved as { ok: false; error: string }).error, {
      display: 'system',
    })
    return null
  }
  const scope = resolved.scope

  switch (gate.kind) {
    case 'blocked': {
      logEvent('tengu_review_overage_blocked', {
        reason:
          gate.reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      const actionLink = gate.actionUrl ? `\n  → ${gate.actionUrl}` : ''
      // admin-settings link + extra usage allowed + no billing access:
      // point at /extra-usage.
      const adminHint =
        gate.actionUrl?.includes('/admin-settings/') &&
        isExtraUsageAllowed() &&
        !hasClaudeAiBillingAccess()
          ? '\n  Run /extra-usage to request this from your admin.'
          : ''
      onDone(`${gate.message}${actionLink}${adminHint}`, { display: 'system' })
      return null
    }
    case 'needs-confirm':
    case 'proceed':
      if (gate.kind === 'needs-confirm') {
        logEvent('tengu_review_overage_dialog_shown', {})
      }
      return (
        <UltrareviewOverageDialog
          subtitle={
            gate.kind === 'needs-confirm'
              ? getUltrareviewDurationNote()
              : gate.billingNote || null
          }
          body={gate.kind === 'needs-confirm' ? gate.body : undefined}
          scope={scope}
          onProceed={async signal => {
            await launchAndDone(scope, context, onDone, gate.billingNote, signal)
            // Only persist the confirmation flag after a non-aborted launch —
            // otherwise Escape-during-launch would leave the flag set and
            // skip this dialog on the next attempt.
            if (!signal.aborted && gate.kind === 'needs-confirm')
              confirmOverage()
          }}
          onCancel={() =>
            onDone('Ultrareview cancelled.', { display: 'system' })
          }
        />
      )
  }
}
