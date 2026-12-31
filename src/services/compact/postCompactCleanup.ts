import { feature } from 'bun:bundle'
import { getTotalOutputTokens } from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import { clearSystemPromptSections } from '../../constants/systemPromptSections.js'
import { getUserContext } from '../../context.js'
import type { AppState } from '../../state/AppStateStore.js'
import type { AgentId } from '../../types/ids.js'
import { clearSpeculativeChecks } from '../../tools/BashTool/bashPermissions.js'
import {
  clearClassifierApprovals,
  createClassifierApprovalsSetter,
} from '../../utils/classifierApprovals.js'
import { resetGetMemoryFilesCache } from '../../utils/claudemd.js'
import { clearSessionMessagesCache } from '../../utils/sessionStorage.js'
import { clearBetaTracingState } from '../../utils/telemetry/betaSessionTracing.js'
import { isMainThreadQuerySource } from '../analytics/querySourceCategory.js'
import { resetMicrocompactState } from './microCompact.js'
import { discardPrecompute } from './precomputedCompact.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const loopFireModule = feature('LOOP_DYNAMIC')
  ? (require('../../utils/loopFire.js') as typeof import('../../utils/loopFire.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Run cleanup of caches and tracking state after compaction.
 * Call this after both auto-compact and manual /compact to free memory
 * held by tracking structures that are invalidated by compaction.
 *
 * Note: We intentionally do NOT clear invoked skill content here.
 * Skill content must survive across multiple compactions so that
 * createSkillAttachmentIfNeeded() can include the full skill text
 * in subsequent compaction attachments.
 *
 * querySource: pass the compacting query's source so we can skip
 * resets that would clobber main-thread module-level state. Subagents
 * (agent:*) run in the same process and share module-level state
 * (context-collapse store, getMemoryFiles one-shot hook flag,
 * getUserContext cache, microcompact state, system prompt sections,
 * speculative checks, beta tracing state, classifier approvals); resetting
 * those when a SUBAGENT compacts would corrupt the MAIN thread's state. All
 * compaction callers should pass querySource — undefined is only safe for
 * callers that are genuinely main-thread-only (/compact, /clear).
 *
 * agentId: the compacting agent, whose precomputed compaction is dropped
 * (the main thread's when omitted).
 */
export function runPostCompactCleanup(
  querySource?: QuerySource,
  setAppState?: (f: (prev: AppState) => AppState) => void,
  agentId?: AgentId,
): void {
  // Subagents (agent:*) run in the same process and share module-level
  // state with the main thread. Only reset main-thread module-level state
  // (context-collapse, memory file cache) for main-thread compacts.
  const isMainThreadCompact = isMainThreadQuerySource(querySource)

  discardPrecompute(agentId, 'post_compact_cleanup', querySource)
  if (feature('CONTEXT_COLLAPSE')) {
    if (isMainThreadCompact) {
      /* eslint-disable @typescript-eslint/no-require-imports */
      ;(
        require('../contextCollapse/index.js') as typeof import('../contextCollapse/index.js')
      ).resetContextCollapse()
      /* eslint-enable @typescript-eslint/no-require-imports */
    }
  }
  if (isMainThreadCompact) {
    // getUserContext is a memoized outer layer wrapping getClaudeMds() →
    // getMemoryFiles(). If only the inner getMemoryFiles cache is cleared,
    // the next turn hits the getUserContext cache and never reaches
    // getMemoryFiles(), so the armed InstructionsLoaded hook never fires.
    // Manual /compact already clears this explicitly at its call sites;
    // auto-compact and reactive-compact did not — this centralizes the
    // clear so all compaction paths behave consistently.
    getUserContext.cache.clear?.()
    resetGetMemoryFilesCache('compact')
    resetMicrocompactState()
    clearSystemPromptSections()
    clearSpeculativeChecks()
    // Intentionally NOT calling resetSentSkillNames(): re-injecting the full
    // skill_listing (~4K tokens) post-compact is pure cache_creation. The
    // model still has SkillTool in schema, invoked_skills preserves used
    // skills, and dynamic additions are handled by skillChangeDetector /
    // cacheUtils resets. See compactConversation() for full rationale.
    clearBetaTracingState()
    clearClassifierApprovals(
      setAppState ? createClassifierApprovalsSetter(setAppState) : undefined,
    )
  }
  if (feature('LOOP_DYNAMIC') && isMainThreadCompact) {
    loopFireModule!.resetAutonomousLoopDelivered()
  }
  if (feature('COMMIT_ATTRIBUTION')) {
    void import('../../utils/attributionHooks.js').then(m =>
      m.sweepFileContentCache(),
    )
  }
  // Count the output so far as acknowledged, so a model or effort switch right
  // after this cleanup does not ask to confirm a cache miss
  if (isMainThreadCompact && setAppState) {
    const tokens = getTotalOutputTokens()
    setAppState(prev => {
      if (prev.cacheMissAckedAtOutputTokens === tokens) return prev
      return { ...prev, cacheMissAckedAtOutputTokens: tokens }
    })
  }
  clearSessionMessagesCache()
}
