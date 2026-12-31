/**
 * The plan approval dialog of the dialog channel
 * (`permission_exit_plan_mode_v2`), shown in the modal slot; its content
 * matches ExitPlanModePermissionRequest.
 */
import { feature } from 'bun:bundle'
import type { ImageBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { UUID } from 'crypto'
import * as React from 'react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  getSdkBetas,
  getSessionId,
  isSessionPersistenceDisabled,
  setHasExitedPlanMode,
  setNeedsAutoModeExitAttachment,
  setNeedsPlanModeExitAttachment,
} from '../bootstrap/state.js'
import { generateSessionName } from '../commands/rename/generateSessionName.js'
import { launchUltraplan } from '../commands/ultraplan.js'
import { type OptionWithDescription, Select } from '../components/CustomSelect/index.js'
import { DashedBox } from '../components/design-system/DashedBox.js'
import { StatusIcon } from '../components/design-system/StatusIcon.js'
import { Markdown } from '../components/Markdown.js'
import { PermissionDialog } from '../components/permissions/PermissionDialog.js'
import { PermissionRuleExplanation } from '../components/permissions/PermissionRuleExplanation.js'
import {
  useModalClaimScrollBox,
  useModalOrTerminalSize,
  useModalScrollRef,
} from '../context/modalContext.js'
import { useNotifications } from '../context/notifications.js'
import { useMainLoopModel } from '../hooks/useMainLoopModel.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import type { DOMElement } from '../ink/dom.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import ScrollBox from '../ink/components/ScrollBox.js'
import { Box, measureElement, Text, useTimeout } from '../ink.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { isPolicyAllowed } from '../services/policyLimits/index.js'
import {
  useAppState,
  useAppStateStore,
  useSetAppState,
} from '../state/appStoreContext.js'
import type { AppState } from '../state/AppStateStore.js'
import { AGENT_TOOL_NAME } from '../tools/AgentTool/constants.js'
import type { AllowedPrompt } from '../tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { TEAM_CREATE_TOOL_NAME } from '../tools/TeamCreateTool/constants.js'
import { isAgentSwarmsEnabled } from '../utils/agentSwarmsEnabled.js'
import type { PastedContent } from '../utils/config.js'
import {
  calculateContextPercentages,
  getContextWindowForModel,
} from '../utils/context.js'
import { getExternalEditor } from '../utils/editor.js'
import { getDisplayPath } from '../utils/file.js'
import { toIDEDisplayName } from '../utils/ide.js'
import type { ImageDimensions } from '../utils/imageResizer.js'
import { maybeResizeAndDownsampleImageBlock } from '../utils/imageResizer.js'
import { cacheImagePath, storeImageAndRecord } from '../utils/imageStore.js'
import { logError } from '../utils/log.js'
import { enqueuePendingNotification } from '../utils/messageQueueManager.js'
import { createUserMessage } from '../utils/messages.js'
import { getImageLimits } from '../utils/model/imageLimits.js'
import {
  getMainLoopModel,
  getRuntimeMainLoopModel,
} from '../utils/model/model.js'
import {
  createPromptRuleContent,
  isClassifierPermissionsEnabled,
  PROMPT_PREFIX,
} from '../utils/permissions/bashClassifier.js'
import { isAutoModeOptInDismissed } from '../utils/permissions/getNextPermissionMode.js'
import {
  type PermissionMode,
  toExternalPermissionMode,
} from '../utils/permissions/PermissionMode.js'
import type { PermissionUpdate } from '../utils/permissions/PermissionUpdateSchema.js'
import {
  isAutoModeGateEnabled,
  restoreDangerousPermissions,
  stripDangerousPermissionsForAutoMode,
} from '../utils/permissions/permissionSetup.js'
import { isPlanModeInterviewPhaseEnabled } from '../utils/planModeV2.js'
import {
  editFileInEditor,
  editPromptInEditor,
} from '../utils/promptEditor.js'
import { getTranscriptPath } from '../utils/sessionPaths.js'
import {
  getCurrentSessionTitle,
  saveAgentName,
  saveAiGeneratedTitle,
} from '../utils/sessionStorage.js'
import { logPermissionModeChanged } from '../utils/telemetry/events.js'
import { isUltraplanEnabled } from '../utils/ultraplan/config.js'
import type {
  ExitPlanModePermissionPayload,
  PermissionDialogResult,
} from './permissionPromptPayload.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const autoModeStateModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('../utils/permissions/autoModeState.js') as typeof import('../utils/permissions/autoModeState.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

// The feedback of the deny answer that hands the plan to Ultraplan
const ULTRAPLAN_REFINE_FEEDBACK =
  "I'm sending this plan to Ultraplan to be refined remotely. Let me know it's been handed off and that a web link will appear here in a moment — I can use that to edit and iterate on the plan in the browser once the plan has been generated. I can continue to work here in the meantime; Claude Code will notify me when the cloud plan is ready for review, and I have the option to teleport the plan back here for implementation post-approval."

export type ResponseValue =
  | 'yes-bypass-permissions'
  | 'yes-accept-edits'
  | 'yes-accept-edits-keep-context'
  | 'yes-default-keep-context'
  | 'yes-resume-auto-mode'
  | 'yes-auto-clear-context'
  | 'ultraplan'
  | 'no'

/**
 * Build permission updates for plan approval, including prompt-based rules if provided.
 * Prompt-based rules are only added when classifier permissions are enabled (Ant-only).
 */
export function buildPermissionUpdates(
  mode: PermissionMode,
  allowedPrompts?: AllowedPrompt[],
): PermissionUpdate[] {
  const updates: PermissionUpdate[] = [
    {
      type: 'setMode',
      mode: toExternalPermissionMode(mode),
      destination: 'session',
    },
  ]

  // Add prompt-based permission rules if provided (Ant-only feature)
  if (
    isClassifierPermissionsEnabled() &&
    allowedPrompts &&
    allowedPrompts.length > 0
  ) {
    updates.push({
      type: 'addRules',
      rules: allowedPrompts.map(p => ({
        toolName: p.tool,
        ruleContent: createPromptRuleContent(p.prompt),
      })),
      behavior: 'allow',
      destination: 'session',
    })
  }

  return updates
}

/**
 * Auto-name the session from the plan content when the user accepts a plan,
 * if they haven't already named it via /rename or --name. Fire-and-forget.
 * Mirrors /rename: kebab-case name, updates the prompt-border badge.
 */
export function autoNameSessionFromPlan(
  plan: string,
  setAppState: (updater: (prev: AppState) => AppState) => void,
  isClearContext: boolean,
): void {
  if (isSessionPersistenceDisabled()) {
    return
  }
  // On clear-context, the current session is about to be abandoned — its
  // title is irrelevant.
  if (!isClearContext && getCurrentSessionTitle(getSessionId())) return
  void generateSessionName(
    // generateSessionName tail-slices to the last 1000 chars (correct for
    // conversations, where recency matters). Plans front-load the goal and
    // end with testing steps — head-slice so Haiku sees the summary.
    [createUserMessage({ content: plan.slice(0, 1000) })],
    new AbortController().signal,
  )
    .then(async name => {
      // On clear-context acceptance, regenerateSessionId() has run by now —
      // this intentionally names the NEW execution session. Do not "fix" by
      // capturing sessionId once; that would name the abandoned planning session.
      if (!name || getCurrentSessionTitle(getSessionId())) return
      const sessionId = getSessionId() as UUID
      const fullPath = getTranscriptPath()
      saveAiGeneratedTitle(sessionId, name)
      await saveAgentName(sessionId, name, fullPath, 'auto')
      setAppState(prev => {
        if (prev.standaloneAgentContext?.name === name) return prev
        return {
          ...prev,
          standaloneAgentContext: { ...prev.standaloneAgentContext, name },
        }
      })
    })
    .catch(logError)
}

/** @internal Exported for testing. */
export function buildPlanApprovalOptions({
  showClearContext,
  showUltraplan,
  usedPercent,
  isAutoModeAvailable,
  isBypassPermissionsModeAvailable,
  onFeedbackChange,
}: {
  showClearContext: boolean
  showUltraplan: boolean
  usedPercent: number | null
  isAutoModeAvailable: boolean | undefined
  isBypassPermissionsModeAvailable: boolean | undefined
  onFeedbackChange: (v: string) => void
}): OptionWithDescription<ResponseValue>[] {
  const options: OptionWithDescription<ResponseValue>[] = []
  const usedLabel = usedPercent !== null ? ` (${usedPercent}% used)` : ''

  if (showClearContext) {
    if (isBypassPermissionsModeAvailable) {
      options.push({
        label: `Yes, clear context${usedLabel} and bypass permissions`,
        value: 'yes-bypass-permissions',
      })
    } else if (feature('TRANSCRIPT_CLASSIFIER') && isAutoModeAvailable) {
      options.push({
        label: `Yes, clear context${usedLabel} and use auto mode`,
        value: 'yes-auto-clear-context',
      })
    } else {
      options.push({
        label: `Yes, clear context${usedLabel} and auto-accept edits`,
        value: 'yes-accept-edits',
      })
    }
  }

  // Slot 2: keep-context with elevated mode (same priority: bypass > auto > edits).
  if (isBypassPermissionsModeAvailable) {
    options.push({
      label: 'Yes, and bypass permissions',
      value: 'yes-accept-edits-keep-context',
    })
  } else if (feature('TRANSCRIPT_CLASSIFIER') && isAutoModeAvailable) {
    options.push({
      label: 'Yes, and use auto mode',
      value: 'yes-resume-auto-mode',
    })
  } else {
    options.push({
      label: 'Yes, auto-accept edits',
      value: 'yes-accept-edits-keep-context',
    })
  }

  options.push({
    label: 'Yes, manually approve edits',
    value: 'yes-default-keep-context',
  })

  if (showUltraplan) {
    options.push({
      label: 'No, refine with Ultraplan on Claude Code on the web',
      value: 'ultraplan',
    })
  }

  options.push({
    type: 'input',
    label: 'No, keep planning',
    value: 'no',
    placeholder: 'Tell Claude what to change',
    description: 'shift+tab to approve with this feedback',
    onChange: onFeedbackChange,
  })

  return options
}

// The context use of the reply that asked, shown on the clear context options
function getContextUsedPercent(
  usage: ExitPlanModePermissionPayload['usage'],
  permissionMode: PermissionMode,
): number | null {
  if (!usage) return null
  const runtimeModel = getRuntimeMainLoopModel({
    permissionMode,
    mainLoopModel: getMainLoopModel(),
    exceeds200kTokens: false,
  })
  const contextWindowSize = getContextWindowForModel(
    runtimeModel,
    getSdkBetas(),
  )
  const { used } = calculateContextPercentages(
    {
      input_tokens: usage.input_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
    },
    contextWindowSize,
  )
  return used
}

/**
 * The dialog answer of a plan approval choice, or null when the choice does not
 * answer yet. The clear context options only deny: the initial message they
 * set starts the new context.
 */
function toResult(
  value: ResponseValue,
  context: {
    currentPlan: string
    planEditedLocally: boolean
    allowedPrompts: AllowedPrompt[] | undefined
    acceptFeedback: string | undefined
    isBypassPermissionsModeAvailable: boolean | undefined
    trimmedFeedback: string
    hasImages: boolean
    imageBlocks: ImageBlockParam[] | undefined
    showClearContext: boolean
  },
): PermissionDialogResult | null {
  const {
    currentPlan,
    planEditedLocally,
    allowedPrompts,
    acceptFeedback,
    isBypassPermissionsModeAvailable,
    trimmedFeedback,
    hasImages,
    imageBlocks,
    showClearContext,
  } = context
  const updatedInput: Record<string, unknown> = planEditedLocally
    ? { plan: currentPlan }
    : {}
  if (value === 'ultraplan') {
    return { behavior: 'deny', feedback: ULTRAPLAN_REFINE_FEEDBACK }
  }
  const isClearContextOption =
    showClearContext &&
    (value === 'yes-bypass-permissions' ||
      value === 'yes-accept-edits' ||
      value === 'yes-auto-clear-context')
  if (isClearContextOption) {
    return { behavior: 'deny' }
  }
  const isResumeAutoChoice = feature('TRANSCRIPT_CLASSIFIER')
    ? value === 'yes-resume-auto-mode' && isAutoModeGateEnabled()
    : false
  if (isResumeAutoChoice) {
    return {
      behavior: 'allow',
      updatedInput,
      permissionUpdates: [],
      feedback: acceptFeedback,
    }
  }
  const keepContextMode: PermissionMode | undefined =
    value === 'yes-accept-edits-keep-context'
      ? isBypassPermissionsModeAvailable
        ? 'bypassPermissions'
        : 'acceptEdits'
      : value === 'yes-default-keep-context'
        ? 'default'
        : value === 'yes-resume-auto-mode'
          ? 'default'
          : undefined
  if (keepContextMode !== undefined) {
    return {
      behavior: 'allow',
      updatedInput,
      permissionUpdates: buildPermissionUpdates(keepContextMode, allowedPrompts),
      feedback: acceptFeedback,
    }
  }
  if (value === 'no') {
    if (!trimmedFeedback && !hasImages) return null
    return {
      behavior: 'deny',
      feedback:
        trimmedFeedback || (hasImages ? '(See attached image)' : undefined),
      contentBlocks:
        imageBlocks && imageBlocks.length > 0 ? imageBlocks : undefined,
    }
  }
  return null
}

type Props = {
  payload: ExitPlanModePermissionPayload
  answer: (result: PermissionDialogResult) => void
}

export function ConfirmExitPlanModeDialog({
  payload,
  answer,
}: Props): React.ReactNode {
  const toolPermissionContext = useAppState(s => s.toolPermissionContext)
  const setAppState = useSetAppState()
  const store = useAppStateStore()
  const { addNotification } = useNotifications()
  // Feedback text from the 'No' option's input, sent as acceptFeedback when the
  // user approves
  const [planFeedback, setPlanFeedback] = useState('')
  const [pastedContents, setPastedContents] = useState<
    Record<number, PastedContent>
  >({})
  const nextPasteIdRef = useRef(0)

  const showClearContext =
    useAppState(s => s.settings.showClearContextOnPlanAccept) ?? false
  const ultraplanSessionUrl = useAppState(s => s.ultraplanSessionUrl)
  const ultraplanLaunching = useAppState(s => s.ultraplanLaunching)
  // Pasted images are resized to the main loop model's limits
  const mainLoopModel = useMainLoopModel()
  // Hide the Ultraplan button while a session is active or launching —
  // selecting it would dismiss the dialog and reject locally before
  // launchUltraplan can notice the session exists and return "already polling".
  // feature() must sit directly in an if/ternary (bun:bundle DCE constraint).
  const showUltraplan = feature('ULTRAPLAN')
    ? isUltraplanEnabled() &&
      isPolicyAllowed('allow_remote_sessions') &&
      !ultraplanSessionUrl &&
      !ultraplanLaunching
    : false
  const { mode, isAutoModeAvailable, isBypassPermissionsModeAvailable } =
    toolPermissionContext
  const { plan, planFilePath, allowedPrompts, usage } = payload
  const [currentPlan, setCurrentPlan] = useState(() =>
    plan && plan.length > 0
      ? plan
      : 'No plan found. Please write your plan to the plan file first.',
  )
  const isEmpty = !plan || plan.trim() === ''
  const options = useMemo(
    () =>
      buildPlanApprovalOptions({
        showClearContext,
        showUltraplan,
        usedPercent: showClearContext
          ? getContextUsedPercent(usage, mode)
          : null,
        isAutoModeAvailable:
          isAutoModeAvailable && !isAutoModeOptInDismissed(),
        isBypassPermissionsModeAvailable,
        onFeedbackChange: setPlanFeedback,
      }),
    [
      showClearContext,
      showUltraplan,
      usage,
      mode,
      isAutoModeAvailable,
      isBypassPermissionsModeAvailable,
    ],
  )
  const [showSaveMessage, setShowSaveMessage] = useState(false)
  // Ctrl+G edits are passed back in updatedInput, so the tool echoes them
  const [planEditedLocally, setPlanEditedLocally] = useState(false)

  // Auto-hide save message after 5 seconds
  useTimeout(
    () => setShowSaveMessage(false),
    showSaveMessage ? 5000 : null,
    [showSaveMessage],
  )

  function onImagePaste(
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    _sourcePath?: string,
  ) {
    nextPasteIdRef.current = nextPasteIdRef.current + 1
    const pasteId = nextPasteIdRef.current
    const newContent: PastedContent = {
      id: pasteId,
      type: 'image',
      content: base64Image,
      mediaType: mediaType || 'image/png',
      filename: filename || 'Pasted image',
      dimensions,
    }
    cacheImagePath(newContent, setAppState)
    void storeImageAndRecord(newContent, setAppState)
    setPastedContents(prev => ({ ...prev, [pasteId]: newContent }))
  }

  const onRemoveImage = useCallback((id: number) => {
    setPastedContents(prev => {
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  const imageAttachments = Object.values(pastedContents).filter(
    c => c.type === 'image',
  )
  const hasImages = imageAttachments.length > 0

  const modalScrollRef = useModalScrollRef()
  const claimScrollBox = useModalClaimScrollBox()
  // The approval choices stay below the scrolling plan: their height is
  // measured and left out of the pane's scroll box
  const footerRef = useRef<DOMElement>(null)
  const [footerHeight, setFooterHeight] = useState(0)
  useLayoutEffect(() => {
    const height = footerRef.current
      ? measureElement(footerRef.current).height
      : 0
    if (height !== footerHeight) setFooterHeight(height)
  })
  useLayoutEffect(() => {
    if (!claimScrollBox) return
    claimScrollBox(footerHeight)
    return () => claimScrollBox(null)
  }, [claimScrollBox, footerHeight])
  const { rows: modalRows } = useModalOrTerminalSize({ rows: 0, columns: 0 })
  const terminalSize = useTerminalSize()
  const ownsScroll = claimScrollBox !== null && modalScrollRef !== null
  const scrollHeight = ownsScroll
    ? Math.max(1, modalRows - footerHeight)
    : Math.max(1, terminalSize.rows - footerHeight - 4)

  const editor = getExternalEditor()
  const editorName = editor ? toIDEDisplayName(editor) : null

  async function handleResponse(value: ResponseValue): Promise<void> {
    const trimmedFeedback = planFeedback.trim()
    const acceptFeedback = trimmedFeedback || undefined

    // Ultraplan: deny here, teleport the plan to CCR as a seed draft. The
    // teleport runs detached and its launch and status messages land via the
    // command queue.
    if (value === 'ultraplan') {
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome:
          'ultraplan' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
      })
      answer(
        toResult(value, {
          currentPlan,
          planEditedLocally,
          allowedPrompts,
          acceptFeedback,
          isBypassPermissionsModeAvailable,
          trimmedFeedback,
          hasImages,
          imageBlocks: undefined,
          showClearContext,
        })!,
      )
      const enqueueStatus = (msg: string) =>
        enqueuePendingNotification({ value: msg, mode: 'task-notification' })
      void launchUltraplan({
        arg: '',
        source: 'exit_plan_mode',
        seedPlan: currentPlan,
        getAppState: store.getState,
        setAppState: store.setState,
        signal: new AbortController().signal,
        onStatusMessage: enqueueStatus,
      })
        .then(enqueueStatus)
        .catch(logError)
      return
    }

    const isResumeAutoOption = feature('TRANSCRIPT_CLASSIFIER')
      ? value === 'yes-resume-auto-mode'
      : false
    const isKeepContextOption =
      value === 'yes-accept-edits-keep-context' ||
      value === 'yes-default-keep-context' ||
      isResumeAutoOption

    // If auto was active during plan (from auto mode or opt-in) and NOT going
    // to auto, deactivate auto + restore permissions + fire exit attachment.
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      const goingToAuto =
        (value === 'yes-resume-auto-mode' ||
          value === 'yes-auto-clear-context') &&
        isAutoModeGateEnabled()
      // isAutoModeActive() is the authoritative signal — prePlanMode/
      // strippedDangerousRules are stale after transitionPlanAutoMode
      // deactivates mid-plan (would cause duplicate exit attachment).
      const autoWasUsedDuringPlan =
        autoModeStateModule?.isAutoModeActive() ?? false
      if (value !== 'no' && !goingToAuto && autoWasUsedDuringPlan) {
        autoModeStateModule?.setAutoModeActive(false)
        setNeedsAutoModeExitAttachment(true)
        setAppState(prev => ({
          ...prev,
          toolPermissionContext: {
            ...restoreDangerousPermissions(prev.toolPermissionContext),
            prePlanMode: undefined,
          },
        }))
      }
    }

    if (value !== 'no') {
      autoNameSessionFromPlan(currentPlan, setAppState, !isKeepContextOption)
    }

    // Clear context options: set the pending plan implementation and deny the
    // dialog. The REPL handles the context clear and starts a fresh query.
    const isClearContextOption =
      showClearContext &&
      (value === 'yes-bypass-permissions' ||
        value === 'yes-accept-edits' ||
        value === 'yes-auto-clear-context')
    if (isClearContextOption) {
      let nextMode: PermissionMode = 'default'
      if (value === 'yes-bypass-permissions') {
        nextMode = 'bypassPermissions'
      } else if (value === 'yes-accept-edits') {
        nextMode = 'acceptEdits'
      } else if (
        feature('TRANSCRIPT_CLASSIFIER') &&
        value === 'yes-auto-clear-context' &&
        isAutoModeGateEnabled()
      ) {
        // REPL's processInitialMessage handles stripDangerousPermissions + mode,
        // but does NOT set autoModeActive. Gate-off falls through to 'default'.
        nextMode = 'auto'
        autoModeStateModule?.setAutoModeActive(true)
      }

      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome:
          value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        clearContext: true,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        hasFeedback: !!acceptFeedback,
      })
      logPermissionModeChanged({
        from: 'plan',
        to: nextMode,
        trigger: 'exit_plan_mode',
      })

      // Set initial message - REPL will handle context clear and fresh query
      // Add verification instruction if the feature is enabled
      // Dead code elimination: CLAUDE_CODE_VERIFY_PLAN='false' in external builds, so === 'true' check allows Bun to eliminate the string
      const verificationInstruction =
        undefined === 'true'
          ? `\n\nIMPORTANT: When you have finished implementing the plan, you MUST call the "VerifyPlanExecution" tool directly (NOT the ${AGENT_TOOL_NAME} tool or an agent) to trigger background verification.`
          : ''

      // Capture the transcript path before context is cleared (session ID will be regenerated)
      const transcriptPath = getTranscriptPath()
      const transcriptHint = `\n\nIf you need specific details from before exiting plan mode (like exact code snippets, error messages, or content you generated), read the full transcript at: ${transcriptPath}`

      const teamHint = isAgentSwarmsEnabled()
        ? `\n\nIf this plan can be broken down into multiple independent tasks, consider using the ${TEAM_CREATE_TOOL_NAME} tool to create a team and parallelize the work.`
        : ''

      const feedbackSuffix = acceptFeedback
        ? `\n\nUser feedback on this plan: ${acceptFeedback}`
        : ''

      setAppState(prev => ({
        ...prev,
        initialMessage: {
          message: {
            ...createUserMessage({
              content: `Implement the following plan:\n\n${currentPlan}${verificationInstruction}${transcriptHint}${teamHint}${feedbackSuffix}`,
            }),
            planContent: currentPlan,
          },
          clearContext: true,
          mode: nextMode,
          allowedPrompts,
        },
      }))

      setHasExitedPlanMode(true)
      answer({ behavior: 'deny' })
      return
    }

    // The auto keep context option sets the mode itself: buildPermissionUpdates
    // maps auto to 'default' via toExternalPermissionMode
    const isResumeAutoChoice = feature('TRANSCRIPT_CLASSIFIER')
      ? value === 'yes-resume-auto-mode' && isAutoModeGateEnabled()
      : false
    if (isResumeAutoChoice) {
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome:
          value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        clearContext: false,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        hasFeedback: !!acceptFeedback,
      })
      setHasExitedPlanMode(true)
      setNeedsPlanModeExitAttachment(true)
      autoModeStateModule?.setAutoModeActive(true)
      logPermissionModeChanged({
        from: 'plan',
        to: 'auto',
        trigger: 'exit_plan_mode',
      })
      setAppState(prev => ({
        ...prev,
        toolPermissionContext: stripDangerousPermissionsForAutoMode({
          ...prev.toolPermissionContext,
          mode: 'auto',
          prePlanMode: undefined,
        }),
      }))
      answer(
        toResult(value, {
          currentPlan,
          planEditedLocally,
          allowedPrompts,
          acceptFeedback,
          isBypassPermissionsModeAvailable,
          trimmedFeedback,
          hasImages,
          imageBlocks: undefined,
          showClearContext,
        })!,
      )
      return
    }

    // Keep context options. yes-resume-auto-mode falls through here when the
    // auto mode gate is disabled (e.g. circuit breaker fired after the dialog
    // rendered); without this the dialog would never be answered.
    if (isKeepContextOption) {
      logPermissionModeChanged({
        from: 'plan',
        to:
          value === 'yes-accept-edits-keep-context'
            ? isBypassPermissionsModeAvailable
              ? 'bypassPermissions'
              : 'acceptEdits'
            : 'default',
        trigger: 'exit_plan_mode',
      })
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome:
          value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        clearContext: false,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        hasFeedback: !!acceptFeedback,
      })
      setHasExitedPlanMode(true)
      setNeedsPlanModeExitAttachment(true)
      answer(
        toResult(value, {
          currentPlan,
          planEditedLocally,
          allowedPrompts,
          acceptFeedback,
          isBypassPermissionsModeAvailable,
          trimmedFeedback,
          hasImages,
          imageBlocks: undefined,
          showClearContext,
        })!,
      )
      return
    }

    // Handle 'no' - stay in plan mode
    if (value === 'no') {
      if (!trimmedFeedback && !hasImages) {
        // No feedback yet - user is still on the input field
        return
      }

      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome:
          'no' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
      })

      // Convert pasted images to ImageBlockParam[] with resizing
      let imageBlocks: ImageBlockParam[] | undefined
      if (hasImages) {
        imageBlocks = await Promise.all(
          imageAttachments.map(async img => {
            const { block } = await maybeResizeAndDownsampleImageBlock({
              data: img.content,
              mediaType: img.mediaType,
              limits: getImageLimits(mainLoopModel),
            })
            return block
          }),
        )
      }

      answer(
        toResult(value, {
          currentPlan,
          planEditedLocally,
          allowedPrompts,
          acceptFeedback,
          isBypassPermissionsModeAvailable,
          trimmedFeedback,
          hasImages,
          imageBlocks,
          showClearContext,
        })!,
      )
      return
    }
  }

  const handleCancel = (): void => {
    logEvent('tengu_plan_exit', {
      planLengthChars: currentPlan.length,
      outcome:
        'no' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
    })
    answer({ behavior: 'deny' })
  }

  function handleEmptyPlanResponse(value: 'yes' | 'no'): void {
    if (value === 'yes') {
      logEvent('tengu_plan_exit', {
        planLengthChars: 0,
        outcome:
          'yes-default' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
      })
      if (feature('TRANSCRIPT_CLASSIFIER')) {
        if (autoModeStateModule?.isAutoModeActive() ?? false) {
          autoModeStateModule?.setAutoModeActive(false)
          setNeedsAutoModeExitAttachment(true)
          setAppState(prev => ({
            ...prev,
            toolPermissionContext: {
              ...restoreDangerousPermissions(prev.toolPermissionContext),
              prePlanMode: undefined,
            },
          }))
        }
      }
      setHasExitedPlanMode(true)
      setNeedsPlanModeExitAttachment(true)
      answer({
        behavior: 'allow',
        updatedInput: {},
        permissionUpdates: [
          { type: 'setMode', mode: 'default', destination: 'session' },
        ],
      })
      return
    }
    logEvent('tengu_plan_exit', {
      planLengthChars: 0,
      outcome:
        'no' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
    })
    answer({ behavior: 'deny' })
  }

  // Ctrl+G edits the plan in $EDITOR, Shift+Tab approves with auto-accept edits
  const handleKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrl && e.key === 'g') {
      e.preventDefault()
      logEvent('tengu_plan_external_editor_used', {})

      void (async () => {
        if (planFilePath) {
          const result = await editFileInEditor(planFilePath)
          if (result.error) {
            addNotification({
              key: 'external-editor-error',
              text: result.error,
              color: 'warning',
              priority: 'high',
            })
          }
          if (result.content !== null) {
            if (result.content !== currentPlan) setPlanEditedLocally(true)
            setCurrentPlan(result.content)
            setShowSaveMessage(true)
          }
        } else {
          const result = await editPromptInEditor(currentPlan)
          if (result.error) {
            addNotification({
              key: 'external-editor-error',
              text: result.error,
              color: 'warning',
              priority: 'high',
            })
          }
          if (result.content !== null && result.content !== currentPlan) {
            setCurrentPlan(result.content)
            setShowSaveMessage(true)
          }
        }
      })()
      return
    }

    // Shift+Tab immediately selects "auto-accept edits"
    if (e.shift && e.key === 'tab') {
      e.preventDefault()
      void handleResponse(
        showClearContext ? 'yes-accept-edits' : 'yes-accept-edits-keep-context',
      )
      return
    }
  }

  // Simplified UI for empty plans
  if (isEmpty) {
    return (
      <PermissionDialog
        color="planMode"
        title="Exit plan mode?"
        workerBadge={payload.workerBadge}
      >
        <Box flexDirection="column" paddingX={1} marginTop={1}>
          <Text>Claude wants to exit plan mode</Text>
          <Box marginTop={1}>
            <Select
              options={[
                { label: 'Yes', value: 'yes' as const },
                { label: 'No', value: 'no' as const },
              ]}
              onChange={handleEmptyPlanResponse}
              onCancel={() => handleEmptyPlanResponse('no')}
            />
          </Box>
        </Box>
      </PermissionDialog>
    )
  }

  return (
    <Box
      flexDirection="column"
      tabIndex={0}
      autoFocus
      onKeyDown={handleKeyDown}
    >
      <ScrollBox
        ref={modalScrollRef ?? undefined}
        flexDirection="column"
        height={ownsScroll ? scrollHeight : undefined}
        stickyScroll={false}
      >
        <PermissionDialog
          color="planMode"
          title="Ready to code?"
          innerPaddingX={0}
          workerBadge={payload.workerBadge}
        >
          <Box flexDirection="column" marginTop={1}>
            <Box paddingX={1} flexDirection="column">
              <Text>Here is Claude&apos;s plan:</Text>
            </Box>
            <DashedBox marginBottom={1}>
              <Markdown>{currentPlan}</Markdown>
            </DashedBox>
            <Box flexDirection="column" paddingX={1}>
              <PermissionRuleExplanation
                permissionResult={payload.permissionResult}
                toolType="tool"
              />
              {isClassifierPermissionsEnabled() &&
                allowedPrompts &&
                allowedPrompts.length > 0 && (
                  <Box flexDirection="column" marginBottom={1}>
                    <Text bold>Requested permissions:</Text>
                    {allowedPrompts.map((p, i) => (
                      <Text key={i} dimColor>
                        {'  '}· {p.tool}({PROMPT_PREFIX} {p.prompt})
                      </Text>
                    ))}
                  </Box>
                )}
            </Box>
          </Box>
        </PermissionDialog>
      </ScrollBox>
      <Box
        ref={footerRef}
        flexDirection="column"
        borderStyle="round"
        borderColor="planMode"
        borderLeft={false}
        borderRight={false}
        borderBottom={false}
        paddingX={1}
        flexShrink={0}
      >
        <Text dimColor>
          Claude has written up a plan and is ready to execute. Would you like
          to proceed?
        </Text>
        <Box marginTop={1}>
          <Select
            options={options}
            onChange={v => void handleResponse(v)}
            onCancel={handleCancel}
            onImagePaste={onImagePaste}
            pastedContents={pastedContents}
            onRemoveImage={onRemoveImage}
          />
        </Box>
        {editorName && (
          <Box flexDirection="row" gap={1} marginTop={1}>
            <Text dimColor>ctrl-g to edit in </Text>
            <Text bold dimColor>
              {editorName}
            </Text>
            {planFilePath && (
              <Text dimColor> · {getDisplayPath(planFilePath)}</Text>
            )}
            {showSaveMessage && (
              <>
                <Text dimColor>{' · '}</Text>
                <Text color="success">
                  <StatusIcon status="success" withSpace />
                  Plan saved!
                </Text>
              </>
            )}
          </Box>
        )}
      </Box>
    </Box>
  )
}
