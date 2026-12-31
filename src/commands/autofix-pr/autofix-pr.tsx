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

// Progress and result of launching autofix for the current PR. Esc aborts the
// launch and shows "Cancelling…"; a second Esc closes the dialog at once. The
// result is reported once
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
  const [cancelling, setCancelling] = useState(false)
  const controllerRef = useRef<AbortController | null>(null)
  const cancelRequestedRef = useRef(false)
  const finishedRef = useRef(false)
  function done(...doneArgs: Parameters<LocalJSXCommandOnDone>): void {
    if (finishedRef.current) return
    finishedRef.current = true
    onDone(...doneArgs)
  }

  useEffect(() => {
    const controller = createAbortController()
    controllerRef.current = controller
    void launchAutofixPrFromPrompt(args, context, {
      signal: controller.signal,
      onProgress: progress => {
        setPhase(progress.step)
        if (progress.prInfo) setFoundPr(progress.prInfo)
      },
    })
      .then(result => {
        if (controller.signal.aborted && !cancelRequestedRef.current) return
        switch (result.kind) {
          case 'ok': {
            const message = result.isRemoteControl
              ? `${result.message}\npress ↓ to view`
              : result.message
            done(message, { display: result.display })
            return
          }
          case 'error': {
            if (cancelRequestedRef.current) done('Autofix PR cancelled')
            else setError(result.message)
            return
          }
          case 'cancelled': {
            done('Autofix PR cancelled')
            return
          }
        }
      })
      .catch(err => {
        done(
          `Autofix PR failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    return () => {
      controller.abort()
    }
  }, [onDone, context, args])

  function handleCancel() {
    if (error) {
      done(error)
      return
    }
    if (cancelRequestedRef.current) {
      done('Autofix PR cancelled')
      return
    }
    cancelRequestedRef.current = true
    setCancelling(true)
    controllerRef.current?.abort()
  }

  useKeybindings(
    {
      'confirm:yes': () => {
        if (error) done(error)
      },
    },
    { context: 'Confirmation', isActive: error !== null },
  )

  return (
    <Dialog
      title="Autofix PR"
      subtitle="Monitor and autofix any issues with the current PR"
      onCancel={handleCancel}
      inputGuide={
        error ? (
          <KeyboardShortcutHint chord={['escape', 'enter']} action="close" />
        ) : cancelling ? (
          <KeyboardShortcutHint chord="escape" action="dismiss now" />
        ) : (
          <KeyboardShortcutHint chord="escape" action="cancel" />
        )
      }
    >
      <Box flexDirection="column" gap={1}>
        {error ? (
          <ErrorText error={error} />
        ) : (
          <>
            <LoadingState
              message={cancelling ? 'Cancelling…' : PHASE_MESSAGES[phase]}
            />
            {foundPr && (
              <Text dimColor>
                PR: <Link url={foundPr.url}>{foundPr.ref}</Link>
              </Text>
            )}
          </>
        )}
      </Box>
    </Dialog>
  )
}
