import * as React from 'react'
import { useEffect, useRef } from 'react'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { StatusIcon } from '../../components/design-system/StatusIcon.js'
import { getOauthConfig } from '../../constants/oauth.js'
import { useNotifications } from '../../context/notifications.js'
import { Text } from '../../ink.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'
import {
  fetchRoutineTriggers,
  type RoutineTrigger,
} from '../../services/routines/triggersApi.js'
import { isClaudeAISubscriber } from '../../utils/auth.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { formatDuration } from '../../utils/format.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'

const ROUTINE_FIRED_KEY = 'routine-fired'

function getRoutinesPageUrl(): string {
  return `${getOauthConfig().CLAUDE_AI_ORIGIN}/code/routines`
}

function formatRelativeTime(isoTime: string): string {
  const elapsed = Date.now() - Date.parse(isoTime)
  if (!Number.isFinite(elapsed) || elapsed < 60000) return 'just now'
  return `${formatDuration(elapsed, { mostSignificantOnly: true })} ago`
}

function isAfter(a: string, b: string): boolean {
  return Date.parse(a) > Date.parse(b)
}

// One-shot routines that ran after `watermark`, and the newest run among them
function findFiredRoutines(
  triggers: RoutineTrigger[],
  watermark: string,
): { fired: RoutineTrigger[]; nextWatermark: string } {
  let newest = watermark
  return {
    fired: triggers.filter(routine => {
      if (!routine.run_once_at || !routine.last_fired_at) return false
      if (!isAfter(routine.last_fired_at, watermark)) return false
      if (isAfter(routine.last_fired_at, newest)) {
        newest = routine.last_fired_at
      }
      return true
    }),
    nextWatermark: newest,
  }
}

function formatRoutineNotification(fired: RoutineTrigger[]): {
  jsx: React.ReactNode
  url: string
} {
  const routinesUrl = getRoutinesPageUrl()
  const latest = fired.reduce((a, b) =>
    isAfter(b.last_fired_at ?? '', a.last_fired_at ?? '') ? b : a,
  )
  const when = latest.last_fired_at
    ? formatRelativeTime(latest.last_fired_at)
    : ''
  if (fired.length === 1) {
    const routine = fired[0]!
    return {
      jsx: (
        <>
          <StatusIcon status="success" withSpace />
          <Text dimColor>routine </Text>
          <Text color="suggestion">{routine.name}</Text>
          <Text dimColor>
            {' '}
            ran{when ? ` ${when}` : ''} · {routinesUrl}/
          </Text>
          <Text color="suggestion">{routine.id}</Text>
        </>
      ),
      url: `${routinesUrl}/${routine.id}`,
    }
  }
  return {
    jsx: (
      <>
        <StatusIcon status="success" withSpace />
        <Text dimColor>
          {fired.length} routines ran{when ? ` (latest ${when})` : ''} ·{' '}
        </Text>
        <Text color="suggestion">/routines</Text>
      </>
    ),
    url: routinesUrl,
  }
}

/**
 * Once per session, notify about one-shot routines that ran since the last
 * check. The first run only records the current time as the watermark.
 */
export function useRoutineFiredNotification(): void {
  const { addNotification } = useNotifications()
  const hasRunRef = useRef(false)

  useEffect(() => {
    if (hasRunRef.current) return
    hasRunRef.current = true
    if (
      getIsRemoteMode() ||
      isEssentialTrafficOnly() ||
      !isClaudeAISubscriber() ||
      !getFeatureValue_CACHED_MAY_BE_STALE('tengu_surreal_dali', false) ||
      !isPolicyAllowed('allow_remote_sessions')
    ) {
      return
    }

    const watermark = getGlobalConfig().routineFiredWatermark
    if (watermark === undefined) {
      const now = new Date().toISOString()
      saveGlobalConfig(current =>
        current.routineFiredWatermark !== undefined
          ? current
          : { ...current, routineFiredWatermark: now },
      )
      return
    }

    void (async () => {
      let triggers: RoutineTrigger[]
      try {
        triggers = await fetchRoutineTriggers()
      } catch (error) {
        logForDebugging(`[routine-fired] fetchTriggers failed: ${error}`, {
          level: 'warn',
        })
        return
      }
      const { fired, nextWatermark } = findFiredRoutines(triggers, watermark)
      if (fired.length === 0) return
      const { jsx } = formatRoutineNotification(fired)
      addNotification({
        key: ROUTINE_FIRED_KEY,
        jsx,
        priority: 'medium',
        timeoutMs: 30000,
      })
      logEvent('tengu_routine_fired_notification_shown', {
        count: fired.length,
        trigger_ids: fired
          .map(routine => routine.id)
          .join(
            ',',
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      // The watermark only moves forward
      saveGlobalConfig(current =>
        current.routineFiredWatermark !== undefined &&
        !isAfter(nextWatermark, current.routineFiredWatermark)
          ? current
          : { ...current, routineFiredWatermark: nextWatermark },
      )
    })()
  }, [addNotification])
}
