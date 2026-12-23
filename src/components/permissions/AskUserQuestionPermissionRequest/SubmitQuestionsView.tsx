import figures from 'figures'
import React from 'react'
import { Box, Text } from '../../../ink.js'
import type { Question } from '../../../tools/AskUserQuestionTool/AskUserQuestionTool.js'
import type { PermissionDecision } from '../../../utils/permissions/PermissionResult.js'
import { BulletItem } from '../../design-system/BulletItem.js'
import { ConfirmSelect } from '../../design-system/ConfirmSelect.js'
import { Divider } from '../../design-system/Divider.js'
import { StatusRow } from '../../design-system/StatusRow.js'
import { PermissionRequestTitle } from '../PermissionRequestTitle.js'
import { PermissionRuleExplanation } from '../PermissionRuleExplanation.js'
import { QuestionNavigationBar } from './QuestionNavigationBar.js'

type Props = {
  questions: Question[]
  currentQuestionIndex: number
  answers: Record<string, string>
  allQuestionsAnswered: boolean
  permissionResult: PermissionDecision
  onFinalResponse: (value: 'submit' | 'cancel') => void
}

export function SubmitQuestionsView({
  questions,
  currentQuestionIndex,
  answers,
  allQuestionsAnswered,
  permissionResult,
  onFinalResponse,
}: Props): React.ReactNode {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Divider color="inactive" />
      <Box
        flexDirection="column"
        borderTop
        borderColor="inactive"
        paddingTop={0}
      >
        <QuestionNavigationBar
          questions={questions}
          currentQuestionIndex={currentQuestionIndex}
          answers={answers}
        />
        <PermissionRequestTitle title="Review your answers" color="text" />
        <Box flexDirection="column" marginTop={1}>
          {!allQuestionsAnswered && (
            <Box marginBottom={1}>
              <StatusRow status="warning">
                You have not answered all questions
              </StatusRow>
            </Box>
          )}
          {Object.keys(answers).length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              {questions
                .filter((q: Question) => q?.question && answers[q.question])
                .map((q: Question) => {
                  const answer = answers[q?.question]

                  return (
                    <Box
                      key={q?.question || 'answer'}
                      flexDirection="column"
                      marginLeft={1}
                    >
                      <BulletItem>{q?.question || 'Question'}</BulletItem>
                      <Box marginLeft={2}>
                        <Text color="success">
                          {figures.arrowRight} {answer}
                        </Text>
                      </Box>
                    </Box>
                  )
                })}
            </Box>
          )}

          <PermissionRuleExplanation
            permissionResult={permissionResult}
            toolType="tool"
          />
          <Text color="inactive">Ready to submit your answers?</Text>
          <Box marginTop={1}>
            <ConfirmSelect
              confirmLabel="Submit answers"
              cancelLabel="Cancel"
              onConfirm={() => onFinalResponse('submit')}
              onCancel={() => onFinalResponse('cancel')}
            />
          </Box>
        </Box>
      </Box>
    </Box>
  )
}
