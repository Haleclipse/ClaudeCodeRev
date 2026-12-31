import { z } from 'zod/v4'
import { isReplBridgeActive } from '../../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { logEvent } from '../../services/analytics/index.js'
import { buildTool, type ToolDef, type ValidationResult } from '../../Tool.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { plural } from '../../utils/stringUtils.js'
import {
  resolveAttachments,
  validateAttachmentPaths,
} from '../BriefTool/attachments.js'
import { isBriefEnabled } from '../BriefTool/status.js'
import {
  DESCRIPTION,
  SEND_USER_FILE_TOOL_NAME,
  SEND_USER_FILE_TOOL_PROMPT,
} from './prompt.js'
import { renderToolResultMessage, renderToolUseMessage } from './UI.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    files: z
      .array(z.string())
      .min(1)
      .describe('File paths (absolute or relative to cwd) to send to the user.'),
    caption: z
      .string()
      .optional()
      .describe('Optional short caption for the file(s).'),
    status: z
      .enum(['normal', 'proactive'])
      .describe(
        "Use 'proactive' when you're surfacing a file the user hasn't asked for and needs to see now — a generated artifact, a completed report. Use 'normal' when replying to something the user just said.",
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    caption: z.string().optional(),
    attachments: z
      .array(
        z.object({
          path: z.string(),
          size: z.number(),
          isImage: z.boolean(),
          file_uuid: z.string().optional(),
        }),
      )
      .describe('Resolved file metadata'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<OutputSchema>

export const SendUserFileTool = buildTool({
  name: SEND_USER_FILE_TOOL_NAME,
  searchHint: 'deliver files (screenshots, reports, artifacts) to the user',
  maxResultSizeChars: 100_000,
  userFacingName() {
    return ''
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isEnabled() {
    if (getAPIProvider() !== 'firstParty' || isEssentialTrafficOnly()) {
      return false
    }
    if (
      !getFeatureValue_CACHED_MAY_BE_STALE('tengu_send_user_file', true)
    ) {
      return false
    }
    return (
      (isReplBridgeActive() ||
        !!process.env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE ||
        isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) &&
      !isBriefEnabled()
    )
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  toAutoClassifierInput(input) {
    return input.caption ?? `[${input.files.length} file(s)]`
  },
  async validateInput({ files }, _context): Promise<ValidationResult> {
    return validateAttachmentPaths(files)
  },
  async description() {
    return DESCRIPTION
  },
  async prompt() {
    return SEND_USER_FILE_TOOL_PROMPT
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const n = output.attachments.length
    const uploaded = output.attachments
      .filter(attachment => attachment.file_uuid !== undefined)
      .map(
        attachment =>
          `  ${attachment.path} → file_uuid: ${attachment.file_uuid}`,
      )
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content:
        `${n} ${plural(n, 'file')} delivered to user.` +
        (uploaded.length > 0 ? `\n${uploaded.join('\n')}` : ''),
    }
  },
  renderToolUseMessage,
  renderToolResultMessage,
  async call({ files, caption, status }, context) {
    logEvent('tengu_send_user_file', {
      proactive: status === 'proactive',
      file_count: files.length,
    })
    const appState = context.getAppState()
    const attachments = await resolveAttachments(files, {
      replBridgeEnabled: appState.replBridgeEnabled,
      signal: context.abortController.signal,
    })
    return {
      data: { caption, attachments },
    }
  },
} satisfies ToolDef<InputSchema, Output>)
