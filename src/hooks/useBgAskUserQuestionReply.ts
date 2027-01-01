import { useEffect } from 'react'
import { askUserQuestionPermissionDialog } from '../dialogs/askUserQuestionPermissionKind.js'
import { openDialogs, useTopDialog } from '../dialogs/openDialogs.js'
import type { AskUserQuestionPermissionPayload } from '../dialogs/permissionPromptPayload.js'
import { setPeerReplyAnswerer } from '../jobs/peerReplyAnswer.js'
import { isBgSession } from '../utils/concurrentSessions.js'

/**
 * In a background session, while an AskUserQuestion request is the dialog on
 * top, let a reply from outside answer its first question: the reply picks the
 * option with that label (any case), else is the answer as typed. Commands
 * (`!`, `/`) are not answers.
 */
export function useBgAskUserQuestionReply(): void {
  const topDialog = useTopDialog()
  const isQuestionDialog =
    topDialog?.kind === askUserQuestionPermissionDialog.kind
  useEffect(() => {
    if (!isBgSession()) {
      setPeerReplyAnswerer(null)
      return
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
  }, [topDialog, isQuestionDialog])
}
