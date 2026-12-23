import * as React from 'react'
import { Select } from '../CustomSelect/select.js'

type Props = {
  onConfirm: () => void
  onCancel: () => void
  confirmLabel?: React.ReactNode
  cancelLabel?: React.ReactNode
  cancelFirst?: boolean
  focus?: 'confirm' | 'cancel'
}

/** Two-option confirm / cancel select; Esc calls onCancel. */
export function ConfirmSelect({
  onConfirm,
  onCancel,
  confirmLabel = 'Yes',
  cancelLabel = 'No',
  cancelFirst = false,
  focus = 'confirm',
}: Props): React.ReactNode {
  const confirm = { label: confirmLabel, value: 'confirm' as const }
  const cancel = { label: cancelLabel, value: 'cancel' as const }
  const options = cancelFirst ? [cancel, confirm] : [confirm, cancel]
  return (
    <Select
      options={options}
      defaultFocusValue={focus}
      onChange={value => (value === 'confirm' ? onConfirm() : onCancel())}
      onCancel={onCancel}
    />
  )
}
