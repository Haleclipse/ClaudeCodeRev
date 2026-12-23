/**
 * Line under the startup logo that points back to the most recent session:
 * "last here <time> · <title> · /resume to continue". Which parts show depends
 * on the tengu_ember_trail experiment variant.
 */

import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import {
  getFeatureValue_CACHED_MAY_BE_STALE,
  getGrowthBookConfigOverrides,
  hasGrowthBookEnvOverride,
  initializeGrowthBook,
  isFeatureFromExperiment,
} from '../../services/analytics/growthbook.js'
import { logEvent } from '../../services/analytics/index.js'
import type { LogOption } from '../../types/logs.js'
import { envSessionKind } from '../../utils/concurrentSessions.js'
import {
  type GlobalConfig,
  getGlobalConfig,
  saveGlobalConfig,
} from '../../utils/config.js'
import { env } from '../../utils/env.js'
import { formatRelativeTimeAgo } from '../../utils/format.js'
import {
  getRecentActivity,
  getRecentActivitySync,
} from '../../utils/logoV2Utils.js'
import { listTasks, type Task } from '../../utils/tasks.js'
import { isTeammate } from '../../utils/teammate.js'
import { truncate } from '../../utils/truncate.js'
import { getTaskIcon } from '../TaskListV2.js'

const FLAG = 'tengu_ember_trail'
// "0" shows nothing; "1" and "2" add the fork hint; "2" also lists open tasks;
// "3" shows the base hint only, without the fork hint or the task list
const VARIANTS = ['0', '1', '2', '3']
const MAX_TASKS = 3
// The hint stops after this many startups
const MAX_STARTUPS = 30

type Hint = { last: LogOption; variant: string }

function isVariant(value: string): boolean {
  return VARIANTS.includes(value)
}

function getVariant(): string {
  const value = getFeatureValue_CACHED_MAY_BE_STALE<unknown>(FLAG, '0')
  return typeof value === 'string' && isVariant(value) ? value : '0'
}

// A plain interactive launch: no arguments, not a background session, a
// teammate or CI
function isPlainLaunch(): boolean {
  if (process.argv.length > 2) return false
  if (envSessionKind() !== undefined) return false
  if (isTeammate()) return false
  if (env.isCI) return false
  return true
}

function isEligible(config: GlobalConfig): boolean {
  if (config.warmResumeHintShown) return false
  if (config.numStartups > MAX_STARTUPS) return false
  return isPlainLaunch()
}

// Preview state; returns null
function getPreview(): Hint | null {
  return null
}

function getSessionTitle(log: LogOption): string {
  if (log.customTitle) return log.customTitle
  if (log.summary && log.summary !== 'No prompt') return log.summary
  return log.firstPrompt
}

export function WarmResumeHint(): React.ReactNode {
  const [preview] = useState(getPreview)
  // Decided once at mount
  const [{ eligible, antPreview }] = useState(() => {
    if (preview !== null) return { eligible: true, antPreview: false }
    if (isEligible(getGlobalConfig())) {
      return { eligible: true, antPreview: false }
    }
    return { eligible: false, antPreview: false }
  })
  const [hint, setHint] = useState(preview)
  const [openTasks, setOpenTasks] = useState<Task[] | null>(null)
  const { columns } = useTerminalSize()

  useEffect(() => {
    if (hint?.variant !== '2' || !hint.last.sessionId) return
    let cancelled = false
    void listTasks(hint.last.sessionId)
      .then(tasks => {
        if (cancelled) return
        setOpenTasks(
          tasks
            .filter(task => task.status !== 'completed')
            // In progress first, then by numeric id
            .sort((a, b) =>
              a.status !== b.status
                ? a.status === 'in_progress'
                  ? -1
                  : 1
                : Number(a.id) - Number(b.id),
            )
            .slice(0, MAX_TASKS),
        )
      })
      .catch(() => {
        if (!cancelled) setOpenTasks([])
      })
    return () => {
      cancelled = true
    }
  }, [hint?.variant, hint?.last.sessionId])

  const hasStartedRef = useRef(false)
  useEffect(() => {
    if (!eligible || hasStartedRef.current || preview) return
    let cancelled = false
    const showHint = async () => {
      await initializeGrowthBook().catch(() => null)
      if (cancelled || hasStartedRef.current) return
      // Only a value assigned by an experiment counts (or a local override)
      if (
        !(
          isFeatureFromExperiment(FLAG) ||
          hasGrowthBookEnvOverride(FLAG) ||
          FLAG in getGrowthBookConfigOverrides()
        ) &&
        !antPreview
      ) {
        return
      }
      const isResumable = (log: LogOption) =>
        log.sessionKind === undefined && !log.isTeammate
      const last =
        getRecentActivitySync().find(isResumable) ??
        (await getRecentActivity()).find(isResumable)
      if (cancelled || hasStartedRef.current || !last) return
      hasStartedRef.current = true
      const assigned = getVariant()
      const variant = antPreview && assigned === '0' ? '1' : assigned
      setHint({ last, variant })
      if (antPreview) return
      logEvent('tengu_warm_resume_hint_eligible', {
        with_fork_session: variant === '1' || variant === '2',
        with_todos: variant === '2',
      })
      saveGlobalConfig(current =>
        current.warmResumeHintShown
          ? current
          : { ...current, warmResumeHintShown: true },
      )
    }
    void showHint()
    return () => {
      cancelled = true
    }
  }, [eligible, antPreview])

  if (!hint || hint.variant === '0') return null

  const { last, variant } = hint
  const ago = formatRelativeTimeAgo(last.modified)
  const lead = `last here ${ago} · `
  const titleRoom = (withForkHint: boolean) =>
    columns -
    2 -
    stringWidth(lead) -
    stringWidth(' · /resume to continue') -
    (withForkHint
      ? stringWidth(' · claude --resume --fork-session to branch')
      : 0)
  const offersFork = variant === '1' || variant === '2'
  const showForkHint = offersFork && titleRoom(true) >= 50
  const titleWidth = Math.min(titleRoom(showForkHint), 50)
  const title =
    titleWidth >= 12 ? truncate(getSessionTitle(last), titleWidth) : null

  return (
    <Box flexDirection="column" paddingLeft={2}>
      <Text dimColor>
        last here {ago}
        {title !== null && ` · ${title}`} ·{' '}
        <Text color="claude">/resume</Text> to continue
        {showForkHint && (
          <>
            {' · '}
            <Text color="claude">claude --resume --fork-session</Text> to branch
          </>
        )}
      </Text>
      {variant === '2' && openTasks && openTasks.length > 0 && (
        <Box flexDirection="column" paddingLeft={2}>
          {openTasks.map(task => {
            const { icon, color } = getTaskIcon(task.status)
            return (
              <Text key={task.id} dimColor>
                <Text color={color}>{icon}</Text>{' '}
                {truncate(task.subject, Math.max(Math.min(columns - 8, 50), 12))}
              </Text>
            )
          })}
        </Box>
      )}
    </Box>
  )
}
