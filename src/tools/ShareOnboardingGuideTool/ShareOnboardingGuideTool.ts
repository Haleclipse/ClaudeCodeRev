import { readFile, stat } from 'fs/promises'
import { join } from 'path'
import { z } from 'zod/v4'
import { getOriginalCwd } from '../../bootstrap/state.js'
import {
  createOnboardingGuide,
  deleteOnboardingGuide,
  isOnboardingShareEnabled,
  listOnboardingGuides,
  updateOnboardingGuide,
} from '../../services/api/teamOnboarding.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import { isENOENT } from '../../utils/errors.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { DESCRIPTION, SHARE_ONBOARDING_GUIDE_TOOL_NAME } from './prompt.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    mode: z
      .enum(['check', 'update', 'create', 'delete'])
      .default('check')
      .describe(
        "'check' (default): if ONBOARDING.md is present locally, uploads it to the most-recent guide (creates one if none exist); otherwise reports the existing link without uploading. 'update': upload to a specific guide by short_code. 'create': always make a new link. 'delete': remove a guide.",
      ),
    short_code: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .optional()
      .describe(
        'Short code of a specific guide to target (returned by a previous call). Honored by check, update, and delete — skips the org-wide lookup and targets this guide directly.',
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>
type Input = z.infer<InputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    status: z.enum([
      'created',
      'updated',
      'deleted',
      'has_existing',
      'unavailable',
    ]),
    share_url: z.string().optional(),
    short_code: z.string().optional(),
    message: z.string(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<OutputSchema>

const GUIDE_FILE_NAME = 'ONBOARDING.md'
const MAX_GUIDE_BYTES = 64 * 1024

export const ShareOnboardingGuideTool = buildTool({
  name: SHARE_ONBOARDING_GUIDE_TOOL_NAME,
  searchHint: 'upload ONBOARDING.md and get a team share link',
  maxResultSizeChars: 1000,
  async description() {
    return DESCRIPTION
  },
  isEnabled() {
    return isOnboardingShareEnabled()
  },
  isConcurrencySafe() {
    return false
  },
  isReadOnly() {
    return false
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  async validateInput() {
    return { result: true }
  },
  async prompt() {
    return DESCRIPTION
  },
  toAutoClassifierInput(input: Input) {
    return `share onboarding guide (mode: ${input.mode ?? 'check'})`
  },
  isDestructive(input: Input) {
    return input.mode === 'delete'
  },
  renderToolUseMessage(input: Partial<Input>) {
    return input.mode && input.mode !== 'check' ? input.mode : null
  },
  async call({ mode = 'check', short_code }: Input) {
    if (mode === 'delete') {
      try {
        const target = short_code ?? (await findLatestGuide())?.short_code
        if (!target) {
          return unavailableResult('No guide found for this org to delete.')
        }
        await deleteOnboardingGuide(target)
        return {
          data: {
            status: 'deleted' as const,
            message: `Guide ${target} deleted.`,
          },
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return unavailableResult(`Delete didn't go through (${reason}).`)
      }
    }
    if (mode === 'check') {
      try {
        const existing = short_code
          ? (await listOnboardingGuides()).find(
              guide => guide.short_code === short_code,
            )
          : await findLatestGuide()
        if (existing) {
          const guidePath = join(getOriginalCwd(), GUIDE_FILE_NAME)
          let size: number | null = null
          try {
            size = (await stat(guidePath)).size
          } catch (error) {
            if (!isENOENT(error)) throw error
          }
          if (size === null) {
            return {
              data: {
                status: 'has_existing' as const,
                share_url: existing.share_url,
                short_code: existing.short_code,
                message: `A guide already exists for this org at ${existing.share_url} (short_code: ${existing.short_code}). If this link is what the user needed, share it. If they want to create or update a guide, tell them to run /team-onboarding themselves (it scans local session data and cannot be invoked by the model).`,
              },
            }
          }
          if (size > MAX_GUIDE_BYTES) {
            return unavailableResult(
              `${GUIDE_FILE_NAME} is over ${MAX_GUIDE_BYTES / 1024}KB. Trim it before sharing.`,
            )
          }
          const content = await readFile(guidePath, 'utf8')
          const updated = await updateOnboardingGuide(
            existing.short_code,
            content,
          )
          return sharedResult(
            'updated',
            updated.share_url,
            updated.short_code,
            false,
          )
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return unavailableResult(
          `Upload didn't go through (${reason}). Fall back to the manual share copy.`,
        )
      }
    }
    const guidePath = join(getOriginalCwd(), GUIDE_FILE_NAME)
    let size: number
    try {
      size = (await stat(guidePath)).size
    } catch (error) {
      if (isENOENT(error)) {
        return unavailableResult(
          `${GUIDE_FILE_NAME} not found in the current directory. Write the guide first.`,
        )
      }
      throw error
    }
    if (size > MAX_GUIDE_BYTES) {
      return unavailableResult(
        `${GUIDE_FILE_NAME} is over ${MAX_GUIDE_BYTES / 1024}KB. Trim it before sharing.`,
      )
    }
    const content = await readFile(guidePath, 'utf8')
    try {
      if (mode === 'update') {
        const target = short_code ?? (await findLatestGuide())?.short_code
        if (target) {
          const updated = await updateOnboardingGuide(target, content)
          return sharedResult(
            'updated',
            updated.share_url,
            updated.short_code,
            true,
          )
        }
      }
      const created = await createOnboardingGuide(content)
      return sharedResult(
        'created',
        created.share_url,
        created.short_code,
        false,
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return unavailableResult(
        `Upload didn't go through (${reason}). Fall back to the manual share copy.`,
      )
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: `[${output.status}] ${output.message}`,
    }
  },
} satisfies ToolDef<InputSchema, Output>)

/** The organization's most recently updated guide, if it has one. */
async function findLatestGuide() {
  const guides = await listOnboardingGuides()
  if (guides.length === 0) return
  return guides.reduce((a, b) => (a.updated_at > b.updated_at ? a : b))
}

function sharedResult(
  status: 'created' | 'updated',
  shareUrl: string,
  shortCode: string,
  withClosingLine: boolean,
) {
  const closing = withClosingLine
    ? `

Close with: "Here's your onboarding guide: ${shareUrl}" followed by the send-to-teammates line.`
    : ''
  return {
    data: {
      status,
      share_url: shareUrl,
      short_code: shortCode,
      message: `Share link ${status}: ${shareUrl} (short_code: ${shortCode})${closing}`,
    },
  }
}

function unavailableResult(message: string) {
  return { data: { status: 'unavailable' as const, message } }
}
