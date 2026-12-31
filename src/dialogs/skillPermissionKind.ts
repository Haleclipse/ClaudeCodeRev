/**
 * Contract of the Skill permission dialog.
 */
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'
import type {
  PermissionDialogResult,
  SkillPermissionPayload,
} from './permissionPromptPayload.js'

export const skillPermissionDialog = defineDialogContract({
  kind: 'permission_skill',
  payload: lazySchema(() =>
    z.custom<SkillPermissionPayload>(
      value =>
        typeof value === 'object' &&
        value !== null &&
        'requestId' in value &&
        'toolName' in value &&
        'permissionResult' in value &&
        'skill' in value,
    ),
  ),
  result: lazySchema(() =>
    z.custom<PermissionDialogResult>(
      value => typeof value === 'object' && value !== null && 'behavior' in value,
    ),
  ),
  default: { behavior: 'cancelled' } as PermissionDialogResult,
})
