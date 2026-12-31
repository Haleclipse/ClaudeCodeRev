/**
 * The Skill permission dialog of the dialog channel (`permission_skill`); its
 * content matches SkillPermissionRequest.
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
import { SKILL_TOOL_NAME } from '../tools/SkillTool/constants.js'
import type {
  PermissionDialogResult,
  SkillPermissionPayload,
} from './permissionPromptPayload.js'

type OptionValue = 'yes' | 'yes-exact' | 'yes-prefix' | 'no'

function toResult(
  value: OptionValue,
  payload: SkillPermissionPayload,
  feedback: string | undefined,
): PermissionDialogResult {
  switch (value) {
    case 'yes':
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        ...(feedback && { feedback }),
      }
    case 'yes-exact':
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        permissionUpdates: [
          {
            type: 'addRules',
            rules: [{ toolName: SKILL_TOOL_NAME, ruleContent: payload.skill }],
            behavior: 'allow',
            destination: 'localSettings',
          },
        ],
      }
    case 'yes-prefix': {
      const spaceIndex = payload.skill.indexOf(' ')
      const commandPrefix =
        spaceIndex > 0 ? payload.skill.substring(0, spaceIndex) : payload.skill
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        permissionUpdates: [
          {
            type: 'addRules',
            rules: [
              {
                toolName: SKILL_TOOL_NAME,
                ruleContent: `${commandPrefix}:*`,
              },
            ],
            behavior: 'allow',
            destination: 'localSettings',
          },
        ],
      }
    }
    case 'no':
      return { behavior: 'deny', ...(feedback && { feedback }) }
  }
}

/** Whether "don't ask again" for this skill is offered. */
function canAlwaysAllowSkill(payload: SkillPermissionPayload): boolean {
  return payload.showAlwaysAllow && payload.skill !== ''
}

/** Whether "don't ask again" for commands of its prefix is offered. */
function canAlwaysAllowPrefix(payload: SkillPermissionPayload): boolean {
  if (!payload.showAlwaysAllow) return false
  return payload.skill.indexOf(' ') > 0
}

type Props = {
  payload: SkillPermissionPayload
  answer: (result: PermissionDialogResult) => void
}

export function SkillPermissionDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const originalCwd = getOriginalCwd()
  const showExact = canAlwaysAllowSkill(payload)
  const showPrefix = canAlwaysAllowPrefix(payload)
  const options = useMemo((): PermissionPromptOption<OptionValue>[] => {
    const result: PermissionPromptOption<OptionValue>[] = [
      { label: 'Yes', value: 'yes', feedbackConfig: { type: 'accept' } },
    ]
    if (showExact) {
      result.push({
        label: (
          <Text>
            Yes, and don&apos;t ask again for <Text bold>{payload.skill}</Text>{' '}
            in <Text bold>{originalCwd}</Text>
          </Text>
        ),
        value: 'yes-exact',
      })
    }
    if (showPrefix) {
      const spaceIndex = payload.skill.indexOf(' ')
      const commandPrefix = payload.skill.substring(0, spaceIndex)
      result.push({
        label: (
          <Text>
            Yes, and don&apos;t ask again for{' '}
            <Text bold>{commandPrefix + ':*'}</Text> commands in{' '}
            <Text bold>{originalCwd}</Text>
          </Text>
        ),
        value: 'yes-prefix',
      })
    }
    result.push({
      label: 'No',
      value: 'no',
      feedbackConfig: { type: 'reject' },
    })
    return result
  }, [payload.skill, showExact, showPrefix])

  const toolName = sanitizeToolNameForAnalytics(payload.toolName)
  const toolAnalyticsContext: ToolAnalyticsContext = {
    toolName,
    isMcp: payload.isMcp,
  }
  const handleSelect = (value: OptionValue, feedback?: string): void => {
    answer(toResult(value, payload, feedback))
  }
  const handleCancel = (): void => {
    answer({ behavior: 'deny' })
  }

  return (
    <PermissionDialog title={`Use skill "${payload.skill}"?`}>
      <Text>Claude may use instructions, code, or files from this Skill.</Text>
      {payload.skillDescription ? (
        <Box flexDirection="column" paddingX={2} paddingY={1}>
          <Text dimColor>{payload.skillDescription}</Text>
        </Box>
      ) : null}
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
