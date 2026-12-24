import React from 'react'
import { useIsInsideModal, useModalOrTerminalSize } from '../context/modalContext.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import { Box, Text } from '../ink.js'
import { logEvent } from '../services/analytics/index.js'
import type { BackgroundWorkItem } from '../utils/backgroundWorkItems.js'
import { isFullscreenActive } from '../utils/fullscreen.js'
import { Select } from './CustomSelect/select.js'
import { Dialog } from './design-system/Dialog.js'
import { MoreLines } from './design-system/MoreLines.js'

type Props = {
  items: BackgroundWorkItem[]
  onExit: () => void
  onCancel: () => void
}

/**
 * Exit confirmation shown when background work (e.g. session cron tasks)
 * would stop on exit. "Exit anyway" calls onExit; "Stay" and Esc call
 * onCancel.
 */
export function BackgroundWorkExitDialog({
  items,
  onExit,
  onCancel,
}: Props): React.ReactNode {
  function logChoice(choice: string): void {
    logEvent('tengu_exit_background_work_prompt', {
      item_count: items.length,
      chose_exit: choice === 'exit',
    })
  }

  function handleChoice(choice: string): void {
    logChoice(choice)
    switch (choice) {
      case 'exit':
        return onExit()
      case 'stay':
        return onCancel()
    }
  }

  function handleCancel(): void {
    logChoice('stay')
    onCancel()
  }

  const terminalSize = useTerminalSize()
  const { rows } = useModalOrTerminalSize(terminalSize)
  const isInsideModal = useIsInsideModal()
  const availableRows =
    !isInsideModal && isFullscreenActive() ? Math.floor(rows / 2) : rows
  const maxVisibleItems = Math.max(1, availableRows - 12)
  const visibleItems = items.slice(0, maxVisibleItems)

  return (
    <Dialog
      title="Background work is running"
      subtitle="The following will stop when you exit:"
      onCancel={handleCancel}
    >
      <Box flexDirection="column" gap={0}>
        {visibleItems.map((item, i) => (
          <Box key={i} flexDirection="row">
            <Text bold>{item.label}</Text>
            {item.detail ? <Text dimColor> · {item.detail}</Text> : null}
          </Box>
        ))}
        <MoreLines count={items.length - maxVisibleItems} unit="item" />
      </Box>
      <Select
        options={[
          { label: 'Exit anyway', value: 'exit' as const },
          { label: 'Stay', value: 'stay' as const },
        ]}
        onChange={handleChoice}
      />
    </Dialog>
  )
}
