/**
 * The PowerShell permission dialog of the dialog channel
 * (`permission_powershell`).
 */
import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Select } from '../components/CustomSelect/select.js'
import { Byline } from '../components/design-system/Byline.js'
import { KeyboardShortcutHint } from '../components/design-system/KeyboardShortcutHint.js'
import { PermissionDialog } from '../components/permissions/PermissionDialog.js'
import {
  PermissionExplainerContent,
  usePermissionExplainerUI,
} from '../components/permissions/PermissionExplanation.js'
import { PermissionRuleExplanation } from '../components/permissions/PermissionRuleExplanation.js'
import { powershellToolUseOptions } from '../components/permissions/PowerShellPermissionRequest/powershellToolUseOptions.js'
import { Box, Text } from '../ink.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../services/analytics/metadata.js'
import { useSetAppState } from '../state/appStoreContext.js'
import { getDestructiveCommandWarning } from '../tools/PowerShellTool/destructiveCommandWarning.js'
import { isAllowlistedCommand } from '../tools/PowerShellTool/readOnlyValidation.js'
import { POWERSHELL_TOOL_NAME } from '../tools/PowerShellTool/toolName.js'
import { getCompoundCommandPrefixesStatic } from '../utils/powershell/staticPrefix.js'
import type {
  PermissionDialogResult,
  PowerShellPermissionPayload,
} from './permissionPromptPayload.js'

function toResult(
  value: string,
  payload: PowerShellPermissionPayload,
  options: { feedback?: string; editablePrefix?: string } = {},
): PermissionDialogResult | undefined {
  switch (value) {
    case 'yes':
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        ...(options.feedback && { feedback: options.feedback }),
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
    case 'yes-prefix-edited': {
      const prefix = (options.editablePrefix ?? '').trim()
      if (!prefix) return { behavior: 'allow', updatedInput: payload.input }
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        permissionUpdates: [
          {
            type: 'addRules',
            rules: [{ toolName: POWERSHELL_TOOL_NAME, ruleContent: prefix }],
            behavior: 'allow',
            destination: 'localSettings',
          },
        ],
      }
    }
    case 'no':
      return {
        behavior: 'deny',
        ...(options.feedback && { feedback: options.feedback }),
      }
  }
}

type Props = {
  payload: PowerShellPermissionPayload
  answer: (result: PermissionDialogResult) => void
}

export function PowerShellPermissionDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const setAppState = useSetAppState()
  const command = payload.command
  const explainer = usePermissionExplainerUI({
    toolName: payload.toolName,
    toolInput: payload.input,
    toolDescription: payload.description,
  })
  const [acceptFeedback, setAcceptFeedback] = useState('')
  const [rejectFeedback, setRejectFeedback] = useState('')
  const [yesInputMode, setYesInputMode] = useState(false)
  const [noInputMode, setNoInputMode] = useState(false)
  const [focusedOption, setFocusedOption] = useState('yes')
  const [yesFeedbackModeEntered, setYesFeedbackModeEntered] = useState(false)
  const [noFeedbackModeEntered, setNoFeedbackModeEntered] = useState(false)

  const [editablePrefix, setEditablePrefix] = useState<string | undefined>(
    command.includes('\n') ? undefined : command,
  )
  const hasUserEditedPrefix = useRef(false)
  useEffect(() => {
    let cancelled = false
    getCompoundCommandPrefixesStatic(command, element =>
      isAllowlistedCommand(element, element.text),
    )
      .then(prefixes => {
        if (cancelled || hasUserEditedPrefix.current) return
        if (prefixes.length > 0) {
          setEditablePrefix(`${prefixes[0]} *`)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [command])

  const onEditablePrefixChange = useCallback((value: string) => {
    hasUserEditedPrefix.current = true
    setEditablePrefix(value)
  }, [])
  const destructiveWarning = useMemo(() => {
    if (
      !getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_destructive_command_warning',
        false,
      )
    ) {
      return null
    }
    return getDestructiveCommandWarning(command)
  }, [command])

  const suggestions = payload.permissionResult.suggestions
  const options = useMemo(
    () =>
      powershellToolUseOptions({
        suggestions,
        onRejectFeedbackChange: setRejectFeedback,
        onAcceptFeedbackChange: setAcceptFeedback,
        yesInputMode,
        noInputMode,
        editablePrefix,
        onEditablePrefixChange,
      }),
    [
      suggestions,
      yesInputMode,
      noInputMode,
      editablePrefix,
      onEditablePrefixChange,
    ],
  )
  const toolName = useMemo(
    () => sanitizeToolNameForAnalytics(payload.toolName),
    [payload.toolName],
  )

  const handleSelect = useCallback(
    (value: string) => {
      const optionIndex: Record<string, number> = {
        yes: 1,
        'yes-apply-suggestions': 2,
        'yes-prefix-edited': 2,
        no: 3,
      }
      logEvent('tengu_permission_request_option_selected', {
        option_index: optionIndex[value],
      })
      if (value === 'yes') {
        const trimmedFeedback = acceptFeedback.trim()
        logEvent('tengu_accept_submitted', {
          toolName:
            toolName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          isMcp: payload.isMcp,
          has_instructions: !!trimmedFeedback,
          instructions_length: trimmedFeedback.length,
          entered_feedback_mode: yesFeedbackModeEntered,
        })
        answer(
          toResult('yes', payload, {
            feedback: trimmedFeedback || undefined,
          })!,
        )
        return
      }
      if (value === 'no') {
        const trimmedFeedback = rejectFeedback.trim()
        logEvent('tengu_reject_submitted', {
          toolName:
            toolName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          isMcp: payload.isMcp,
          has_instructions: !!trimmedFeedback,
          instructions_length: trimmedFeedback.length,
          entered_feedback_mode: noFeedbackModeEntered,
        })
        answer(
          toResult('no', payload, { feedback: trimmedFeedback || undefined })!,
        )
        return
      }
      if (value === 'yes-prefix-edited') {
        answer(toResult('yes-prefix-edited', payload, { editablePrefix })!)
        return
      }
      answer(toResult(value, payload)!)
    },
    [
      answer,
      payload,
      acceptFeedback,
      rejectFeedback,
      editablePrefix,
      toolName,
      yesFeedbackModeEntered,
      noFeedbackModeEntered,
    ],
  )

  const handleCancel = useCallback(() => {
    logEvent('tengu_permission_request_escape', {})
    setAppState(prev => ({
      ...prev,
      attribution: {
        ...prev.attribution,
        escapeCount: prev.attribution.escapeCount + 1,
      },
    }))
    answer({ behavior: 'deny' })
  }, [answer, setAppState])

  const handleInputModeToggle = useCallback(
    (value: string) => {
      const analyticsProps = {
        toolName:
          toolName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isMcp: payload.isMcp,
      }
      if (value === 'yes') {
        if (yesInputMode) {
          setYesInputMode(false)
          logEvent('tengu_accept_feedback_mode_collapsed', analyticsProps)
        } else {
          setYesInputMode(true)
          setYesFeedbackModeEntered(true)
          logEvent('tengu_accept_feedback_mode_entered', analyticsProps)
        }
      } else if (value === 'no') {
        if (noInputMode) {
          setNoInputMode(false)
          logEvent('tengu_reject_feedback_mode_collapsed', analyticsProps)
        } else {
          setNoInputMode(true)
          setNoFeedbackModeEntered(true)
          logEvent('tengu_reject_feedback_mode_entered', analyticsProps)
        }
      }
    },
    [yesInputMode, noInputMode, payload.isMcp, toolName],
  )

  const handleFocus = useCallback(
    (value: string) => {
      if (value !== 'yes' && yesInputMode && !acceptFeedback.trim()) {
        setYesInputMode(false)
      }
      if (value !== 'no' && noInputMode && !rejectFeedback.trim()) {
        setNoInputMode(false)
      }
      setFocusedOption(value)
    },
    [yesInputMode, noInputMode, acceptFeedback, rejectFeedback],
  )

  return (
    <PermissionDialog
      title="PowerShell command"
      workerBadge={payload.workerBadge}
    >
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text dimColor={explainer.visible}>
          {payload.renderedToolUseMessage}
        </Text>
        {!explainer.visible && <Text dimColor>{payload.description}</Text>}
        <PermissionExplainerContent
          visible={explainer.visible}
          promise={explainer.promise}
        />
      </Box>
      <Box flexDirection="column">
        <PermissionRuleExplanation
          permissionResult={payload.permissionResult}
          toolType="command"
        />
        {destructiveWarning && (
          <Box marginBottom={1}>
            <Text color="warning">{destructiveWarning}</Text>
          </Box>
        )}
        <Text>Do you want to proceed?</Text>
        <Select
          options={options}
          inlineDescriptions
          onChange={handleSelect}
          onCancel={handleCancel}
          onFocus={handleFocus}
          onInputModeToggle={handleInputModeToggle}
        />
      </Box>
      <Box justifyContent="space-between" marginTop={1}>
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint chord="escape" action="cancel" />
            {((focusedOption === 'yes' && !yesInputMode) ||
              (focusedOption === 'no' && !noInputMode)) && (
              <KeyboardShortcutHint chord="tab" action="amend" />
            )}
            {explainer.enabled && (
              <KeyboardShortcutHint
                chord={explainer.chord}
                action={explainer.visible ? 'hide' : 'explain'}
              />
            )}
          </Byline>
        </Text>
      </Box>
    </PermissionDialog>
  )
}
