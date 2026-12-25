import { useEffect } from 'react'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import { setPeerReplyAnswerer } from '../jobs/peerReplyAnswer.js'
import { ASK_USER_QUESTION_TOOL_NAME } from '../tools/AskUserQuestionTool/prompt.js'
import { isBgSession } from '../utils/concurrentSessions.js'

type AskedQuestion = {
  question: string
  options?: { label: string }[]
}

/**
 * In a background session, while an AskUserQuestion request heads the queue,
 * let a reply from outside answer its first question: the reply picks the
 * option with that label (any case), else is the answer as typed. Commands
 * (`!`, `/`) are not answers.
 */
export function useBgAskUserQuestionReply(
  toolUseConfirm: ToolUseConfirm | undefined,
  dequeue: () => void,
): void {
  useEffect(() => {
    if (
      !isBgSession() ||
      !toolUseConfirm ||
      toolUseConfirm.tool.name !== ASK_USER_QUESTION_TOOL_NAME
    ) {
      setPeerReplyAnswerer(null)
      return
    }
    setPeerReplyAnswerer(text => {
      const reply = text.trim()
      if (!reply || reply.startsWith('!') || reply.startsWith('/')) return false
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
  }, [toolUseConfirm, dequeue])
}
