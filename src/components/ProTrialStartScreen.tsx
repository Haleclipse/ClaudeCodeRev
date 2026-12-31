import * as React from 'react'
import { useState } from 'react'
import { Box, Text } from '../ink.js'
import { useKeybindings } from '../keybindings/useKeybinding.js'
import { logEvent } from '../services/analytics/index.js'
import { getProTrialDurationDays, startProTrial } from '../services/proTrial.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, isExpectedNetworkError } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { WelcomeV2 } from './LogoV2/WelcomeV2.js'
import { Spinner } from './Spinner.js'

type Props = {
  onDone: () => void
}

/**
 * Offered at startup to Pro subscribers who have not started their Claude Code
 * trial. Enter starts it; after a failure Enter continues without it.
 */
export function ProTrialStartScreen({ onDone }: Props): React.ReactNode {
  const [status, setStatus] = useState<'idle' | 'starting' | 'error'>('idle')

  useKeybindings(
    {
      'confirm:yes': () => {
        if (status === 'starting') return
        if (status === 'error') {
          onDone()
          return
        }
        setStatus('starting')
        logEvent('tengu_pro_trial_start_pressed', {})
        startProTrial()
          .then(() => {
            logEvent('tengu_pro_trial_start_ok', {})
            onDone()
          })
          .catch(error => {
            if (isExpectedNetworkError(error)) {
              logForDebugging(
                `Failed to start pro trial: ${errorMessage(error)}`,
                { level: 'error' },
              )
            } else {
              logError(error)
            }
            logEvent('tengu_pro_trial_start_error', {})
            setStatus('error')
          })
      },
    },
    { context: 'Confirmation' },
  )

  const trialDays = getProTrialDurationDays()

  return (
    <Box flexDirection="column" paddingX={1} gap={1}>
      <WelcomeV2 />
      <Text>
        {trialDays !== null
          ? `Your Pro plan includes ${trialDays} days of Claude Code.`
          : 'Your Pro plan includes a Claude Code trial.'}
      </Text>
      {status === 'starting' ? (
        <Box>
          <Spinner />
          <Text> Starting your trial…</Text>
        </Box>
      ) : status === 'error' ? (
        <Text color="error">
          Couldn't start your trial. Press <Text bold>Enter</Text> to continue.
        </Text>
      ) : (
        <Text color="permission">
          Press <Text bold>Enter</Text> to start your trial
        </Text>
      )}
    </Box>
  )
}
