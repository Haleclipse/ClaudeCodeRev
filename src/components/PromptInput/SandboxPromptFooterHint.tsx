import * as React from 'react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Box, Text, useClock } from '../../ink.js'
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js'
import { SandboxManager } from '../../utils/sandbox/sandbox-adapter.js'

export function SandboxPromptFooterHint(): ReactNode {
  const [recentViolationCount, setRecentViolationCount] = useState(0)
  const timerRef = useRef<(() => void) | null>(null)
  const clock = useClock()
  const detailsShortcut = useShortcutDisplay(
    'app:toggleTranscript',
    'Global',
    'ctrl+o',
  )

  useEffect(() => {
    if (!SandboxManager.isSandboxingEnabled()) {
      return
    }

    const store = SandboxManager.getSandboxViolationStore()
    let lastCount = store.getTotalCount()

    const unsubscribe = store.subscribe(() => {
      const currentCount = store.getTotalCount()
      const newViolations = currentCount - lastCount

      if (newViolations > 0) {
        setRecentViolationCount(newViolations)
        lastCount = currentCount

        if (timerRef.current) {
          timerRef.current()
        }

        timerRef.current = clock.setTimeout(
          () => setRecentViolationCount(0),
          5000,
        )
      }
    })

    return () => {
      unsubscribe()
      if (timerRef.current) {
        timerRef.current()
      }
    }
  }, [clock])

  if (!SandboxManager.isSandboxingEnabled() || recentViolationCount === 0) {
    return null
  }

  return (
    <Box paddingX={0} paddingY={0}>
      <Text color="inactive" wrap="truncate">
        ⧈ Sandbox blocked {recentViolationCount}{' '}
        {recentViolationCount === 1 ? 'operation' : 'operations'} ·{' '}
        {detailsShortcut} for details · /sandbox to disable
      </Text>
    </Box>
  )
}
