import React from 'react'
import { Text } from '../ink.js'
import type { ValidationError } from '../utils/settings/validation.js'
import { Select } from './CustomSelect/index.js'
import { Dialog } from './design-system/Dialog.js'
import { ValidationErrorsList } from './ValidationErrorsList.js'

type Props = {
  settingsErrors: ValidationError[]
  onContinue: () => void
  onExit: () => void
}

/**
 * Dialog shown when settings files have validation errors.
 * User must choose to continue (skipping invalid files) or exit to fix them.
 * When every issue is a warning, the values were skipped but the rest of the
 * file is in effect, so continuing is the first option and Esc continues.
 */
export function InvalidSettingsDialog({
  settingsErrors,
  onContinue,
  onExit,
}: Props): React.ReactNode {
  function handleSelect(value: string): void {
    if (value === 'exit') {
      onExit()
    } else {
      onContinue()
    }
  }

  const hasErrors = settingsErrors.some(error => error.severity !== 'warning')
  const options = hasErrors
    ? [
        { label: 'Exit and fix manually', value: 'exit' },
        {
          label: 'Continue without these settings',
          value: 'continue',
        },
      ]
    : [
        { label: 'Continue', value: 'continue' },
        { label: 'Exit and fix manually', value: 'exit' },
      ]

  return (
    <Dialog
      title={hasErrors ? 'Settings Error' : 'Settings Warning'}
      onCancel={hasErrors ? onExit : onContinue}
      color="warning"
    >
      <ValidationErrorsList errors={settingsErrors} />
      <Text dimColor>
        {hasErrors
          ? 'Files with errors are skipped entirely, not just the invalid settings.'
          : 'The values listed above were skipped; the rest of the file is in effect.'}
      </Text>
      <Select options={options} onChange={handleSelect} />
    </Dialog>
  )
}
