/**
 * The Monitor permission dialog of the dialog channel
 * (`permission_monitor`); its content matches MonitorPermissionRequest.
 */
import * as React from 'react'
import { PermissionDialog } from '../components/permissions/PermissionDialog.js'
import {
  PermissionPrompt,
  type PermissionPromptOption,
} from '../components/permissions/PermissionPrompt.js'
import { PermissionRuleExplanation } from '../components/permissions/PermissionRuleExplanation.js'
import { Box, Text } from '../ink.js'
import { MONITOR_TOOL_NAME } from '../tools/MonitorTool/prompt.js'
import type { PermissionUpdate } from '../utils/permissions/PermissionUpdateSchema.js'
import type {
  MonitorPermissionPayload,
  PermissionDialogResult,
} from './permissionPromptPayload.js'

type OptionValue = 'yes' | 'yes-apply-suggestions' | 'no'

function toResult(
  value: OptionValue,
  payload: MonitorPermissionPayload,
  feedback: string | undefined,
): PermissionDialogResult {
  switch (value) {
    case 'yes':
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        ...(feedback && { feedback }),
      }
    case 'yes-apply-suggestions': {
      const suggestions =
        'suggestions' in payload.permissionResult
          ? (payload.permissionResult.suggestions ?? [])
          : []
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        permissionUpdates: suggestions,
      }
    }
    case 'no':
      return { behavior: 'deny', ...(feedback && { feedback }) }
  }
}

function canApplySuggestions(payload: MonitorPermissionPayload): boolean {
  const suggestions =
    'suggestions' in payload.permissionResult
      ? (payload.permissionResult.suggestions ?? [])
      : []
  return payload.showAlwaysAllow && suggestions.length > 0
}

function suggestionsOptionLabel(
  suggestions: PermissionUpdate[],
): React.ReactNode {
  const rules = suggestions
    .filter(suggestion => suggestion.type === 'addRules')
    .flatMap(suggestion => suggestion.rules ?? [])
  if (rules.length === 1 && rules[0]!.ruleContent) {
    const rule = rules[0]!
    return (
      <Text>
        Yes, and don&apos;t ask again for{' '}
        <Text bold>
          {rule.toolName}({rule.ruleContent})
        </Text>
      </Text>
    )
  }
  return `Yes, and add ${rules.length} suggested permission rules`
}

type Props = {
  payload: MonitorPermissionPayload
  answer: (result: PermissionDialogResult) => void
}

export function MonitorPermissionDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const showSuggestions = canApplySuggestions(payload)
  const suggestions =
    'suggestions' in payload.permissionResult
      ? (payload.permissionResult.suggestions ?? [])
      : []
  const handleSelect = (value: OptionValue, feedback?: string): void => {
    answer(toResult(value, payload, feedback))
  }
  const handleCancel = (): void => {
    answer({ behavior: 'deny' })
  }
  const options: PermissionPromptOption<OptionValue>[] = [
    { label: 'Yes', value: 'yes', feedbackConfig: { type: 'accept' } },
  ]
  if (showSuggestions) {
    options.push({
      label: suggestionsOptionLabel(suggestions),
      value: 'yes-apply-suggestions',
    })
  }
  options.push({
    label: 'No',
    value: 'no',
    feedbackConfig: { type: 'reject' },
  })
  const promptOptions: PermissionPromptOption<OptionValue>[] = options

  return (
    <PermissionDialog
      title={MONITOR_TOOL_NAME}
      workerBadge={payload.workerBadge}
    >
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        {payload.mcp ? (
          <Text>
            Poll{' '}
            <Text bold>
              {payload.mcp.server}/{payload.mcp.tool}
            </Text>{' '}
            every {payload.intervalMs / 1000}s
          </Text>
        ) : (
          <Text>{payload.command}</Text>
        )}
        <Text dimColor>{payload.monitorDescription}</Text>
      </Box>
      <Box flexDirection="column">
        <PermissionRuleExplanation
          permissionResult={payload.permissionResult}
          toolType={payload.mcp ? 'tool' : 'command'}
        />
        <PermissionPrompt
          options={promptOptions}
          onSelect={handleSelect}
          onCancel={handleCancel}
        />
      </Box>
    </PermissionDialog>
  )
}
