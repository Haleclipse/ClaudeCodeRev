/**
 * Contract of the MCP URL elicitation dialog.
 */
import { z } from 'zod/v4'
import type {
  ElicitRequestURLParams,
  ElicitResult,
} from '@modelcontextprotocol/sdk/types.js'
import { lazySchema } from '../utils/lazySchema.js'
import { defineDialogContract } from './dialogContract.js'

export type ElicitationDialogPayload = {
  serverName: string
  params: ElicitRequestURLParams
}

export const mcpUrlElicitationDialog = defineDialogContract({
  kind: 'mcp_url_elicitation',
  payload: lazySchema(() =>
    z.custom<ElicitationDialogPayload>(
      value =>
        typeof value === 'object' &&
        value !== null &&
        'serverName' in value &&
        'params' in value,
    ),
  ),
  result: lazySchema(() =>
    z.custom<ElicitResult>(
      value => typeof value === 'object' && value !== null,
    ),
  ),
  default: { action: 'cancel' } as ElicitResult,
})
