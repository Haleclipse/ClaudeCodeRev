/**
 * Contract of the enter plan mode dialog.
 */
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'
import type {
  PermissionDialogResult,
  PermissionPromptPayload,
} from './permissionPromptPayload.js'

export const enterPlanModePermissionDialog = defineDialogContract({
  kind: 'permission_enter_plan_mode',
  payload: lazySchema(() =>
    z.custom<PermissionPromptPayload>(
      value =>
        typeof value === 'object' &&
        value !== null &&
        'requestId' in value &&
        'toolName' in value &&
        'permissionResult' in value,
    ),
  ),
  result: lazySchema(() =>
    z.custom<PermissionDialogResult>(
      value => typeof value === 'object' && value !== null && 'behavior' in value,
    ),
  ),
  default: { behavior: 'cancelled' } as PermissionDialogResult,
})
