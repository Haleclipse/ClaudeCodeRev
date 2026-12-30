import React from 'react'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import type { CommandResultDisplay } from '../../types/command.js'
import type { SandboxDependencyCheck } from '../../utils/sandbox/sandbox-adapter.js'
import {
  getTenguSandboxGbConfig,
  SandboxManager,
} from '../../utils/sandbox/sandbox-adapter.js'
import { getSettings_DEPRECATED } from '../../utils/settings/settings.js'
import { Select } from '../CustomSelect/select.js'
import { DocsLink } from '../design-system/DocsLink.js'
import { ExitHint } from '../design-system/ExitHint.js'
import { StatusRow } from '../design-system/StatusRow.js'
import { Pane } from '../design-system/Pane.js'
import { Tab, Tabs, useTabHeaderFocus } from '../design-system/Tabs.js'
import { SandboxConfigTab } from './SandboxConfigTab.js'
import { SandboxDependenciesTab } from './SandboxDependenciesTab.js'
import { SandboxOverridesTab } from './SandboxOverridesTab.js'

type Props = {
  onComplete: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  depCheck: SandboxDependencyCheck
}

type SandboxMode = 'auto-allow' | 'regular' | 'disabled'

export function SandboxSettings({
  onComplete,
  depCheck,
}: Props): React.ReactNode {
  const currentEnabled = SandboxManager.isSandboxingEnabled()
  const currentAutoAllow = SandboxManager.isAutoAllowBashIfSandboxedEnabled()
  const hasWarnings = depCheck.warnings.length > 0
  const settings = getSettings_DEPRECATED()
  const allowAllUnixSockets = settings.sandbox?.network?.allowAllUnixSockets
  // Show warning if seccomp missing AND user hasn't allowed all unix sockets
  const showSocketWarning = hasWarnings && !allowAllUnixSockets

  // Determine current mode
  const getCurrentMode = (): SandboxMode => {
    if (!currentEnabled) return 'disabled'
    if (currentAutoAllow) return 'auto-allow'
    return 'regular'
  }

  const disableNoSandbox = getTenguSandboxGbConfig().disableNoSandbox ?? false
  const resolvedMode = getCurrentMode()
  const currentMode =
    disableNoSandbox && resolvedMode === 'disabled' ? 'regular' : resolvedMode

  const options = [
    { label: 'Sandbox BashTool, with auto-allow', value: 'auto-allow' },
    {
      label: 'Sandbox BashTool, with regular permissions',
      value: 'regular',
    },
    ...(disableNoSandbox ? [] : [{ label: 'No Sandbox', value: 'disabled' }]),
  ]

  // Extra line under the mode list; never assigned
  let noSandboxHint: string | undefined

  async function handleSelect(value: string) {
    const mode = value as SandboxMode

    switch (mode) {
      case 'auto-allow':
        await SandboxManager.setSandboxSettings({
          enabled: true,
          autoAllowBashIfSandboxed: true,
        })
        onComplete('✓ Sandbox enabled with auto-allow for bash commands')
        break
      case 'regular':
        await SandboxManager.setSandboxSettings({
          enabled: true,
          autoAllowBashIfSandboxed: false,
        })
        onComplete('✓ Sandbox enabled with regular bash permissions')
        break
      case 'disabled':
        await SandboxManager.setSandboxSettings({
          enabled: false,
          autoAllowBashIfSandboxed: false,
        })
        onComplete('○ Sandbox disabled')
        break
    }
  }

  useKeybindings(
    {
      'confirm:no': () => onComplete(undefined, { display: 'skip' }),
    },
    { context: 'Settings' },
  )

  const modeTab = (
    <Tab key="mode" title="Mode">
      <SandboxModeTab
        showSocketWarning={showSocketWarning}
        options={options}
        currentMode={currentMode}
        noSandboxHint={noSandboxHint}
        onSelect={handleSelect}
        onComplete={onComplete}
      />
    </Tab>
  )

  const overridesTab = (
    <Tab key="overrides" title="Overrides">
      <SandboxOverridesTab onComplete={onComplete} />
    </Tab>
  )

  const configTab = (
    <Tab key="config" title="Config">
      <SandboxConfigTab />
    </Tab>
  )

  const hasErrors = depCheck.errors.length > 0

  // If required deps missing, only show Dependencies tab
  // If only optional deps missing, show all tabs
  const tabs = hasErrors
    ? [
        <Tab key="dependencies" title="Dependencies">
          <SandboxDependenciesTab depCheck={depCheck} />
        </Tab>,
      ]
    : [
        modeTab,
        ...(hasWarnings
          ? [
              <Tab key="dependencies" title="Dependencies">
                <SandboxDependenciesTab depCheck={depCheck} />
              </Tab>,
            ]
          : []),
        overridesTab,
        configTab,
      ]

  return (
    <Pane color="permission">
      <Tabs title="Sandbox" color="permission" defaultTab="Mode">
        {tabs}
      </Tabs>
      <Box marginTop={1}>
        <ExitHint>
          ←/→ to switch · ↑/↓ to navigate · Enter to select · Esc to close
        </ExitHint>
      </Box>
    </Pane>
  )
}

function SandboxModeTab({
  showSocketWarning,
  options,
  currentMode,
  noSandboxHint,
  onSelect,
  onComplete,
}: {
  showSocketWarning: boolean
  options: Array<{ label: string; value: string }>
  currentMode: SandboxMode
  noSandboxHint?: string
  onSelect: (value: string) => void
  onComplete: Props['onComplete']
}): React.ReactNode {
  const { headerFocused, focusHeader } = useTabHeaderFocus()
  return (
    <Box flexDirection="column">
      {showSocketWarning && (
        <Box marginBottom={1}>
          <StatusRow status="warning">
            Cannot block unix domain sockets (see Dependencies tab)
          </StatusRow>
        </Box>
      )}
      <Box marginBottom={1}>
        <Text bold>Configure mode</Text>
      </Box>
      <Select
        options={options}
        defaultValue={currentMode}
        defaultFocusValue={currentMode}
        onChange={onSelect}
        onCancel={() => onComplete(undefined, { display: 'skip' })}
        onUpFromFirstItem={focusHeader}
        isDisabled={headerFocused}
      />
      {noSandboxHint && (
        <Box marginTop={1}>
          <Text dimColor>{noSandboxHint}</Text>
        </Box>
      )}
      <Box flexDirection="column" marginTop={1} gap={1}>
        <Text dimColor>
          <Text bold dimColor>
            Auto-allow mode:
          </Text>{' '}
          Commands will try to run in the sandbox automatically, and attempts to
          run outside of the sandbox fallback to regular permissions. Explicit
          ask/deny rules are always respected.
        </Text>
        <DocsLink url="https://code.claude.com/docs/en/sandboxing" />
      </Box>
    </Box>
  )
}
