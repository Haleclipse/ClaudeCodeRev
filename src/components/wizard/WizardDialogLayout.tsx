import React, { type ReactNode } from 'react'
import { Box } from '../../ink.js'
import type { Theme } from '../../utils/theme.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Byline } from '../design-system/Byline.js'
import { Dialog } from '../design-system/Dialog.js'
import { ExitHint } from '../design-system/ExitHint.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { useWizard } from './useWizard.js'

type Props = {
  title?: string
  color?: keyof Theme
  children: ReactNode
  subtitle?: string
  footerText?: ReactNode
}

export function WizardDialogLayout({
  title: titleOverride,
  color = 'suggestion',
  children,
  subtitle,
  footerText,
}: Props): ReactNode {
  const {
    currentStepIndex,
    totalSteps,
    title: providerTitle,
    showStepCounter,
    goBack,
  } = useWizard()
  const title = titleOverride || providerTitle || 'Wizard'
  const stepSuffix =
    showStepCounter !== false ? ` (${currentStepIndex + 1}/${totalSteps})` : ''

  return (
    <>
      <Dialog
        title={`${title}${stepSuffix}`}
        subtitle={subtitle}
        onCancel={goBack}
        color={color}
        hideInputGuide
        isCancelActive={false}
      >
        {children}
      </Dialog>
      <Box marginLeft={3} marginTop={1}>
        <ExitHint>
          {footerText ?? (
            <Byline>
              <KeyboardShortcutHint
                chord={['up', 'down']}
                format={{ arrowSep: '' }}
                action="navigate"
              />
              <KeyboardShortcutHint chord="enter" action="select" />
              <ConfigurableShortcutHint
                action="confirm:no"
                context="Confirmation"
                fallback="Esc"
                description="go back"
              />
            </Byline>
          )}
        </ExitHint>
      </Box>
    </>
  )
}
