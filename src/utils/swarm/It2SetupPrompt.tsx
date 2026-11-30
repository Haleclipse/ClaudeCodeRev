import React, { useCallback, useEffect, useState } from 'react'
import {
  type OptionWithDescription,
  Select,
} from '../../components/CustomSelect/index.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { Pane } from '../../components/design-system/Pane.js'
import { StatusIcon } from '../../components/design-system/StatusIcon.js'
import { Spinner } from '../../components/Spinner.js'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import { Box, Text } from '../../ink.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import {
  detectPythonPackageManager,
  getPythonApiInstructions,
  installIt2,
  markIt2SetupComplete,
  type PythonPackageManager,
  setPreferTmuxOverIterm2,
  verifyIt2Setup,
} from './backends/it2Setup.js'

type SetupStep =
  | 'initial'
  | 'installing'
  | 'install-failed'
  | 'verify-api'
  | 'api-instructions'
  | 'verifying'
  | 'success'
  | 'failed'

type Props = {
  onDone: (result: 'installed' | 'use-tmux' | 'cancelled') => void
  tmuxAvailable: boolean
}

export function It2SetupPrompt({
  onDone,
  tmuxAvailable,
}: Props): React.ReactNode {
  const [step, setStep] = useState<SetupStep>('initial')
  const [packageManager, setPackageManager] =
    useState<PythonPackageManager | null>(null)
  const [error, setError] = useState<string | null>(null)
  const exitState = useExitOnCtrlCDWithKeybindings()

  // Detect package manager on mount
  useEffect(() => {
    void detectPythonPackageManager().then(pm => {
      setPackageManager(pm)
    })
  }, [])

  const handleCancel = useCallback(() => {
    onDone('cancelled')
  }, [onDone])

  useKeybinding('confirm:no', handleCancel, {
    context: 'Confirmation',
    isActive: step !== 'installing' && step !== 'verifying',
  })

  // Verify that it2 can talk to iTerm2
  function handleVerify(): void {
    setStep('verifying')
    void verifyIt2Setup().then(result => {
      if (result.success) {
        markIt2SetupComplete()
        setStep('success')
        setTimeout(onDone, 1500, 'installed' as const)
      } else {
        setError(result.error || 'Verification failed')
        setStep('failed')
      }
    })
  }

  // Handle keyboard input for verification step
  function handleKeyDown(e: KeyboardEvent): void {
    if (step === 'api-instructions' && e.key === 'return') {
      e.preventDefault()
      handleVerify()
    }
  }

  // Handle installation
  async function handleInstall(): Promise<void> {
    if (!packageManager) {
      setError('No Python package manager found (uvx, pipx, or pip)')
      setStep('failed')
      return
    }

    setStep('installing')
    const result = await installIt2(packageManager)

    if (result.success) {
      // Show Python API instructions
      setStep('api-instructions')
    } else {
      setError(result.error || 'Installation failed')
      setStep('install-failed')
    }
  }

  // Handle using tmux instead
  function handleUseTmux(): void {
    setPreferTmuxOverIterm2(true)
    onDone('use-tmux')
  }

  return (
    <Pane color="permission">
      <Box
        flexDirection="column"
        gap={1}
        paddingBottom={1}
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        <Text bold color="permission">
          iTerm2 Split Pane Setup
        </Text>
        {step === 'initial' && (
          <InitialStep
            packageManager={packageManager}
            tmuxAvailable={tmuxAvailable}
            onInstall={handleInstall}
            onUseTmux={handleUseTmux}
            onCancel={handleCancel}
          />
        )}
        {step === 'installing' && (
          <InstallingStep packageManager={packageManager} />
        )}
        {step === 'install-failed' && (
          <InstallFailedStep
            error={error}
            packageManager={packageManager}
            tmuxAvailable={tmuxAvailable}
            onRetry={handleInstall}
            onUseTmux={handleUseTmux}
            onCancel={handleCancel}
          />
        )}
        {step === 'api-instructions' && <ApiInstructionsStep />}
        {step === 'verifying' && <VerifyingStep />}
        {step === 'success' && <SuccessStep />}
        {step === 'failed' && (
          <VerifyFailedStep
            error={error}
            tmuxAvailable={tmuxAvailable}
            onRetry={handleVerify}
            onUseTmux={handleUseTmux}
            onCancel={handleCancel}
          />
        )}
        {step !== 'installing' &&
          step !== 'verifying' &&
          step !== 'success' && (
            <Text dimColor italic>
              {exitState.pending ? (
                <>Press {exitState.keyName} again to exit</>
              ) : (
                <KeyboardShortcutHint chord="escape" action="cancel" />
              )}
            </Text>
          )}
      </Box>
    </Pane>
  )
}

function InitialStep({
  packageManager,
  tmuxAvailable,
  onInstall,
  onUseTmux,
  onCancel,
}: {
  packageManager: PythonPackageManager | null
  tmuxAvailable: boolean
  onInstall: () => void
  onUseTmux: () => void
  onCancel: () => void
}): React.ReactNode {
  const options: OptionWithDescription<string>[] = [
    {
      label: 'Install it2 now',
      value: 'install',
      description: packageManager
        ? `Uses ${packageManager} to install the it2 CLI tool`
        : 'Requires Python (uvx, pipx, or pip)',
    },
  ]

  if (tmuxAvailable) {
    options.push({
      label: 'Use tmux instead',
      value: 'tmux',
      description: 'Opens teammates in a separate tmux session',
    })
  }

  options.push({
    label: 'Cancel',
    value: 'cancel',
    description: 'Skip teammate spawning for now',
  })

  return (
    <Box flexDirection="column" gap={1}>
      <Text>
        To use native iTerm2 split panes for teammates, you need the{' '}
        <Text bold>it2</Text> CLI tool.
      </Text>
      <Text dimColor>
        This enables teammates to appear as split panes within your current
        window.
      </Text>
      <Box marginTop={1}>
        <Select
          options={options}
          onChange={value => {
            switch (value) {
              case 'install':
                onInstall()
                break
              case 'tmux':
                onUseTmux()
                break
              case 'cancel':
                onCancel()
                break
            }
          }}
          onCancel={onCancel}
        />
      </Box>
    </Box>
  )
}

function InstallingStep({
  packageManager,
}: {
  packageManager: PythonPackageManager | null
}): React.ReactNode {
  return (
    <Box flexDirection="column" gap={1}>
      <Box>
        <Spinner />
        <Text> Installing it2 using {packageManager}…</Text>
      </Box>
      <Text dimColor>This may take a moment.</Text>
    </Box>
  )
}

function InstallFailedStep({
  error,
  packageManager,
  tmuxAvailable,
  onRetry,
  onUseTmux,
  onCancel,
}: {
  error: string | null
  packageManager: PythonPackageManager | null
  tmuxAvailable: boolean
  onRetry: () => void
  onUseTmux: () => void
  onCancel: () => void
}): React.ReactNode {
  const options: OptionWithDescription<string>[] = [
    {
      label: 'Try again',
      value: 'retry',
      description: 'Retry the installation',
    },
  ]

  if (tmuxAvailable) {
    options.push({
      label: 'Use tmux instead',
      value: 'tmux',
      description: 'Falls back to tmux for teammate panes',
    })
  }

  options.push({
    label: 'Cancel',
    value: 'cancel',
    description: 'Skip teammate spawning for now',
  })

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="error">Installation failed</Text>
      {error && <Text dimColor>{error}</Text>}
      <Text dimColor>
        You can try installing manually:{' '}
        {packageManager === 'uvx'
          ? 'uv tool install it2'
          : packageManager === 'pipx'
            ? 'pipx install it2'
            : 'pip install --user it2'}
      </Text>
      <Box marginTop={1}>
        <Select
          options={options}
          onChange={value => {
            switch (value) {
              case 'retry':
                onRetry()
                break
              case 'tmux':
                onUseTmux()
                break
              case 'cancel':
                onCancel()
                break
            }
          }}
          onCancel={onCancel}
        />
      </Box>
    </Box>
  )
}

function ApiInstructionsStep(): React.ReactNode {
  const instructions = getPythonApiInstructions()
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="success">
        <StatusIcon status="success" withSpace />
        it2 installed successfully
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {instructions.map((line, i) => (
          <Text key={i}>{line}</Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>Press Enter when ready to verify…</Text>
      </Box>
    </Box>
  )
}

function VerifyingStep(): React.ReactNode {
  return (
    <Box>
      <Spinner />
      <Text> Verifying it2 can communicate with iTerm2…</Text>
    </Box>
  )
}

function SuccessStep(): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Text color="success">
        <StatusIcon status="success" withSpace />
        iTerm2 split pane support is ready
      </Text>
      <Text dimColor>Teammates will now appear as split panes.</Text>
    </Box>
  )
}

function VerifyFailedStep({
  error,
  tmuxAvailable,
  onRetry,
  onUseTmux,
  onCancel,
}: {
  error: string | null
  tmuxAvailable: boolean
  onRetry: () => void
  onUseTmux: () => void
  onCancel: () => void
}): React.ReactNode {
  const options: OptionWithDescription<string>[] = [
    {
      label: 'Try again',
      value: 'retry',
      description: 'Verify the connection again',
    },
  ]

  if (tmuxAvailable) {
    options.push({
      label: 'Use tmux instead',
      value: 'tmux',
      description: 'Falls back to tmux for teammate panes',
    })
  }

  options.push({
    label: 'Cancel',
    value: 'cancel',
    description: 'Skip teammate spawning for now',
  })

  return (
    <Box flexDirection="column" gap={1}>
      <Text color="error">Verification failed</Text>
      {error && <Text dimColor>{error}</Text>}
      <Text>Make sure:</Text>
      <Box flexDirection="column" paddingLeft={2}>
        <Text>· Python API is enabled in iTerm2 preferences</Text>
        <Text>· You may need to restart iTerm2 after enabling</Text>
      </Box>
      <Box marginTop={1}>
        <Select
          options={options}
          onChange={value => {
            switch (value) {
              case 'retry':
                onRetry()
                break
              case 'tmux':
                onUseTmux()
                break
              case 'cancel':
                onCancel()
                break
            }
          }}
          onCancel={onCancel}
        />
      </Box>
    </Box>
  )
}
