import * as React from 'react'
import { type ReactNode, useEffect } from 'react'
import { useMainLoopModelSetting } from '../../hooks/useMainLoopModel.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import { formatTrialBadge, getProTrialState } from '../../services/proTrial.js'
import { useAppState } from '../../state/appStoreContext.js'
import { getEffortSuffix } from '../../utils/effort.js'
import { truncate } from '../../utils/format.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import {
  formatModelAndBilling,
  getLogoDisplayData,
  truncatePath,
} from '../../utils/logoV2Utils.js'
import {
  parseUserSpecifiedModel,
  renderModelSetting,
} from '../../utils/model/model.js'
import { OffscreenFreeze } from '../OffscreenFreeze.js'
import { AnimatedClawd } from './AnimatedClawd.js'
import { Clawd } from './Clawd.js'
import {
  FullscreenSwitchNotice,
  FullscreenUpsell,
  incrementFullscreenUpsellSeenCount,
  useShowFullscreenUpsell,
} from './FullscreenUpsell.js'
import {
  GuestPassesUpsell,
  incrementGuestPassesSeenCount,
  useShowGuestPassesUpsell,
} from './GuestPassesUpsell.js'
import { useShowOpus47Upsell } from './Opus47Upsell.js'
import {
  incrementOverageCreditUpsellSeenCount,
  OverageCreditUpsell,
  useShowOverageCreditUpsell,
} from './OverageCreditUpsell.js'

// Gated mascot and title replacements; always null
const logoOverride = null as {
  Mascot: React.ComponentType<{ fallback: ReactNode }>
  Title: React.ComponentType
} | null

export function CondensedLogo(): ReactNode {
  const { columns } = useTerminalSize()
  const agent = useAppState(s => s.agent)
  const effortValue = useAppState(s => s.effortValue)
  const modelSetting = useMainLoopModelSetting()
  const model = parseUserSpecifiedModel(modelSetting)
  const modelDisplayName = renderModelSetting(modelSetting)
  const { version, cwd, billingType, agentName: agentNameFromSettings } = getLogoDisplayData()

  // Prefer AppState.agent (set from --agent CLI flag) over settings
  const agentName = agent ?? agentNameFromSettings
  const showGuestPassesUpsell = useShowGuestPassesUpsell()
  const showOverageCreditUpsell = useShowOverageCreditUpsell()
  const justSwitched = process.env.CLAUDE_CODE_TUI_JUST_SWITCHED !== undefined
  const showFullscreenUpsell = useShowFullscreenUpsell() && !justSwitched
  const showOpus47Upsell = useShowOpus47Upsell()

  useEffect(() => {
    if (showGuestPassesUpsell && !showOpus47Upsell) {
      incrementGuestPassesSeenCount()
    }
  }, [showGuestPassesUpsell, showOpus47Upsell])

  useEffect(() => {
    if (
      showOverageCreditUpsell &&
      !showOpus47Upsell &&
      !showGuestPassesUpsell
    ) {
      incrementOverageCreditUpsellSeenCount()
    }
  }, [showOverageCreditUpsell, showOpus47Upsell, showGuestPassesUpsell])

  useEffect(() => {
    if (
      showFullscreenUpsell &&
      !showOpus47Upsell &&
      !showGuestPassesUpsell &&
      !showOverageCreditUpsell
    ) {
      incrementFullscreenUpsellSeenCount()
    }
  }, [
    showFullscreenUpsell,
    showOpus47Upsell,
    showGuestPassesUpsell,
    showOverageCreditUpsell,
  ])

  // Calculate available width for text content
  // Account for: condensed clawd width (11 chars) + gap (2) + padding (2) = 15 chars
  const textWidth = Math.max(columns - 15, 20)

  // Truncate version to fit within available width, accounting for "Claude Code v" prefix
  const versionPrefix = 'Claude Code v'
  const truncatedVersion = truncate(
    version,
    Math.max(textWidth - versionPrefix.length, 6),
  )

  const effortSuffix = getEffortSuffix(model, effortValue)

  // The Pro trial badge follows the billing text, which gives up its width
  let trialBadge: ReactNode = null
  let trialBadgeWidth = 0
  {
    const trialState = getProTrialState()
    const label = formatTrialBadge(trialState)
    if (label) {
      trialBadgeWidth = stringWidth(` · ${label}`)
      trialBadge = (
        <Text>
          <Text dimColor> · </Text>
          <Text
            color={trialState.status === 'expired' ? 'suggestion' : 'warning'}
          >
            {label}
          </Text>
        </Text>
      )
    }
  }

  const { shouldSplit, truncatedModel, truncatedBilling } =
    formatModelAndBilling(
      modelDisplayName + effortSuffix,
      billingType,
      textWidth - trialBadgeWidth,
    )

  // Truncate path, accounting for agent name if present
  const separator = ' · '
  const atPrefix = '@'
  const cwdAvailableWidth = agentName
    ? textWidth - atPrefix.length - stringWidth(agentName) - separator.length
    : textWidth
  const truncatedCwd = truncatePath(cwd, Math.max(cwdAvailableWidth, 10))
  const agentLabel = agentName && `${atPrefix}${agentName}`
  // Either part may be missing (the cwd can be hidden)
  const agentAndCwd = [agentLabel, truncatedCwd].filter(Boolean).join(separator)

  // OffscreenFreeze: the logo sits at the top of the message list and is the
  // first thing to enter scrollback. useMainLoopModelSetting() subscribes to
  // model changes and getLogoDisplayData() reads getCwd()/subscription state —
  // any of which changing while in scrollback would force a full terminal reset.
  return (
    <OffscreenFreeze>
      <Box flexDirection="column">
        <Box flexDirection="row" gap={2} alignItems="center">
          {logoOverride ? (
            <logoOverride.Mascot
              fallback={
                isFullscreenEnvEnabled() ? <AnimatedClawd /> : <Clawd />
              }
            />
          ) : isFullscreenEnvEnabled() ? (
            <AnimatedClawd />
          ) : (
            <Clawd />
          )}

          {/* Info */}
          <Box flexDirection="column">
            <Text>
              {logoOverride ? (
                <logoOverride.Title />
              ) : (
                <Text bold>Claude Code</Text>
              )}{' '}
              <Text dimColor>v{truncatedVersion}</Text>
            </Text>
            {shouldSplit ? (
              <>
                <Text dimColor>{truncatedModel}</Text>
                <Text>
                  <Text dimColor>{truncatedBilling}</Text>
                  {trialBadge}
                </Text>
              </>
            ) : (
              <Text>
                <Text dimColor>
                  {truncatedModel} · {truncatedBilling}
                </Text>
                {trialBadge}
              </Text>
            )}
            {agentAndCwd && <Text dimColor>{agentAndCwd}</Text>}
            {!showOpus47Upsell && showGuestPassesUpsell && (
              <GuestPassesUpsell />
            )}
            {!showOpus47Upsell &&
              !showGuestPassesUpsell &&
              showOverageCreditUpsell && (
                <OverageCreditUpsell maxWidth={textWidth} twoLine />
              )}
          </Box>
        </Box>
        {justSwitched && (
          <Box paddingLeft={2} flexDirection="column" marginTop={1}>
            <FullscreenSwitchNotice />
          </Box>
        )}
        {!showOpus47Upsell &&
          !showGuestPassesUpsell &&
          !showOverageCreditUpsell &&
          showFullscreenUpsell && (
            <Box paddingLeft={2} flexDirection="column" marginTop={1}>
              <FullscreenUpsell />
            </Box>
          )}
      </Box>
    </OffscreenFreeze>
  )
}
