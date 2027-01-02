/**
 * The AskUserQuestion dialog of the dialog channel
 * (`permission_ask_user_question`).
 */
import type { ImageBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import * as React from 'react'
import { useState, useRef } from 'react'
import { Ratchet } from '../components/design-system/Ratchet.js'
import { QuestionView } from '../components/permissions/AskUserQuestionPermissionRequest/QuestionView.js'
import { SubmitQuestionsView } from '../components/permissions/AskUserQuestionPermissionRequest/SubmitQuestionsView.js'
import { useMultipleChoiceState } from '../components/permissions/AskUserQuestionPermissionRequest/use-multiple-choice-state.js'
import type { ImageLimits } from '../constants/apiLimits.js'
import { useRegisterOverlay } from '../context/overlayContext.js'
import { useMainLoopModel } from '../hooks/useMainLoopModel.js'
import { useSettings } from '../hooks/useSettings.js'
import { stringWidth } from '../ink/stringWidth.js'
import { useTheme } from '../ink.js'
import { useKeybindings } from '../keybindings/useKeybinding.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { useAppState, useSetAppState } from '../state/appStoreContext.js'
import type { Question } from '../tools/AskUserQuestionTool/AskUserQuestionTool.js'
import { type CliHighlight, getCliHighlight } from '../utils/cliHighlight.js'
import type { PastedContent } from '../utils/config.js'
import type { ImageDimensions } from '../utils/imageResizer.js'
import { maybeResizeAndDownsampleImageBlock } from '../utils/imageResizer.js'
import { cacheImagePath, storeImageAndRecord } from '../utils/imageStore.js'
import { logError } from '../utils/log.js'
import { applyMarkdown } from '../utils/markdown.js'
import { getImageLimits } from '../utils/model/imageLimits.js'
import { isPlanModeInterviewPhaseEnabled } from '../utils/planModeV2.js'
import { getPlanFilePath } from '../utils/plans.js'
import type {
  AskUserQuestionPermissionPayload,
  PermissionDialogResult,
} from './permissionPromptPayload.js'

const MIN_CONTENT_WIDTH = 40

type Props = {
  payload: AskUserQuestionPermissionPayload
  answer: (result: PermissionDialogResult) => void
}

export function AskUserQuestionDialog(props: Props): React.ReactNode {
  const settings = useSettings()
  const highlight = settings.syntaxHighlightingDisabled
    ? null
    : getCliHighlight()
  return <AskUserQuestionDialogBody {...props} highlight={highlight} />
}

function AskUserQuestionDialogBody({
  payload,
  answer,
  highlight,
}: Props & {
  highlight: CliHighlight | null
}): React.ReactNode {
  const questions = payload.questions
  const metadataSource = payload.metadataSource
  const [theme] = useTheme()

  // Calculate a consistent content width across all questions to prevent
  // layout shifts.
  let maxWidth = MIN_CONTENT_WIDTH
  for (const q of questions) {
    for (const opt of q.options) {
      if (!opt.preview) continue
      const rendered = applyMarkdown(opt.preview, theme, highlight)
      for (const line of rendered.split('\n')) {
        maxWidth = Math.max(maxWidth, stringWidth(line))
      }
    }
  }
  const globalContentWidth = maxWidth

  const [pastedContentsByQuestion, setPastedContentsByQuestion] = useState<
    Record<string, Record<number, PastedContent>>
  >({})
  const nextPasteIdRef = useRef(0)
  const setAppState = useSetAppState()

  function onImagePaste(
    questionText: string,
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
    storeImageAndRecord(newContent, setAppState)
    setPastedContentsByQuestion(prev => ({
      ...prev,
      [questionText]: { ...(prev[questionText] ?? {}), [pasteId]: newContent },
    }))
  }

  const onRemoveImage = (questionText: string, id: number) => {
    setPastedContentsByQuestion(prev => {
      const questionContents = { ...(prev[questionText] ?? {}) }
      delete questionContents[id]
      return { ...prev, [questionText]: questionContents }
    })
  }

  const allImageAttachments = Object.values(pastedContentsByQuestion)
    .flatMap(contents => Object.values(contents))
    .filter(c => c.type === 'image')

  const toolPermissionContextMode = useAppState(
    s => s.toolPermissionContext.mode,
  )
  // Pasted images are resized to the main loop model's limits
  const mainLoopModel = useMainLoopModel()
  const imageLimits = getImageLimits(mainLoopModel)
  const isInPlanMode = toolPermissionContextMode === 'plan'
  const planFilePath = isInPlanMode ? getPlanFilePath() : undefined

  const state = useMultipleChoiceState()
  const {
    currentQuestionIndex,
    answers,
    questionStates,
    isInTextInput,
    nextQuestion,
    prevQuestion,
    updateQuestionState,
    setAnswer,
    setTextInputMode,
  } = state
  // While a notes or free-text input is focused the dialog counts as an
  // overlay, so Esc belongs to the dialog rather than cancelling the turn
  useRegisterOverlay('ask-user-question-text-input', isInTextInput)

  const currentQuestion =
    currentQuestionIndex < (questions?.length || 0)
      ? questions?.[currentQuestionIndex]
      : null

  const isInSubmitView = currentQuestionIndex === (questions?.length || 0)
  const allQuestionsAnswered =
    questions?.every((q: Question) => q?.question && !!answers[q.question]) ??
    false

  // Hide submit tab when there's only one question and it's single-select (auto-submit scenario)
  const hideSubmitTab = questions.length === 1 && !questions[0]?.multiSelect

  const handleCancel = () => {
    if (metadataSource) {
      logEvent('tengu_ask_user_question_rejected', {
        source:
          metadataSource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        questionCount: questions.length,
        isInPlanMode,
        interviewPhaseEnabled:
          isInPlanMode && isPlanModeInterviewPhaseEnabled(),
      })
    }
    answer({ behavior: 'deny' })
  }

  const handleRespondToClaude = async () => {
    const result = await buildClarificationResult({
      questions,
      answers,
      questionStates,
      imageAttachments: allImageAttachments,
      imageLimits,
    })
    if (metadataSource) {
      logEvent('tengu_ask_user_question_respond_to_claude', {
        source:
          metadataSource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        questionCount: questions.length,
        isInPlanMode,
        interviewPhaseEnabled:
          isInPlanMode && isPlanModeInterviewPhaseEnabled(),
      })
    }
    answer(result)
  }

  const handleFinishPlanInterview = async () => {
    const result = await buildFinishInterviewResult({
      questions,
      answers,
      questionStates,
      imageAttachments: allImageAttachments,
      imageLimits,
    })
    if (metadataSource) {
      logEvent('tengu_ask_user_question_finish_plan_interview', {
        source:
          metadataSource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        questionCount: questions.length,
        isInPlanMode,
        interviewPhaseEnabled:
          isInPlanMode && isPlanModeInterviewPhaseEnabled(),
      })
    }
    answer(result)
  }

  const submitAnswers = async (answersToSubmit: Record<string, string>) => {
    const result = await buildSubmitResult({
      questions,
      answersToSubmit,
      questionStates,
      input: payload.input,
      imageAttachments: allImageAttachments,
      imageLimits,
    })
    if (metadataSource) {
      logEvent('tengu_ask_user_question_accepted', {
        source:
          metadataSource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        questionCount: questions.length,
        answerCount: Object.keys(answersToSubmit).length,
        isInPlanMode,
        interviewPhaseEnabled:
          isInPlanMode && isPlanModeInterviewPhaseEnabled(),
      })
    }
    answer(result)
  }

  const handleQuestionAnswer = (
    questionText: string,
    label: string | string[],
    textInput?: string,
    shouldAdvance: boolean = true,
  ) => {
    let answerText: string
    const isMultiSelect = Array.isArray(label)
    if (isMultiSelect) {
      answerText = label.join(', ')
    } else {
      if (textInput) {
        const questionImages = Object.values(
          pastedContentsByQuestion[questionText] ?? {},
        ).filter(c => c.type === 'image')
        answerText =
          questionImages.length > 0
            ? `${textInput} (Image attached)`
            : textInput
      } else if (label === '__other__') {
        // Image-only submission — check if this question has images
        const questionImages = Object.values(
          pastedContentsByQuestion[questionText] ?? {},
        ).filter(c => c.type === 'image')
        answerText = questionImages.length > 0 ? '(Image attached)' : label
      } else {
        answerText = label
      }
    }

    // For single-select with only one question, auto-submit instead of showing review screen
    const isSingleQuestion = questions.length === 1
    if (!isMultiSelect && isSingleQuestion && shouldAdvance) {
      const updatedAnswers = {
        ...answers,
        [questionText]: answerText,
      }
      submitAnswers(updatedAnswers).catch(logError)
      return
    }

    setAnswer(questionText, answerText, shouldAdvance)
  }

  function handleFinalResponse(value: 'submit' | 'cancel'): void {
    if (value === 'cancel') {
      handleCancel()
      return
    }

    if (value === 'submit') {
      submitAnswers(answers).catch(logError)
    }
  }

  // When submit tab is hidden, don't allow navigating past the last question
  const maxIndex = hideSubmitTab
    ? (questions?.length || 1) - 1
    : questions?.length || 0

  // Bounded navigation callbacks for question tabs
  const handleTabPrev = () => {
    if (currentQuestionIndex > 0) {
      prevQuestion()
    }
  }

  const handleTabNext = () => {
    if (currentQuestionIndex < maxIndex) {
      nextQuestion()
    }
  }

  useKeybindings(
    {
      'tabs:previous': handleTabPrev,
      'tabs:next': handleTabNext,
    },
    { context: 'Tabs', isActive: !(isInTextInput && !isInSubmitView) },
  )

  return (
    <Ratchet>
      {currentQuestion ? (
        <QuestionView
          question={currentQuestion}
          questions={questions}
          currentQuestionIndex={currentQuestionIndex}
          answers={answers}
          questionStates={questionStates}
          hideSubmitTab={hideSubmitTab}
          minContentWidth={globalContentWidth}
          planFilePath={planFilePath}
          onUpdateQuestionState={updateQuestionState}
          onAnswer={handleQuestionAnswer}
          onTextInputFocus={setTextInputMode}
          onCancel={handleCancel}
          onSubmit={nextQuestion}
          onTabPrev={handleTabPrev}
          onTabNext={handleTabNext}
          onRespondToClaude={handleRespondToClaude}
          onFinishPlanInterview={handleFinishPlanInterview}
          onImagePaste={(base64, mediaType, filename, dims, path) =>
            onImagePaste(
              currentQuestion.question,
              base64,
              mediaType,
              filename,
              dims,
              path,
            )
          }
          pastedContents={
            pastedContentsByQuestion[currentQuestion.question] ?? {}
          }
          onRemoveImage={id => onRemoveImage(currentQuestion.question, id)}
        />
      ) : isInSubmitView ? (
        <SubmitQuestionsView
          questions={questions}
          currentQuestionIndex={currentQuestionIndex}
          answers={answers}
          allQuestionsAnswered={allQuestionsAnswered}
          permissionResult={payload.permissionResult}
          onFinalResponse={handleFinalResponse}
        />
      ) : null}
    </Ratchet>
  )
}

type QuestionStates = Record<string, { textInputValue?: string } | undefined>

type AnswerContext = {
  questions: Question[]
  questionStates: QuestionStates
  imageAttachments: PastedContent[]
  imageLimits: ImageLimits
}

// Accept: the answers, with the chosen previews and notes as annotations
async function buildSubmitResult(
  params: AnswerContext & {
    answersToSubmit: Record<string, string>
    input: Record<string, unknown>
  },
): Promise<PermissionDialogResult> {
  const { questions, answersToSubmit, questionStates, input } = params
  const annotations: Record<string, { preview?: string; notes?: string }> = {}
  for (const q of questions) {
    const answer = answersToSubmit[q.question]
    // Only preview questions have a notes input
    const notes = isPreviewQuestion(q)
      ? questionStates[q.question]?.textInputValue
      : undefined
    const selectedOption = answer
      ? q.options.find(opt => opt.label === answer)
      : undefined
    const preview = selectedOption?.preview
    if (preview || notes?.trim()) {
      annotations[q.question] = {
        ...(preview && { preview }),
        ...(notes?.trim() && { notes: notes.trim() }),
      }
    }
  }
  const updatedInput = {
    ...input,
    answers: answersToSubmit,
    ...(Object.keys(annotations).length > 0 && { annotations }),
  }
  const contentBlocks = await convertImagesToBlocks(
    params.imageAttachments,
    params.imageLimits,
  )
  return {
    behavior: 'allow',
    updatedInput,
    ...(contentBlocks && contentBlocks.length > 0 && { contentBlocks }),
  }
}

// "Chat about this": reject with the questions, asking to clarify them
async function buildClarificationResult(
  params: AnswerContext & { answers: Record<string, string> },
): Promise<PermissionDialogResult> {
  const { questions, answers, questionStates } = params
  const questionList = formatQuestionsWithAnswers(
    questions,
    answers,
    questionStates,
  )
  const feedback = `The user wants to clarify these questions.
    This means they may have additional information, context or questions for you.
    Take their response into account and then reformulate the questions if appropriate.
    Start by asking them what they would like to clarify.

    Questions asked:\n${questionList}`
  const contentBlocks = await convertImagesToBlocks(
    params.imageAttachments,
    params.imageLimits,
  )
  return {
    behavior: 'deny',
    feedback,
    ...(contentBlocks && contentBlocks.length > 0 && { contentBlocks }),
  }
}

// "Skip interview": reject, asking to finish the plan with what was answered
async function buildFinishInterviewResult(
  params: AnswerContext & { answers: Record<string, string> },
): Promise<PermissionDialogResult> {
  const { questions, answers, questionStates } = params
  const questionList = formatQuestionsWithAnswers(
    questions,
    answers,
    questionStates,
  )
  const feedback = `The user has indicated they have provided enough answers for the plan interview.
Stop asking clarifying questions and proceed to finish the plan with the information you have.

Questions asked and answers provided:\n${questionList}`
  const contentBlocks = await convertImagesToBlocks(
    params.imageAttachments,
    params.imageLimits,
  )
  return {
    behavior: 'deny',
    feedback,
    ...(contentBlocks && contentBlocks.length > 0 && { contentBlocks }),
  }
}

function formatQuestionsWithAnswers(
  questions: Question[],
  answers: Record<string, string>,
  questionStates: QuestionStates,
): string {
  return questions
    .map((q: Question) => {
      const answer = answers[q.question]
      const notes = isPreviewQuestion(q)
          ? questionStates[q.question]?.textInputValue?.trim()
          : undefined,
        lines = [`- "${q.question}"`]
      lines.push(answer ? `  Answer: ${answer}` : '  (No answer provided)')
      if (notes) lines.push(`  User notes: ${notes}`)
      return lines.join('\n')
    })
    .join('\n')
}

// Single-select with at least one preview option: rendered with a notes input
function isPreviewQuestion(question: Question): boolean {
  return !question.multiSelect && question.options.some(opt => opt.preview)
}

async function convertImagesToBlocks(
  images: PastedContent[],
  limits: ImageLimits,
): Promise<ImageBlockParam[] | undefined> {
  if (images.length === 0) return undefined
  return Promise.all(
    images.map(async img => {
      const { block } = await maybeResizeAndDownsampleImageBlock({
        data: img.content,
        mediaType: img.mediaType,
        limits,
      })
      return block
    }),
  )
}
