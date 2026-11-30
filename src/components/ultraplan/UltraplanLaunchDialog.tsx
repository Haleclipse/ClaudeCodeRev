import * as React from 'react'
import { Suspense, use, useState } from 'react'
import {
  CCR_TERMS_URL,
  getUltraplanPromptCopy,
  getUltraplanPromptIdentifier,
  type UltraplanPromptIdentifier,
} from '../../commands/ultraplan.js'
import { useRegisterOverlay } from '../../context/overlayContext.js'
import { Box, Link, Text } from '../../ink.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
import {
  probeUltraplanSource,
  type UltraplanSourceInfo,
} from '../../utils/ultraplan/sourceViability.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { Select } from '../CustomSelect/select.js'
import { Dialog } from '../design-system/Dialog.js'

export type UltraplanLaunchChoice = 'run' | 'cancel'

type UltraplanPromptCopy = ReturnType<typeof getUltraplanPromptCopy>

type Props = {
  /** Source probe started by /ultraplan on first run (hasSeenUltraplanTerms unset). */
  sourcePromise?: Promise<UltraplanSourceInfo | null>
  onChoice: (
    choice: UltraplanLaunchChoice,
    opts?: {
      /** True if Remote Control was turned off to launch. */
      disconnectedBridge?: boolean
      /** Prompt variant the dialog copy was built from. */
      promptIdentifier?: UltraplanPromptIdentifier
    },
  ) => void
}

export function getSourceNote(source: UltraplanSourceInfo): string | null {
  if (!source.bundleSeedEnabled) return null
  return source.cloneViable
    ? 'This will try to clone your git remote and fall back to uploading this repository.'
    : 'This will upload your repository to Claude Code on the web.'
}

/**
 * Pre-launch confirmation for /ultraplan (slash command or keyword). Mounted
 * by REPL while ultraplanLaunchPending is set.
 */
export function UltraplanLaunchDialog({
  sourcePromise: prefetchedSource,
  onChoice,
}: Props): React.ReactNode {
  useRegisterOverlay('ultraplan-launch')
  const [showTerms] = useState(() => !getGlobalConfig().hasSeenUltraplanTerms)
  // Read once and handed to launchUltraplan via onChoice, so the session
  // runs the variant this copy describes.
  const [promptIdentifier] = useState(() => getUltraplanPromptIdentifier())
  const copy = getUltraplanPromptCopy(promptIdentifier)
  const replBridgeEnabled = useAppState(s => s.replBridgeEnabled)
  const setAppState = useSetAppState()
  const [sourcePromise] = useState(() =>
    showTerms
      ? (prefetchedSource ?? probeUltraplanSource().catch(() => null))
      : null,
  )

  function handleChoice(choice: UltraplanLaunchChoice): void {
    const disconnectedBridge = choice === 'run' && replBridgeEnabled
    logEvent('tengu_ultraplan_dialog_choice', {
      choice:
        choice as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      first_run: showTerms,
      bridge_disconnected: disconnectedBridge,
      prompt_identifier:
        promptIdentifier as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (disconnectedBridge) {
      setAppState(prev => {
        if (!prev.replBridgeEnabled) return prev
        return {
          ...prev,
          replBridgeEnabled: false,
          replBridgeExplicit: false,
          replBridgeOutboundOnly: false,
        }
      })
    }
    if (choice !== 'cancel' && showTerms) {
      logEvent('tengu_ultraplan_first_launch', {
        prompt_identifier:
          promptIdentifier as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      saveGlobalConfig(current =>
        current.hasSeenUltraplanTerms
          ? current
          : { ...current, hasSeenUltraplanTerms: true },
      )
    }
    onChoice(choice, { disconnectedBridge, promptIdentifier })
  }

  return (
    <Dialog
      title="Run ultraplan in the cloud?"
      subtitle={copy.timeEstimate}
      onCancel={() => handleChoice('cancel')}
    >
      <Suspense fallback={<Text dimColor>Loading…</Text>}>
        <UltraplanLaunchDialogContent
          showTerms={showTerms}
          sourcePromise={sourcePromise}
          copy={copy}
          replBridgeEnabled={replBridgeEnabled}
          onChoice={handleChoice}
        />
      </Suspense>
    </Dialog>
  )
}

function UltraplanLaunchDialogContent({
  showTerms,
  sourcePromise,
  copy,
  replBridgeEnabled,
  onChoice,
}: {
  showTerms: boolean
  sourcePromise: Promise<UltraplanSourceInfo | null> | null
  copy: UltraplanPromptCopy
  replBridgeEnabled: boolean
  onChoice: (choice: UltraplanLaunchChoice) => void
}): React.ReactNode {
  const source = sourcePromise ? use(sourcePromise) : null
  const sourceNote = source && getSourceNote(source)

  return (
    <Box flexDirection="column" gap={1}>
      {showTerms ? (
        <>
          <Text dimColor>{copy.dialogBody}</Text>
          <Box flexDirection="column">
            {sourceNote && <Text dimColor>{sourceNote}</Text>}
            <Text dimColor>
              More information: <Link url={CCR_TERMS_URL}>{CCR_TERMS_URL}</Link>
            </Text>
          </Box>
          <Text>Proceed?</Text>
        </>
      ) : (
        <>
          <Box flexDirection="column">
            <Text dimColor>{copy.dialogBody}</Text>
            {replBridgeEnabled && (
              <Text dimColor>
                This will disable Remote Control for this session.
              </Text>
            )}
          </Box>
          {!replBridgeEnabled && <Text dimColor>{copy.dialogPipeline}</Text>}
        </>
      )}
      <Select
        options={[
          {
            label: showTerms ? 'Yes' : 'Run ultraplan',
            value: 'run' as const,
            description: replBridgeEnabled
              ? 'Disable remote control and launch in Claude Code on the web'
              : 'launch in Claude Code on the web',
          },
          { label: showTerms ? 'No' : 'Not now', value: 'cancel' as const },
        ]}
        onChange={onChoice}
      />
    </Box>
  )
}
