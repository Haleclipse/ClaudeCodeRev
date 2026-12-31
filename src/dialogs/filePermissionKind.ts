/**
 * Contract of the file permission dialog.
 */
import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'
import type { FilePermissionPayload } from './filePermissionPayload.js'
import type { PermissionDialogResult } from './permissionPromptPayload.js'

export const filePermissionDialog = defineDialogContract({
  kind: 'permission_file',
  payload: lazySchema(() =>
    z.custom<FilePermissionPayload>(
      value =>
        typeof value === 'object' &&
        value !== null &&
        'requestId' in value &&
        'toolName' in value &&
        'permissionResult' in value &&
        'filePath' in value &&
        'operationType' in value,
    ),
  ),
  result: lazySchema(() =>
    z.custom<PermissionDialogResult>(
      value => typeof value === 'object' && value !== null && 'behavior' in value,
    ),
  ),
  default: { behavior: 'cancelled' } as PermissionDialogResult,
})
