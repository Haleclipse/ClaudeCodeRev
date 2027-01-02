/**
 * The Bash permission dialog of the dialog channel (`permission_bash`).
 */
import { feature } from 'bun:bundle'
import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Select } from '../components/CustomSelect/select.js'
import { Byline } from '../components/design-system/Byline.js'
import { KeyboardShortcutHint } from '../components/design-system/KeyboardShortcutHint.js'
import { bashToolUseOptions } from '../components/permissions/BashPermissionRequest/bashToolUseOptions.js'
import { PermissionDialog } from '../components/permissions/PermissionDialog.js'
import {
  PermissionExplainerContent,
  usePermissionExplainerUI,
} from '../components/permissions/PermissionExplanation.js'
import { PermissionRuleExplanation } from '../components/permissions/PermissionRuleExplanation.js'
import { ShimmerChar } from '../components/Spinner/ShimmerChar.js'
import { useShimmerAnimation } from '../components/Spinner/useShimmerAnimation.js'
import { Box, Text } from '../ink.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../services/analytics/metadata.js'
import { useSetAppState } from '../state/appStoreContext.js'
import {
  getFirstWordPrefix,
  getSimpleCommandPrefix,
} from '../tools/BashTool/bashPermissions.js'
import { getDestructiveCommandWarning } from '../tools/BashTool/destructiveCommandWarning.js'
import { shouldUseSandbox } from '../tools/BashTool/shouldUseSandbox.js'
import { BASH_TOOL_NAME } from '../tools/BashTool/toolName.js'
import { getCompoundCommandPrefixesStatic } from '../utils/bash/prefix.js'
import {
  generateGenericDescription,
  isClassifierPermissionsEnabled,
} from '../utils/permissions/bashClassifier.js'
import { extractRules } from '../utils/permissions/PermissionUpdate.js'
import { SandboxManager } from '../utils/sandbox/sandbox-adapter.js'
import type {
  BashPermissionPayload,
  PermissionDialogResult,
} from './permissionPromptPayload.js'

const CHECKING_TEXT = 'Attempting to auto-approve…'

function ClassifierCheckingSubtitle(): React.ReactNode {
  const [ref, glimmerIndex] = useShimmerAnimation(
    'requesting',
    CHECKING_TEXT,
    false,
  )
  return (
    <Box ref={ref}>
      <Text>
        {[...CHECKING_TEXT].map((char, i) => (
          <ShimmerChar
            key={i}
            char={char}
            index={i}
            glimmerIndex={glimmerIndex}
            messageColor="inactive"
            shimmerColor="subtle"
          />
        ))}
      </Text>
    </Box>
  )
}

function toResult(
  value: string,
  payload: BashPermissionPayload,
  options: { feedback?: string; editablePrefix?: string } = {},
): PermissionDialogResult {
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
            rules: [{ toolName: BASH_TOOL_NAME, ruleContent: prefix }],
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
  return { behavior: 'allow', updatedInput: payload.input }
}

type Props = {
  payload: BashPermissionPayload
  answer: (result: PermissionDialogResult) => void
}

export function BashPermissionDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const setAppState = useSetAppState()
  const command = payload.command
  const decisionReason = payload.permissionResult.decisionReason
  const suggestions = payload.permissionResult.suggestions ?? []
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
  const description =
    typeof payload.input.description === 'string'
      ? payload.input.description
      : ''
  const [classifierDescription, setClassifierDescription] =
    useState(description)
  const [
    initialClassifierDescriptionEmpty,
    setInitialClassifierDescriptionEmpty,
  ] = useState(!description.trim())

  // Asynchronously generate a generic description for the classifier
  useEffect(() => {
    if (!isClassifierPermissionsEnabled()) return

    const abortController = new AbortController()
    generateGenericDescription(command, description, abortController.signal)
      .then(generic => {
        if (generic && !abortController.signal.aborted) {
          setClassifierDescription(generic)
          setInitialClassifierDescriptionEmpty(false)
        }
      })
      .catch(() => {})
    return () => abortController.abort()
  }, [command, description])

  // Compound commands take the rule the permission check suggested
  const isCompound = decisionReason?.type === 'subcommandResults'
  const [editablePrefix, setEditablePrefix] = useState<string | undefined>(
    () => {
      if (isCompound) {
        const bashRules = extractRules(suggestions).filter(
          rule => rule.toolName === BASH_TOOL_NAME && rule.ruleContent,
        )
        return bashRules.length === 1 ? bashRules[0]!.ruleContent : undefined
      }
      const two = getSimpleCommandPrefix(command)
      if (two) return `${two} *`
      const one = getFirstWordPrefix(command)
      if (one) return `${one} *`
      return command
    },
  )
  const hasUserEditedPrefix = useRef(false)
  const onEditablePrefixChange = useCallback((value: string) => {
    hasUserEditedPrefix.current = true
    setEditablePrefix(value)
  }, [])
  useEffect(() => {
    if (isCompound) return
    let cancelled = false
    getCompoundCommandPrefixesStatic(command, () => false)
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
  }, [command, isCompound])

  const { destructiveWarning, sandboxingEnabled, isSandboxed } = useMemo(() => {
    const destructiveWarning = getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_destructive_command_warning',
      false,
    )
      ? getDestructiveCommandWarning(command)
      : null
    const sandboxingEnabled = SandboxManager.isSandboxingEnabled()
    const isSandboxed = sandboxingEnabled && shouldUseSandbox(payload.input)
    return { destructiveWarning, sandboxingEnabled, isSandboxed }
  }, [command, payload.input])

  const options = useMemo(
    () =>
      bashToolUseOptions({
        suggestions,
        decisionReason,
        onRejectFeedbackChange: setRejectFeedback,
        onAcceptFeedbackChange: setAcceptFeedback,
        onClassifierDescriptionChange: setClassifierDescription,
        classifierDescription,
        initialClassifierDescriptionEmpty,
        existingAllowDescriptions: [...payload.existingAllowDescriptions],
        yesInputMode,
        noInputMode,
        editablePrefix,
        onEditablePrefixChange,
      }),
    [
      suggestions,
      decisionReason,
      classifierDescription,
      initialClassifierDescriptionEmpty,
      payload.existingAllowDescriptions,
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
          }),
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
          toResult('no', payload, { feedback: trimmedFeedback || undefined }),
        )
        return
      }
      if (value === 'yes-prefix-edited') {
        answer(toResult('yes-prefix-edited', payload, { editablePrefix }))
        return
      }
      answer(toResult(value, payload))
    },
    [
      answer,
      payload,
      acceptFeedback,
      rejectFeedback,
      editablePrefix,
      classifierDescription,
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

  const classifierSubtitle = useMemo(() => {
    if (!feature('BASH_CLASSIFIER')) return
    switch (payload.classifierState) {
      case 'pending':
        return <ClassifierCheckingSubtitle />
      case 'no-match':
      case 'error':
        return <Text dimColor>Requires manual approval</Text>
      case 'none':
        return
    }
  }, [payload.classifierState])

  return (
    <PermissionDialog
      title={
        sandboxingEnabled && !isSandboxed
          ? 'Bash command (unsandboxed)'
          : 'Bash command'
      }
      subtitle={classifierSubtitle}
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
