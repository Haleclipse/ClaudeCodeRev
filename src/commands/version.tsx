import * as React from 'react'
import { useEffect, useState } from 'react'
import { getIsNonInteractiveSession } from '../bootstrap/state.js'
import { Heading } from '../components/design-system/Heading.js'
import { ExitHint } from '../components/design-system/ExitHint.js'
import { KeyboardShortcutHint } from '../components/design-system/KeyboardShortcutHint.js'
import { Pane } from '../components/design-system/Pane.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import { Box, Text } from '../ink.js'
import {
  getRemoteSessionHandle,
  isWritableRemoteSession,
} from '../remote/remoteSessionHandle.js'
import type {
  Command,
  LocalCommandCall,
  LocalJSXCommandCall,
  LocalJSXCommandOnDone,
} from '../types/command.js'
import { errorMessage } from '../utils/errors.js'
import { getVersionSuffix } from '../utils/versionSuffix.js'

/** Version of the binary the attached remote session runs */
type RemoteVersion =
  | { state: 'loading' }
  | { state: 'ok'; version: string; buildTime?: string }
  | { state: 'error'; message: string }

function formatVersion(): string {
  const version = `${MACRO.VERSION}${getVersionSuffix()}`
  return MACRO.BUILD_TIME ? `${version} (built ${MACRO.BUILD_TIME})` : version
}

function VersionDialog({
  onDone,
}: {
  onDone: LocalJSXCommandOnDone
}): React.ReactNode {
  const remote = getRemoteSessionHandle()
  const hasRemoteContainer = remote !== null && isWritableRemoteSession()
  const [remoteVersion, setRemoteVersion] = useState<RemoteVersion | null>(
    hasRemoteContainer ? { state: 'loading' } : null,
  )

  useEffect(() => {
    if (!remote || !hasRemoteContainer) return
    let cancelled = false
    void (
      remote.sendControlRequest({ subtype: 'get_binary_version' }) as Promise<{
        version: string
        buildTime?: string
      }>
    )
      .then(response => {
        if (cancelled) return
        setRemoteVersion({
          state: 'ok',
          version: response.version,
          buildTime: response.buildTime,
        })
      })
      .catch(error => {
        if (cancelled) return
        setRemoteVersion({ state: 'error', message: errorMessage(error) })
      })
    return () => {
      cancelled = true
    }
  }, [remote, hasRemoteContainer])

  function handleKeyDown(e: KeyboardEvent): void {
    if (e.key === 'escape' || e.key === 'return' || e.key === ' ') {
      e.preventDefault()
      onDone(undefined, { display: 'skip' })
    }
  }

  return (
    <Pane>
      <Box
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        <Heading>Claude Code</Heading>
        <Box flexDirection="column">
          {remoteVersion && <Text dimColor>Thin client</Text>}
          <Text>
            {MACRO.VERSION}
            {getVersionSuffix()}
          </Text>
          {MACRO.BUILD_TIME && <Text dimColor>Built {MACRO.BUILD_TIME}</Text>}
          {remoteVersion && (
            <Box flexDirection="column" marginTop={1}>
              <Text dimColor>Remote container</Text>
              {remoteVersion.state === 'loading' && (
                <Text dimColor>Loading…</Text>
              )}
              {remoteVersion.state === 'ok' && (
                <>
                  <Text>{remoteVersion.version}</Text>
                  {remoteVersion.buildTime && (
                    <Text dimColor>Built {remoteVersion.buildTime}</Text>
                  )}
                </>
              )}
              {remoteVersion.state === 'error' && (
                <Text dimColor>Couldn&apos;t fetch: {remoteVersion.message}</Text>
              )}
            </Box>
          )}
        </Box>
        <ExitHint>
          <KeyboardShortcutHint chord="escape" action="dismiss" />
        </ExitHint>
      </Box>
    </Pane>
  )
}

const call: LocalJSXCommandCall = async onDone => (
  <VersionDialog onDone={onDone} />
)

const version = {
  type: 'local-jsx',
  name: 'version',
  description:
    'Print the version this session is running (not what autoupdate downloaded)',
  isEnabled: () => process.env.USER_TYPE === 'ant',
  immediate: true,
  requires: { ink: true },
  load: () => Promise.resolve({ call }),
} satisfies Command

const callNonInteractive: LocalCommandCall = async () => ({
  type: 'text',
  value: formatVersion(),
})

// Text-only variant, run for -p and Remote Control input.
export const versionNonInteractive = {
  type: 'local',
  name: 'version',
  description:
    'Print the version this session is running (not what autoupdate downloaded)',
  isEnabled: () => process.env.USER_TYPE === 'ant',
  get isHidden() {
    return !getIsNonInteractiveSession()
  },
  supportsNonInteractive: true,
  load: () => Promise.resolve({ call: callNonInteractive }),
} satisfies Command

export default version
