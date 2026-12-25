import { readFile, stat } from 'fs/promises'
import { join } from 'path'
import { z } from 'zod/v4'
import { getOriginalCwd } from '../../bootstrap/state.js'
import {
  createOnboardingGuide,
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
      .enum(['check', 'update', 'create'])
      .default('check')
      .describe(
        "'check' (default): upload if no guide exists yet, otherwise report the existing one. 'update': replace the existing guide's content. 'create': always make a new link.",
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>
type Input = z.infer<InputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    status: z.enum(['created', 'updated', 'has_existing', 'unavailable']),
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
  renderToolUseMessage(input: Partial<Input>) {
    return input.mode && input.mode !== 'check' ? input.mode : null
  },
  async call({ mode = 'check' }: Input) {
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
      const existing =
        mode === 'create' ? undefined : await findLatestGuide()
      if (existing && mode === 'check') {
        return {
          data: {
            status: 'has_existing' as const,
            share_url: existing.share_url,
            short_code: existing.short_code,
            message: `A guide already exists for this org at ${existing.share_url}. Ask the user whether to update it (mode: 'update') or create a new link (mode: 'create'), then call this tool again.`,
          },
        }
      }
      if (existing && mode === 'update') {
        const updated = await updateOnboardingGuide(existing.short_code, content)
        return sharedResult('updated', updated.share_url, updated.short_code)
      }
      const created = await createOnboardingGuide(content)
      return sharedResult('created', created.share_url, created.short_code)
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
) {
  return {
    data: {
      status,
      share_url: shareUrl,
      short_code: shortCode,
      message: `Share link ${status}: ${shareUrl}

Close with: "Here's your onboarding guide: ${shareUrl}" followed by the send-to-teammates line.`,
    },
  }
}

function unavailableResult(message: string) {
  return { data: { status: 'unavailable' as const, message } }
}
