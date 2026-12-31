/**
 * The WebFetch permission dialog of the dialog channel
 * (`permission_webfetch`).
 */
import * as React from 'react'
import { useMemo } from 'react'
import {
  type OptionWithDescription,
  Select,
} from '../components/CustomSelect/select.js'
import { PermissionDialog } from '../components/permissions/PermissionDialog.js'
import { PermissionRuleExplanation } from '../components/permissions/PermissionRuleExplanation.js'
import { Box, Text } from '../ink.js'
import type {
  PermissionDialogResult,
  WebFetchPermissionPayload,
} from './permissionPromptPayload.js'

type Props = {
  payload: WebFetchPermissionPayload
  answer: (result: PermissionDialogResult) => void
}

function toResult(
  value: string,
  payload: WebFetchPermissionPayload,
): PermissionDialogResult | undefined {
  switch (value) {
    case 'yes':
      return { behavior: 'allow', updatedInput: payload.input }
    case 'yes-dont-ask-again-domain':
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        permissionUpdates: [
          {
            type: 'addRules',
            rules: [
              {
                toolName: payload.toolName,
                ruleContent: `domain:${payload.hostname}`,
              },
            ],
            behavior: 'allow',
            destination: 'localSettings',
          },
        ],
      }
    case 'no':
      return { behavior: 'deny' }
  }
}

/** Whether the "don't ask again" option is offered. */
function canAlwaysAllowDomain(payload: WebFetchPermissionPayload): boolean {
  const decisionReason = payload.permissionResult.decisionReason
  const isUnapprovableSafetyCheck =
    decisionReason?.type === 'safetyCheck' &&
    !decisionReason.classifierApprovable
  return (
    payload.showAlwaysAllow &&
    !isUnapprovableSafetyCheck &&
    !payload.isAskCappedByOrg &&
    payload.hostname !== ''
  )
}

export function WebFetchPermissionDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const showAlwaysAllow = canAlwaysAllowDomain(payload)
  const handleChange = (value: string): void => {
    answer(toResult(value, payload)!)
  }
  const handleCancel = (): void => {
    answer({ behavior: 'cancelled' })
  }
  const options = useMemo((): OptionWithDescription<string>[] => {
    const result: OptionWithDescription<string>[] = [
      {
        label: 'Yes',
        value: 'yes',
      },
    ]
    if (showAlwaysAllow) {
      result.push({
        label: (
          <Text>
            Yes, and don&apos;t ask again for{' '}
            <Text bold>{payload.hostname}</Text>
          </Text>
        ),
        value: 'yes-dont-ask-again-domain',
      })
    }
    result.push({
      label: (
        <Text>
          No, and tell Claude what to do differently <Text bold>(esc)</Text>
        </Text>
      ),
      value: 'no',
    })
    return result
  }, [payload.hostname, showAlwaysAllow])

  return (
    <PermissionDialog title="Fetch" workerBadge={payload.workerBadge}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text>{payload.renderedToolUseMessage}</Text>
        <Text dimColor>{payload.description}</Text>
      </Box>

      <Box flexDirection="column">
        <PermissionRuleExplanation
          permissionResult={payload.permissionResult}
          toolType="tool"
        />
        <Text>Do you want to allow Claude to fetch this content?</Text>
        <Select
          options={options}
          onChange={handleChange}
          onCancel={handleCancel}
        />
      </Box>
    </PermissionDialog>
  )
}
