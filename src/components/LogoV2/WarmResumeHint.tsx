/**
 * Line under the startup logo that points back to the last session recorded in
 * this project's config: "last here <time> · <title> · /resume to continue".
 * Which parts show depends on the tengu_ember_trail experiment variant.
 */

import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { getSessionId } from '../../bootstrap/state.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import {
  getFeatureValue_CACHED_MAY_BE_STALE,
  getGrowthBookConfigOverrides,
  hasGrowthBookEnvOverride,
  isFeatureFromExperiment,
} from '../../services/analytics/growthbook.js'
import { logEvent } from '../../services/analytics/index.js'
import { envSessionKind } from '../../utils/concurrentSessions.js'
import {
  type GlobalConfig,
  getCurrentProjectConfig,
  getGlobalConfig,
  saveGlobalConfig,
} from '../../utils/config.js'
import { env } from '../../utils/env.js'
import { formatRelativeTimeAgo } from '../../utils/format.js'
// Side-effect import; no visible usage.
import '../../utils/slowOperations.js'
import { isTeammate } from '../../utils/teammate.js'
import { truncate } from '../../utils/truncate.js'

const FLAG = 'tengu_ember_trail'
// "0" shows nothing; "1" adds the fork hint; "3" shows the base hint only.
// "2" counts as "1"
const VARIANTS = ['0', '1', '3']
// The hint stops after this many startups
const MAX_STARTUPS = 30

// The last session of this project, recorded in its config
type LastSession = {
  sessionId: string
  modified: Date
  firstPrompt: string
  customTitle?: string
  summary?: string
}

type Hint = { last: LastSession; variant: string }

function isVariant(value: string): boolean {
  return VARIANTS.includes(value)
}

function getVariant(): string {
  const value = getFeatureValue_CACHED_MAY_BE_STALE<string>(FLAG, '0')
  if (value === '2') return '1'
  return isVariant(value) ? value : '0'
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

// Only a value assigned by an experiment counts (or a local override)
function isExperimentEnabled(): boolean {
  return (
    isFeatureFromExperiment(FLAG) ||
    hasGrowthBookEnvOverride(FLAG) ||
    FLAG in getGrowthBookConfigOverrides()
  )
}

/** The hint to show, if the project config names an earlier session. */
function computeHint(eligible: boolean, antPreview: boolean): Hint | null {
  if (!eligible) return null
  if (!antPreview && !isExperimentEnabled()) return null
  const config = getCurrentProjectConfig(),
    sessionId = config.lastHintSessionId,
    modified = config.lastSessionModified,
    firstPrompt = config.lastSessionFirstPrompt
  if (!sessionId || !modified || !firstPrompt || sessionId === getSessionId()) {
    return null
  }
  const assigned = getVariant(),
    variant = antPreview && assigned === '0' ? '1' : assigned
  return {
    last: { sessionId, modified: new Date(modified), firstPrompt },
    variant,
  }
}

function getSessionTitle(log: LastSession): string {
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
  const [hint] = useState(
    () => preview ?? computeHint(eligible, antPreview),
  )
  const { columns } = useTerminalSize()

  const hasLoggedRef = useRef(false)
  useEffect(() => {
    if (!hint || preview || antPreview || hasLoggedRef.current) return
    hasLoggedRef.current = true
    logEvent('tengu_warm_resume_hint_eligible', {
      with_fork_session: hint.variant === '1',
    })
    saveGlobalConfig(current =>
      current.warmResumeHintShown
        ? current
        : { ...current, warmResumeHintShown: true },
    )
  }, [hint, preview, antPreview])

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
  const offersFork = variant === '1'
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
    </Box>
  )
}
