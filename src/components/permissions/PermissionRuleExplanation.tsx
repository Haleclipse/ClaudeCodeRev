import { feature } from 'bun:bundle'
import chalk from 'chalk'
import React from 'react'
import { Ansi, Box, Text } from '../../ink.js'
import { useAppState } from '../../state/appStoreContext.js'
import type { PermissionMode } from '../../utils/permissions/PermissionMode.js'
import type {
  PermissionDecision,
  PermissionDecisionReason,
} from '../../utils/permissions/PermissionResult.js'
import type { PermissionRule } from '../../utils/permissions/PermissionRule.js'
import { permissionRuleValueToString } from '../../utils/permissions/permissionRuleParser.js'
import type { Theme } from '../../utils/theme.js'
import ThemedText from '../design-system/ThemedText.js'

export type PermissionRuleExplanationProps = {
  permissionResult: PermissionDecision
  toolType: 'tool' | 'command' | 'edit' | 'read'
}

type DecisionReasonStrings = {
  reasonString: string
  configString?: string
  /** When set, reasonString is plain text rendered with this theme color instead of <Ansi>. */
  themeColor?: keyof Theme
}

// The file to edit for a hook, going by the source label of the hook
function getHookConfigFile(hookSource: string | undefined): string {
  if (hookSource?.startsWith('plugin')) return 'plugin hooks.json'
  if (hookSource?.startsWith('skill')) return 'SKILL.md'
  return 'settings.json'
}

// The ask rule behind a decision, looking into the subcommands that need approval
function findAskRule(
  reason: PermissionDecisionReason | undefined,
): PermissionRule | undefined {
  if (reason?.type === 'rule' && reason.rule.ruleBehavior === 'ask') {
    return reason.rule
  }
  if (reason?.type === 'subcommandResults') {
    for (const result of reason.reasons.values()) {
      if (result.behavior === 'ask') {
        const rule = findAskRule(result.decisionReason)
        if (rule) return rule
      }
    }
  }
  return undefined
}

function stringsForDecisionReason(
  reason: PermissionDecisionReason | undefined,
  toolType: 'tool' | 'command' | 'edit' | 'read',
  mode: PermissionMode,
): DecisionReasonStrings | null {
  if (!reason) {
    return null
  }
  if (
    (feature('BASH_CLASSIFIER') || feature('TRANSCRIPT_CLASSIFIER')) &&
    reason.type === 'classifier'
  ) {
    if (reason.classifier === 'auto-mode') {
      return {
        reasonString: `Auto mode classifier requires confirmation for this ${toolType}.\n${reason.reason}`,
        configString: undefined,
        themeColor: 'error',
      }
    }
    return {
      reasonString: `Classifier ${chalk.bold(reason.classifier)} requires confirmation for this ${toolType}.\n${reason.reason}`,
      configString: undefined,
    }
  }
  if (reason.type === 'subcommandResults') {
    const askRule = findAskRule(reason)
    if (askRule) {
      return stringsForDecisionReason(
        { type: 'rule', rule: askRule },
        toolType,
        mode,
      )
    }
  }
  switch (reason.type) {
    case 'rule': {
      const ruleString = chalk.bold(
        permissionRuleValueToString(reason.rule.ruleValue),
      )
      if (
        mode === 'auto' &&
        reason.rule.ruleBehavior === 'ask' &&
        reason.rule.source !== 'policySettings'
      ) {
        return {
          reasonString: `Ask rule ${ruleString} overrides auto mode for this ${toolType}.`,
          configString: '/permissions to let auto mode decide',
        }
      }
      return {
        reasonString: `Permission rule ${ruleString} requires confirmation for this ${toolType}.`,
        configString:
          reason.rule.source === 'policySettings'
            ? undefined
            : '/permissions to update rules',
      }
    }
    case 'hook': {
      const hookReasonString = reason.reason ? `:\n${reason.reason}` : '.'
      const sourceLabel = reason.hookSource
        ? ` ${chalk.dim(`[${reason.hookSource}]`)}`
        : ''
      return {
        reasonString: `Hook ${chalk.bold(reason.hookName)} requires confirmation for this ${toolType}${hookReasonString}${sourceLabel}`,
        configString: `${getHookConfigFile(reason.hookSource)} to update hooks`,
      }
    }
    case 'safetyCheck':
    case 'other':
      return {
        reasonString: reason.reason,
        configString: undefined,
      }
    case 'workingDir':
      return {
        reasonString: reason.reason,
        configString: '/permissions to update rules',
      }
    default:
      return null
  }
}

export function PermissionRuleExplanation({
  permissionResult,
  toolType,
}: PermissionRuleExplanationProps): React.ReactNode {
  const permissionMode = useAppState(s => s.toolPermissionContext.mode)
  const strings = stringsForDecisionReason(
    permissionResult?.decisionReason,
    toolType,
    permissionMode,
  )
  if (!strings) {
    return null
  }

  const themeColor =
    strings.themeColor ??
    (permissionResult?.decisionReason?.type === 'hook' &&
    permissionMode === 'auto'
      ? 'warning'
      : undefined)

  return (
    <Box marginBottom={1} flexDirection="column">
      {themeColor ? (
        <ThemedText color={themeColor}>{strings.reasonString}</ThemedText>
      ) : (
        <Text>
          <Ansi>{strings.reasonString}</Ansi>
        </Text>
      )}
      {strings.configString && <Text dimColor>{strings.configString}</Text>}
    </Box>
  )
}
