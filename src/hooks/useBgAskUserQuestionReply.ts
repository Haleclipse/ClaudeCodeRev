import { useEffect } from 'react'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import { askUserQuestionPermissionDialog } from '../dialogs/askUserQuestionPermissionKind.js'
import { openDialogs, useTopDialog } from '../dialogs/openDialogs.js'
import type { AskUserQuestionPermissionPayload } from '../dialogs/permissionPromptPayload.js'
import { setPeerReplyAnswerer } from '../jobs/peerReplyAnswer.js'
import { ASK_USER_QUESTION_TOOL_NAME } from '../tools/AskUserQuestionTool/prompt.js'
import { isBgSession } from '../utils/concurrentSessions.js'

type AskedQuestion = {
  question: string
  options?: { label: string }[]
}

/**
 * In a background session, while an AskUserQuestion request heads the queue or
 * is the dialog on top, let a reply from outside answer its first question:
 * the reply picks the option with that label (any case), else is the answer as
 * typed. Commands (`!`, `/`) are not answers.
 */
export function useBgAskUserQuestionReply(
  toolUseConfirm: ToolUseConfirm | undefined,
  dequeue: () => void,
): void {
  const topDialog = useTopDialog()
  const isQuestionDialog =
    topDialog?.kind === askUserQuestionPermissionDialog.kind
  useEffect(() => {
    if (!isBgSession()) {
      setPeerReplyAnswerer(null)
      return
    }
    if (
      toolUseConfirm &&
      toolUseConfirm.tool.name === ASK_USER_QUESTION_TOOL_NAME
    ) {
      setPeerReplyAnswerer(text => {
        const reply = text.trim()
        if (!reply || reply.startsWith('!') || reply.startsWith('/')) {
          return false
        }
        const questions = toolUseConfirm.input.questions as AskedQuestion[]
        const first = questions?.[0]
        if (!first) return false
        setPeerReplyAnswerer(null)
        const match = first.options?.find(
          option => option.label.toLowerCase() === reply.toLowerCase(),
        )
        const answer = match?.label ?? reply
        dequeue()
        toolUseConfirm.onAllow(
          { ...toolUseConfirm.input, answers: { [first.question]: answer } },
          [],
        )
        return true
      })
      return () => setPeerReplyAnswerer(null)
    }
    if (isQuestionDialog && topDialog) {
      const payload = topDialog.payload as AskUserQuestionPermissionPayload
      setPeerReplyAnswerer(text => {
        const reply = text.trim()
        if (!reply || reply.startsWith('!') || reply.startsWith('/')) {
          return false
        }
        const first = payload.questions[0]
        if (!first) return false
        setPeerReplyAnswerer(null)
        const match = first.options?.find(
          option => option.label.toLowerCase() === reply.toLowerCase(),
        )
        const answer = match?.label ?? reply
        openDialogs.answer(topDialog.id, {
          behavior: 'allow',
          updatedInput: {
            ...payload.input,
            answers: { [first.question]: answer },
          },
        })
        return true
      })
      return () => setPeerReplyAnswerer(null)
    }
    setPeerReplyAnswerer(null)
  }, [toolUseConfirm, dequeue, topDialog, isQuestionDialog])
}
