/**
 * The enter plan mode dialog of the dialog channel
 * (`permission_enter_plan_mode`); its content matches
 * EnterPlanModePermissionRequest.
 */
import * as React from 'react'
import { handlePlanModeTransition } from '../bootstrap/state.js'
import { ConfirmSelect } from '../components/design-system/ConfirmSelect.js'
import { PermissionDialog } from '../components/permissions/PermissionDialog.js'
import { Box, Text } from '../ink.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { useAppState } from '../state/appStoreContext.js'
import { isPlanModeInterviewPhaseEnabled } from '../utils/planModeV2.js'
import type {
  PermissionDialogResult,
  PermissionPromptPayload,
} from './permissionPromptPayload.js'

function toResult(value: 'yes' | 'no'): PermissionDialogResult {
  switch (value) {
    case 'yes':
      return {
        behavior: 'allow',
        updatedInput: {},
        permissionUpdates: [
          { type: 'setMode', mode: 'plan', destination: 'session' },
        ],
      }
    case 'no':
      return { behavior: 'deny' }
  }
}

type Props = {
  payload: PermissionPromptPayload
  answer: (result: PermissionDialogResult) => void
}

export function ConfirmEnterPlanModeDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const toolPermissionContextMode = useAppState(
    s => s.toolPermissionContext.mode,
  )

  const handleResponse = (value: 'yes' | 'no'): void => {
    if (value === 'yes') {
      logEvent('tengu_plan_enter', {
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        entryMethod:
          'tool' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      handlePlanModeTransition(toolPermissionContextMode, 'plan')
    }
    answer(toResult(value))
  }

  return (
    <PermissionDialog
      color="planMode"
      title="Enter plan mode?"
      workerBadge={payload.workerBadge}
    >
      <Box flexDirection="column" marginTop={1} paddingX={1}>
        <Text>
          Claude wants to enter plan mode to explore and design an
          implementation approach.
        </Text>

        <Box marginTop={1} flexDirection="column">
          <Text dimColor>In plan mode, Claude will:</Text>
          <Text dimColor> · Explore the codebase thoroughly</Text>
          <Text dimColor> · Identify existing patterns</Text>
          <Text dimColor> · Design an implementation strategy</Text>
          <Text dimColor> · Present a plan for your approval</Text>
        </Box>

        <Box marginTop={1}>
          <Text dimColor>
            No code changes will be made until you approve the plan.
          </Text>
        </Box>

        <Box marginTop={1}>
          <ConfirmSelect
            confirmLabel="Yes, enter plan mode"
            cancelLabel="No, start implementing now"
            onConfirm={() => handleResponse('yes')}
            onCancel={() => handleResponse('no')}
          />
        </Box>
      </Box>
    </PermissionDialog>
  )
}
