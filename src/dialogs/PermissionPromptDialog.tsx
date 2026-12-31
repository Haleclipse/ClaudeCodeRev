/**
 * The generic permission dialog of the dialog channel
 * (`permission_prompt`); its content matches FallbackPermissionRequest.
 */
import * as React from 'react'
import { useMemo } from 'react'
import { getOriginalCwd } from '../bootstrap/state.js'
import { PermissionDialog } from '../components/permissions/PermissionDialog.js'
import {
  PermissionPrompt,
  type PermissionPromptOption,
  type ToolAnalyticsContext,
} from '../components/permissions/PermissionPrompt.js'
import { PermissionRuleExplanation } from '../components/permissions/PermissionRuleExplanation.js'
import { Box, Text } from '../ink.js'
import { sanitizeToolNameForAnalytics } from '../services/analytics/metadata.js'
import { truncateToLines } from '../utils/stringUtils.js'
import type {
  PermissionDialogResult,
  PermissionPromptPayload,
} from './permissionPromptPayload.js'

type OptionValue = 'yes' | 'yes-dont-ask-again' | 'no'

type Props = {
  payload: PermissionPromptPayload
  answer: (result: PermissionDialogResult) => void
}

function toResult(
  value: OptionValue,
  payload: PermissionPromptPayload,
  feedback: string | undefined,
): PermissionDialogResult {
  switch (value) {
    case 'yes':
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        ...(feedback && { feedback }),
      }
    case 'yes-dont-ask-again':
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        permissionUpdates: [
          {
            type: 'addRules',
            rules: [{ toolName: payload.toolName }],
            behavior: 'allow',
            destination: 'localSettings',
          },
        ],
      }
    case 'no':
      return { behavior: 'deny', ...(feedback && { feedback }) }
  }
}

/** Whether the "don't ask again" option is offered. */
function canAlwaysAllow(payload: PermissionPromptPayload): boolean {
  // A safety check the classifier can't approve must be asked every time,
  // and so must a tool the organization caps at ask
  const decisionReason = payload.permissionResult.decisionReason
  const isUnapprovableSafetyCheck =
    decisionReason?.type === 'safetyCheck' &&
    !decisionReason.classifierApprovable
  return (
    payload.showAlwaysAllow &&
    !isUnapprovableSafetyCheck &&
    !payload.isAskCappedByOrg
  )
}

export function PermissionPromptDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const showAlwaysAllow = canAlwaysAllow(payload)
  const handleSelect = (value: OptionValue, feedback?: string): void => {
    answer(toResult(value, payload, feedback))
  }
  const handleCancel = (): void => {
    answer({ behavior: 'cancelled' })
  }
  const originalCwd = getOriginalCwd()
  const options = useMemo((): PermissionPromptOption<OptionValue>[] => {
    const result: PermissionPromptOption<OptionValue>[] = [
      {
        label: 'Yes',
        value: 'yes',
        feedbackConfig: { type: 'accept' },
      },
    ]
    if (showAlwaysAllow) {
      result.push({
        label: (
          <Text>
            Yes, and don&apos;t ask again for{' '}
            <Text bold>{payload.userFacingName}</Text> commands in{' '}
            <Text bold>{originalCwd}</Text>
          </Text>
        ),
        value: 'yes-dont-ask-again',
      })
    }
    result.push({
      label: 'No',
      value: 'no',
      feedbackConfig: { type: 'reject' },
    })
    return result
  }, [payload.userFacingName, originalCwd, showAlwaysAllow])

  const toolAnalyticsContext: ToolAnalyticsContext = {
    toolName: sanitizeToolNameForAnalytics(payload.toolName),
    isMcp: payload.isMcp,
  }

  return (
    <PermissionDialog title="Tool use" workerBadge={payload.workerBadge}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text>
          {payload.userFacingName}
          {/* No empty parentheses when the tool renders no argument text */}
          {payload.renderedToolUseMessage !== '' && (
            <>({payload.renderedToolUseMessage})</>
          )}
          {payload.hasMcpSuffix ? <Text dimColor> (MCP)</Text> : ''}
        </Text>
        <Text dimColor>{truncateToLines(payload.description, 3)}</Text>
      </Box>

      <Box flexDirection="column">
        <PermissionRuleExplanation
          permissionResult={payload.permissionResult}
          toolType="tool"
        />
        <PermissionPrompt
          options={options}
          onSelect={handleSelect}
          onCancel={handleCancel}
          toolAnalyticsContext={toolAnalyticsContext}
        />
      </Box>
    </PermissionDialog>
  )
}
