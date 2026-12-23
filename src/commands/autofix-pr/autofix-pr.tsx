import React, { useEffect, useRef, useState } from 'react'
import { Dialog } from '../../components/design-system/Dialog.js'
import { ErrorText } from '../../components/design-system/ErrorText.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { LoadingState } from '../../components/design-system/LoadingState.js'
import Link from '../../ink/components/Link.js'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { createAbortController } from '../../utils/abortController.js'
import {
  type AutofixPrProgress,
  launchAutofixPrFromPrompt,
  PHASE_MESSAGES,
} from './launchAutofixPr.js'

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  return (
    <AutofixPrDialog onDone={onDone} context={context} args={args.trim()} />
  )
}

// Progress and result of launching autofix for the current PR; closing the
// dialog aborts the launch
function AutofixPrDialog({
  onDone,
  context,
  args,
}: {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
  args: string
}): React.ReactNode {
  const [phase, setPhase] = useState<AutofixPrProgress['step']>('checking')
  const [foundPr, setFoundPr] = useState<
    AutofixPrProgress['prInfo'] | null
  >(null)
  const [error, setError] = useState<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = createAbortController()
    controllerRef.current = controller
    void launchAutofixPrFromPrompt(args, context, {
      signal: controller.signal,
      onProgress: progress => {
        setPhase(progress.step)
        if (progress.prInfo) setFoundPr(progress.prInfo)
      },
    }).then(result => {
      if (controller.signal.aborted) return
      switch (result.kind) {
        case 'ok': {
          const message = result.isRemoteControl
            ? `${result.message}\npress ↓ to view`
            : result.message
          onDone(message, { display: result.display })
          return
        }
        case 'error': {
          setError(result.message)
          return
        }
        case 'cancelled':
          return
      }
    })
    return () => {
      controller.abort()
    }
  }, [onDone, context, args])

  function handleCancel() {
    if (error) {
      onDone(error)
      return
    }
    controllerRef.current?.abort()
    onDone('Autofix PR cancelled')
  }

  useKeybindings(
    {
      'confirm:yes': () => {
        if (error) onDone(error)
      },
    },
    { context: 'Confirmation', isActive: error !== null },
  )

  return (
    <Dialog
      title="Autofix PR"
      subtitle="Monitor and autofix any issues with the current PR"
      onCancel={handleCancel}
      hideInputGuide
    >
      <Box flexDirection="column" gap={1} marginBottom={1}>
        {error ? (
          <>
            <ErrorText error={error} />
            <Text dimColor>
              <KeyboardShortcutHint chord={['escape', 'enter']} action="close" />
            </Text>
          </>
        ) : (
          <>
            <LoadingState message={PHASE_MESSAGES[phase]} />
            {foundPr && (
              <Text dimColor>
                PR: <Link url={foundPr.url}>{foundPr.ref}</Link>
              </Text>
            )}
            <Text dimColor>
              <KeyboardShortcutHint chord="escape" action="cancel" />
            </Text>
          </>
        )}
      </Box>
    </Dialog>
  )
}
