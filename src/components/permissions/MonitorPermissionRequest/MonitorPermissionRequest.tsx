import React, { useCallback, useMemo } from 'react'
import { Box, Text } from '../../../ink.js'
import { MonitorTool } from '../../../tools/MonitorTool/MonitorTool.js'
import { MONITOR_TOOL_NAME } from '../../../tools/MonitorTool/prompt.js'
import type { PermissionUpdate } from '../../../utils/permissions/PermissionUpdateSchema.js'
import { shouldShowAlwaysAllowOptions } from '../../../utils/permissions/permissionsLoader.js'
import { type UnaryEvent, usePermissionRequestLogging } from '../hooks.js'
import { PermissionDialog } from '../PermissionDialog.js'
import {
  PermissionPrompt,
  type PermissionPromptOption,
} from '../PermissionPrompt.js'
import type { PermissionRequestProps } from '../PermissionRequest.js'
import { PermissionRuleExplanation } from '../PermissionRuleExplanation.js'
import { logUnaryPermissionEvent } from '../utils.js'

type MonitorOptionValue = 'yes' | 'yes-apply-suggestions' | 'no'

export function MonitorPermissionRequest({
  toolUseConfirm,
  onDone,
  onReject,
  workerBadge,
}: PermissionRequestProps): React.ReactNode {
  const parsed = useMemo(
    () => MonitorTool.inputSchema.safeParse(toolUseConfirm.input),
    [toolUseConfirm.input],
  )
  const input = parsed.success ? parsed.data : undefined
  // The input schema has no `mcp` field, so this branch is not reachable
  // with this build's schema.
  const mcp =
    input && 'mcp' in input
      ? (input.mcp as { server: string; tool: string })
      : undefined

  const unaryEvent = useMemo<UnaryEvent>(
    () => ({ completion_type: 'tool_use_single', language_name: 'none' }),
    [],
  )

  usePermissionRequestLogging(toolUseConfirm, unaryEvent)

  const showAlwaysAllowOptions = shouldShowAlwaysAllowOptions()
  const suggestions = useMemo(
    () =>
      'suggestions' in toolUseConfirm.permissionResult
        ? (toolUseConfirm.permissionResult.suggestions ?? [])
        : [],
    [toolUseConfirm.permissionResult],
  )

  const options = useMemo((): PermissionPromptOption<MonitorOptionValue>[] => {
    const result: PermissionPromptOption<MonitorOptionValue>[] = [
      {
        label: 'Yes',
        value: 'yes',
        feedbackConfig: { type: 'accept' },
      },
    ]
    if (showAlwaysAllowOptions && suggestions.length > 0) {
      result.push({
        label: suggestionsOptionLabel(suggestions),
        value: 'yes-apply-suggestions',
      })
    }
    result.push({
      label: 'No',
      value: 'no',
      feedbackConfig: { type: 'reject' },
    })
    return result
  }, [showAlwaysAllowOptions, suggestions])

  const handleSelect = useCallback(
    (value: MonitorOptionValue, feedback?: string) => {
      switch (value) {
        case 'yes':
          logUnaryPermissionEvent('tool_use_single', toolUseConfirm, 'accept')
          toolUseConfirm.onAllow(toolUseConfirm.input, [], feedback)
          onDone()
          break
        case 'yes-apply-suggestions': {
          logUnaryPermissionEvent('tool_use_single', toolUseConfirm, 'accept')
          const permissionUpdates =
            'suggestions' in toolUseConfirm.permissionResult
              ? (toolUseConfirm.permissionResult.suggestions ?? [])
              : []
          toolUseConfirm.onAllow(toolUseConfirm.input, permissionUpdates)
          onDone()
          break
        }
        case 'no':
          logUnaryPermissionEvent('tool_use_single', toolUseConfirm, 'reject')
          toolUseConfirm.onReject(feedback)
          onReject()
          onDone()
          break
      }
    },
    [toolUseConfirm, onDone, onReject],
  )

  const handleCancel = useCallback(() => {
    logUnaryPermissionEvent('tool_use_single', toolUseConfirm, 'reject')
    toolUseConfirm.onReject()
    onReject()
    onDone()
  }, [toolUseConfirm, onDone, onReject])

  return (
    <PermissionDialog title={MONITOR_TOOL_NAME} workerBadge={workerBadge}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        {mcp ? (
          <Text>
            Poll{' '}
            <Text bold>
              {mcp.server}/{mcp.tool}
            </Text>{' '}
            every{' '}
            {(input && 'interval_ms' in input
              ? (input.interval_ms as number)
              : 30000) / 1000}
            s
          </Text>
        ) : (
          <Text>{input?.command}</Text>
        )}
        <Text dimColor>{input?.description}</Text>
      </Box>
      <Box flexDirection="column">
        <PermissionRuleExplanation
          permissionResult={toolUseConfirm.permissionResult}
          toolType={mcp ? 'tool' : 'command'}
        />
        <PermissionPrompt
          options={options}
          onSelect={handleSelect}
          onCancel={handleCancel}
        />
      </Box>
    </PermissionDialog>
  )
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
