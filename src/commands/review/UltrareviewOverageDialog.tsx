import React, { Suspense, use, useCallback, useRef, useState } from 'react'
import { Select } from '../../components/CustomSelect/select.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { GlimmerMessage } from '../../components/Spinner/GlimmerMessage.js'
import { SpinnerGlyph } from '../../components/Spinner/SpinnerGlyph.js'
import { getSourceNote } from '../../components/ultraplan/UltraplanLaunchDialog.js'
import { useRegisterOverlay } from '../../context/overlayContext.js'
import { useSettings } from '../../hooks/useSettings.js'
import { Box, Link, Text, useAnimationFrame } from '../../ink.js'
import {
  probeUltraplanSource,
  type UltraplanSourceInfo,
} from '../../utils/ultraplan/sourceViability.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { CCR_TERMS_URL } from '../ultraplan.js'
import {
  getUltrareviewCostNote,
  getUltrareviewDurationNote,
  type ReviewScope,
} from './reviewRemote.js'

type Props = {
  subtitle?: string | null
  body?: string
  scope: ReviewScope
  onProceed: (signal: AbortSignal) => Promise<void>
  onCancel: () => void
}

export function UltrareviewOverageDialog({
  subtitle,
  body,
  scope,
  onProceed,
  onCancel,
}: Props): React.ReactNode {
  useRegisterOverlay('ultrareview-launch')
  const [showTerms] = useState(() => !getGlobalConfig().hasSeenUltrareviewTerms)
  const [isLaunching, setIsLaunching] = useState(false)
  const abortControllerRef = useRef(new AbortController())
  const [sourcePromise] = useState(() =>
    showTerms ? probeUltraplanSource().catch(() => null) : null,
  )

  const handleSelect = useCallback(
    (value: string) => {
      if (value === 'proceed') {
        if (showTerms) {
          saveGlobalConfig(current =>
            current.hasSeenUltrareviewTerms
              ? current
              : { ...current, hasSeenUltrareviewTerms: true },
          )
        }
        setIsLaunching(true)
        // If onProceed rejects (e.g. launchRemoteReview throws), onDone is
        // never called and the dialog stays mounted — restore the Select so
        // the user can retry or cancel instead of staring at "Launching…".
        void onProceed(abortControllerRef.current.signal).catch(() =>
          setIsLaunching(false),
        )
      } else {
        onCancel()
      }
    },
    [onProceed, onCancel, showTerms],
  )

  // Escape during launch aborts the in-flight onProceed via signal so the
  // caller can skip side effects (confirmOverage, onDone) — otherwise a
  // fire-and-forget launch would keep running and bill despite "cancelled".
  const handleCancel = useCallback(() => {
    abortControllerRef.current.abort()
    onCancel()
  }, [onCancel])

  return (
    <Dialog
      title="Run ultrareview in the cloud?"
      subtitle={
        subtitle ??
        `${getUltrareviewDurationNote()} · Est. cost ${getUltrareviewCostNote()} USD`
      }
      onCancel={handleCancel}
    >
      <Suspense fallback={<Text dimColor>Loading…</Text>}>
        <UltrareviewDialogBody
          showTerms={showTerms}
          sourcePromise={sourcePromise}
          body={body}
          scope={scope}
          isLaunching={isLaunching}
          onSelect={handleSelect}
          onCancel={handleCancel}
        />
      </Suspense>
    </Dialog>
  )
}

function UltrareviewDialogBody({
  showTerms,
  sourcePromise,
  body,
  scope,
  isLaunching,
  onSelect,
  onCancel,
}: {
  showTerms: boolean
  sourcePromise: Promise<UltraplanSourceInfo | null> | null
  body?: string
  scope: ReviewScope
  isLaunching: boolean
  onSelect: (value: string) => void
  onCancel: () => void
}): React.ReactNode {
  const source = sourcePromise ? use(sourcePromise) : null
  const sourceNote = source && getSourceNote(source)
  const scopeLine =
    scope.mode === 'pr'
      ? `Reviewing ${scope.repo}#${scope.prNumber} fetched from GitHub.`
      : scope.headBranch === scope.baseBranch
        ? `Reviewing local changes on ${scope.baseBranch}.`
        : `Reviewing ${scope.headBranch} against ${scope.baseBranch}.`
  const diffStat =
    scope.mode === 'branch' && scope.diffStat ? scope.diffStat : null
  const tip =
    scope.mode === 'pr'
      ? 'Tip: run /ultrareview (no number) to review your current branch instead.'
      : 'Tip: run /ultrareview <PR number> to fetch and review a specific GitHub PR instead.'

  return (
    <Box flexDirection="column" gap={1}>
      {showTerms ? (
        <>
          <Box flexDirection="column">
            <Text dimColor>{scopeLine}</Text>
            {diffStat && <Text dimColor>Scope: {diffStat}</Text>}
            <Text dimColor>
              Finds and verifies bugs using a multi-agent review fleet.
            </Text>
            <Text dimColor>{tip}</Text>
            {sourceNote && <Text dimColor>{sourceNote}</Text>}
            {body && <Text dimColor>{body}</Text>}
            <Text dimColor>
              More information: <Link url={CCR_TERMS_URL}>{CCR_TERMS_URL}</Link>
            </Text>
          </Box>
          <Text>Proceed?</Text>
        </>
      ) : (
        <Box flexDirection="column">
          <Text dimColor>{scopeLine}</Text>
          {diffStat && <Text dimColor>Scope: {diffStat}</Text>}
          <Text dimColor>
            Finds and verifies bugs using a multi-agent review fleet.
          </Text>
          <Text dimColor>{tip}</Text>
          {body && <Text dimColor>{body}</Text>}
        </Box>
      )}
      {isLaunching ? (
        <LaunchingIndicator />
      ) : (
        <Select
          options={[
            {
              label: showTerms ? 'Yes' : 'Run ultrareview',
              value: 'proceed',
              description: 'launch in Claude Code on the web',
            },
            { label: showTerms ? 'No' : 'Not now', value: 'cancel' },
          ]}
          onChange={onSelect}
          onCancel={onCancel}
        />
      )}
    </Box>
  )
}

function LaunchingIndicator(): React.ReactNode {
  const settings = useSettings()
  const reducedMotion = settings.prefersReducedMotion ?? false
  const [ref, time] = useAnimationFrame(reducedMotion ? null : 50)
  const glimmerIndex = reducedMotion ? -100 : 19 - (Math.floor(time / 200) % 29)
  const frame = Math.floor(time / 120)
  return (
    <Box ref={ref} flexDirection="row" columnGap={1}>
      <SpinnerGlyph
        frame={frame}
        messageColor="inactive"
        reducedMotion={reducedMotion}
        time={time}
      />
      <GlimmerMessage
        message="Launching"
        mode="responding"
        messageColor="inactive"
        glimmerIndex={glimmerIndex}
        flashOpacity={0}
        shimmerColor="subtle"
      />
    </Box>
  )
}
