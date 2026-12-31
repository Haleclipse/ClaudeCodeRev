/**
 * The file permission dialog of the dialog channel (`permission_file`), for
 * the file tools and sed in-place edits; its content matches
 * FilePermissionDialog.
 */
import { relative } from 'path'
import * as React from 'react'
import { useState } from 'react'
import { Select } from '../components/CustomSelect/select.js'
import { Byline } from '../components/design-system/Byline.js'
import { KeyboardShortcutHint } from '../components/design-system/KeyboardShortcutHint.js'
import {
  getFilePermissionOptions,
  type PermissionOption,
  type PermissionOptionWithLabel,
} from '../components/permissions/FilePermissionDialog/permissionOptions.js'
import { PermissionDialog } from '../components/permissions/PermissionDialog.js'
import { Box, Text } from '../ink.js'
import { useKeybindings } from '../keybindings/useKeybinding.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../services/analytics/metadata.js'
import { useAppState } from '../state/appStoreContext.js'
import type { ToolPermissionContext } from '../Tool.js'
import {
  CLAUDE_FOLDER_PERMISSION_PATTERN,
  FILE_EDIT_TOOL_NAME,
  GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN,
} from '../tools/FileEditTool/constants.js'
import { getCwd } from '../utils/cwd.js'
import { isSupportedVSCodeTerminal } from '../utils/ide.js'
import { generateSuggestions } from '../utils/permissions/filesystem.js'
import type { FilePermissionPayload } from './filePermissionPayload.js'
import type { PermissionDialogResult } from './permissionPromptPayload.js'

function toResult(
  option: PermissionOption,
  payload: FilePermissionPayload,
  toolPermissionContext: ToolPermissionContext,
  feedback: string | undefined,
): PermissionDialogResult {
  switch (option.type) {
    case 'accept-once':
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        ...(feedback && { feedback }),
      }
    case 'accept-session': {
      if (
        option.scope === 'claude-folder' ||
        option.scope === 'global-claude-folder'
      ) {
        const pattern =
          option.scope === 'global-claude-folder'
            ? GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN
            : CLAUDE_FOLDER_PERMISSION_PATTERN
        return {
          behavior: 'allow',
          updatedInput: payload.input,
          permissionUpdates: [
            {
              type: 'addRules',
              rules: [{ toolName: FILE_EDIT_TOOL_NAME, ruleContent: pattern }],
              behavior: 'allow',
              destination: 'session',
            },
          ],
        }
      }
      return {
        behavior: 'allow',
        updatedInput: payload.input,
        permissionUpdates: generateSuggestions(
          payload.filePath,
          payload.operationType,
          toolPermissionContext,
        ),
      }
    }
    case 'reject':
      return { behavior: 'deny', ...(feedback && { feedback }) }
  }
}

type Props = {
  payload: FilePermissionPayload
  answer: (result: PermissionDialogResult) => void
}

export function FileAccessPermissionDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const toolPermissionContext = useAppState(s => s.toolPermissionContext)
  const [acceptFeedback, setAcceptFeedback] = useState('')
  const [rejectFeedback, setRejectFeedback] = useState('')
  const [focusedOption, setFocusedOption] = useState('yes')
  const [yesInputMode, setYesInputMode] = useState(false)
  const [noInputMode, setNoInputMode] = useState(false)
  const [yesFeedbackModeEntered, setYesFeedbackModeEntered] = useState(false)
  const [noFeedbackModeEntered, setNoFeedbackModeEntered] = useState(false)
  const toolName: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS =
    sanitizeToolNameForAnalytics(payload.toolName)
  const analyticsProps = { toolName, isMcp: payload.isMcp }
  const options = getFilePermissionOptions({
    filePath: payload.filePath,
    toolPermissionContext,
    operationType: payload.operationType,
    onRejectFeedbackChange: setRejectFeedback,
    onAcceptFeedbackChange: setAcceptFeedback,
    yesInputMode,
    noInputMode,
  })

  const submitOption = (option: PermissionOption, feedback?: string): void => {
    if (option.type === 'reject') {
      logEvent('tengu_reject_submitted', {
        ...analyticsProps,
        has_instructions: !!feedback,
        instructions_length: feedback?.length ?? 0,
        entered_feedback_mode: noFeedbackModeEntered,
      })
    } else if (option.type === 'accept-once') {
      logEvent('tengu_accept_submitted', {
        ...analyticsProps,
        has_instructions: !!feedback,
        instructions_length: feedback?.length ?? 0,
        entered_feedback_mode: yesFeedbackModeEntered,
      })
    }
    answer(toResult(option, payload, toolPermissionContext, feedback))
  }

  const handleCycleMode = (): void => {
    const sessionOption = options.find(
      option => option.option.type === 'accept-session',
    )
    if (sessionOption) submitOption(sessionOption.option)
  }
  useKeybindings(
    { 'confirm:cycleMode': handleCycleMode },
    { context: 'Confirmation' },
  )

  const handleFocus = (value: string): void => {
    if (value !== 'yes' && yesInputMode && !acceptFeedback.trim()) {
      setYesInputMode(false)
    }
    if (value !== 'no' && noInputMode && !rejectFeedback.trim()) {
      setNoInputMode(false)
    }
    setFocusedOption(value)
  }

  const handleInputModeToggle = (value: string): void => {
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
  }

  const symlinkWarning = payload.symlinkTarget ? (
    <Box paddingX={1} marginBottom={1}>
      <Text color="warning">
        {relative(getCwd(), payload.symlinkTarget).startsWith('..')
          ? `This will modify ${payload.symlinkTarget} (outside working directory) via a symlink`
          : `Symlink target: ${payload.symlinkTarget}`}
      </Text>
    </Box>
  ) : null

  const handleSelection = (value: string): void => {
    const selected = options.find(option => option.value === value)
    if (!selected) return
    if (selected.option.type === 'reject') {
      const trimmedFeedback = rejectFeedback.trim()
      submitOption(selected.option, trimmedFeedback || undefined)
      return
    }
    if (selected.option.type === 'accept-once') {
      const trimmedFeedback = acceptFeedback.trim()
      submitOption(selected.option, trimmedFeedback || undefined)
      return
    }
    submitOption(selected.option)
  }
  const handleCancel = (): void => {
    submitOption({ type: 'reject' })
  }

  // The diff is open in the IDE: saving it there answers, as do these options
  if (payload.showingDiffInIDE) {
    const ideLabel = payload.ideName ?? 'IDE'
    return (
      <>
        <PermissionDialog
          title={`Opened changes in ${ideLabel} ⧉`}
          subtitle={payload.subtitle}
          innerPaddingX={0}
          workerBadge={payload.workerBadge}
        >
          {symlinkWarning}
          {isSupportedVSCodeTerminal() && (
            <Box paddingX={1} marginBottom={1}>
              <Text dimColor>Save file to continue…</Text>
            </Box>
          )}
          <Box flexDirection="column" paddingX={1}>
            {typeof payload.question === 'string' ? (
              <Text>{payload.question}</Text>
            ) : (
              payload.question
            )}
            <Select
              options={options as PermissionOptionWithLabel[]}
              inlineDescriptions
              onChange={handleSelection}
              onCancel={handleCancel}
              onFocus={handleFocus}
              onInputModeToggle={handleInputModeToggle}
            />
          </Box>
        </PermissionDialog>
        <Box paddingX={1} marginTop={1}>
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint chord="escape" action="cancel" />
              {((focusedOption === 'yes' && !yesInputMode) ||
                (focusedOption === 'no' && !noInputMode)) && (
                <KeyboardShortcutHint chord="tab" action="amend" />
              )}
            </Byline>
          </Text>
        </Box>
      </>
    )
  }

  return (
    <>
      <PermissionDialog
        title={payload.title}
        subtitle={payload.subtitle}
        innerPaddingX={0}
        workerBadge={payload.workerBadge}
      >
        {symlinkWarning}
        {payload.content}
        <Box flexDirection="column" paddingX={1}>
          {typeof payload.question === 'string' ? (
            <Text>{payload.question}</Text>
          ) : (
            payload.question
          )}
          <Select
            options={options as PermissionOptionWithLabel[]}
            inlineDescriptions
            onChange={handleSelection}
            onCancel={handleCancel}
            onFocus={handleFocus}
            onInputModeToggle={handleInputModeToggle}
          />
        </Box>
      </PermissionDialog>
      <Box paddingX={1} marginTop={1}>
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint chord="escape" action="cancel" />
            {((focusedOption === 'yes' && !yesInputMode) ||
              (focusedOption === 'no' && !noInputMode)) && (
              <KeyboardShortcutHint chord="tab" action="amend" />
            )}
          </Byline>
        </Text>
      </Box>
    </>
  )
}
