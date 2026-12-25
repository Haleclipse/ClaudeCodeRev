/**
 * Where job classifications go: which session surfaces are present, what each
 * receives (job state or post-turn summary), and which engine produces it.
 */
import { getIsRemoteMode, isReplBridgeActive } from '../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  isBgSession,
  isFleetViewWatching,
} from '../utils/concurrentSessions.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import type {
  RequiresActionDetails,
  SessionState,
} from '../utils/sessionState.js'
import type { ClassifiedResult, ClassifierEngine } from './classifier.js'

type Surface = 'bg' | 'watched' | 'ccr' | 'bridge' | 'desktop' | 'cli'
type Sink = 'state' | 'summary'

const REMOTE_CCR_ENTRYPOINTS = new Set([
  'remote',
  'remote_desktop',
  'remote_mobile',
])
export function detectSurfaces(): Set<Surface> {
  if (isBgSession()) return new Set<Surface>(['bg'])
  const surfaces = new Set<Surface>()
  if (isFleetViewWatching()) surfaces.add('watched')
  if (getIsRemoteMode()) surfaces.add('ccr')
  else if (process.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'byoc')
    surfaces.add('ccr')
  else if (isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) {
    if (
      REMOTE_CCR_ENTRYPOINTS.has(process.env.CLAUDE_CODE_ENTRYPOINT ?? '') &&
      !process.env.BUGHUNTER_FLEET_SIZE
    )
      surfaces.add('ccr')
  }
  if (
    process.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge' ||
    isReplBridgeActive()
  )
    surfaces.add('bridge')
  if (process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop')
    surfaces.add('desktop')
  if (isPostTurnSummaryVisibleInCli()) surfaces.add('cli')
  return surfaces
}

const SURFACE_SINKS: Record<Surface, Sink[]> = {
  bg: ['state'],
  watched: ['state'],
  ccr: ['summary'],
  bridge: ['summary'],
  desktop: ['summary'],
  cli: ['summary'],
}
let unknownSurfaceLogged = false

export function sinksFor(surfaces: Set<Surface>): Set<Sink> {
  const sinks = new Set<Sink>(),
    disabled = parseDisabledSurfaces(
      getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_classifier_disabled_surfaces',
        '',
      ),
    )
  for (const surface of surfaces) {
    if (disabled.has(surface)) continue
    for (const sink of SURFACE_SINKS[surface]) sinks.add(sink)
  }
  // A background session only writes its job state
  if (surfaces.has('bg')) sinks.delete('summary')
  if (
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_classifier_summary_kill', false)
  )
    sinks.delete('summary')
  return sinks
}

function parseDisabledSurfaces(csv: string): Set<Surface> {
  const surfaces = new Set<Surface>()
  for (const entry of csv.split(',')) {
    const name = entry.trim()
    if (!name) continue
    if (name in SURFACE_SINKS) surfaces.add(name as Surface)
    else if (!unknownSurfaceLogged)
      (unknownSurfaceLogged = true),
        logForDebugging(
          `[classifier] tengu_classifier_disabled_surfaces: unknown surface '${name}' ignored`,
        )
  }
  return surfaces
}

/** Null when nothing receives a classification, or no engine is enabled. */
export function engineFor(sinks: Set<Sink>): ClassifierEngine | null {
  if (sinks.size === 0) return null
  const engine = sinks.has('state')
    ? 'llm'
    : process.env.CLAUDE_CODE_CLASSIFIER_SUMMARY !== undefined
      ? isEnvTruthy(process.env.CLAUDE_CODE_CLASSIFIER_SUMMARY)
        ? 'llm'
        : 'heuristic'
      : defaultEngine()
  return engine === 'llm' &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_cobalt_wren', false)
    ? 'heuristic'
    : engine
}

function defaultEngine(): ClassifierEngine | null {
  if (
    getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_classifier_summary_llm_emit',
      false,
    )
  )
    return 'llm'
  if (
    getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_classifier_summary_heuristic_emit',
      false,
    )
  )
    return 'heuristic'
  return null
}

export function isPostTurnSummaryVisibleInCli(): boolean {
  return false
}

export function classifiedToPostTurnSummary(result: ClassifiedResult) {
  return {
    status_category:
      result.state === 'blocked'
        ? ('blocked' as const)
        : ('review_ready' as const),
    status_detail: result.detail,
    needs_action: result.state === 'blocked' ? (result.needs ?? '') : '',
  }
}

/** Report a turn waiting on a permission prompt as blocked. */
export function runClassifierSummaryForBlocked(
  details: RequiresActionDetails,
  sessionState?: SessionState,
): void {
  const sinks = sinksFor(detectSurfaces())
  if (!sinks.has('summary') || engineFor(sinks) === null) return
  const summary = {
    status_category: 'blocked',
    status_detail: `Waiting on permission: ${details.tool_name}`,
    needs_action: `Approve or deny ${details.tool_name}`,
  }
  sessionState?.notifyMetadataChanged({
    post_turn_summary: summary,
  })
}
