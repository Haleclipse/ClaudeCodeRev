/**
 * Contract of the AskUserQuestion dialog.
 */
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'
import type {
  PermissionDialogResult,
  AskUserQuestionPermissionPayload,
} from './permissionPromptPayload.js'

export const askUserQuestionPermissionDialog = defineDialogContract({
  kind: 'permission_ask_user_question',
  payload: lazySchema(() =>
    z.custom<AskUserQuestionPermissionPayload>(
      value =>
        typeof value === 'object' &&
        value !== null &&
        'requestId' in value &&
        'toolName' in value &&
        'permissionResult' in value &&
        'questions' in value,
    ),
  ),
  result: lazySchema(() =>
    z.custom<PermissionDialogResult>(
      value => typeof value === 'object' && value !== null && 'behavior' in value,
    ),
  ),
  default: { behavior: 'cancelled' } as PermissionDialogResult,
})
