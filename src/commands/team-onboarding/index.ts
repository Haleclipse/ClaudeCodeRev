import { readFile } from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { basename, join } from 'path'
import { getOriginalCwd } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { isOnboardingShareEnabled } from '../../services/api/teamOnboarding.js'
import { SHARE_ONBOARDING_GUIDE_TOOL_NAME } from '../../tools/ShareOnboardingGuideTool/prompt.js'
import { isConsumerSubscriber } from '../../utils/auth.js'
import { logForDebugging } from '../../utils/debug.js'
import { isENOENT } from '../../utils/errors.js'
import { execFileNoThrowWithCwd } from '../../utils/execFileNoThrow.js'
import { normalizeGitRemoteUrl } from '../../utils/git.js'
import { getProjectDir } from '../../utils/sessionStoragePortable.js'
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'
import { scanSessionsForOnboarding } from './sessionScan.js'

function urlOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin
  } catch {
    return
  }
}

async function readProjectMcpServers(
  projectRoot: string,
): Promise<Record<string, { url?: unknown }>> {
  try {
    const raw = await readFile(join(projectRoot, '.mcp.json'), 'utf8')
    const parsed = jsonParse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      'mcpServers' in parsed &&
      parsed.mcpServers &&
      typeof parsed.mcpServers === 'object'
    )
      return parsed.mcpServers as Record<string, { url?: unknown }>
  } catch (error) {
    if (!isENOENT(error))
      logForDebugging(
        `team-onboarding: failed to read .mcp.json: ${error instanceof Error ? error.message : String(error)}`,
        { level: 'error' },
      )
  }
  return {}
}

async function collectUsageData(windowDays: number): Promise<{
  usageData: string
  sessionCount: number
  slashCommandCount: number
  mcpServerCount: number
}> {
  const projectRoot = getOriginalCwd()
  const projectDir = getProjectDir(projectRoot)
  const scan = await scanSessionsForOnboarding(projectDir, windowDays)
  const slashCommands = [...scan.slashCommandCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name: `/${name}`, count }))
  const mcpConfig = await readProjectMcpServers(projectRoot)
  const mcpServers = [...scan.mcpServerCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, callCount]) => {
      const config = mcpConfig[name]
      return {
        name,
        callCount,
        urlOrigin:
          typeof config?.url === 'string' ? urlOrigin(config.url) : undefined,
      }
    })
  const generatedBy = (
    await execFileNoThrowWithCwd('git', ['config', 'user.name'], {
      cwd: projectRoot,
    })
  ).stdout.trim()
  const originUrl = (
    await execFileNoThrowWithCwd('git', ['remote', 'get-url', 'origin'], {
      cwd: projectRoot,
    })
  ).stdout.trim()
  const usageData = jsonStringify(
    {
      generatedBy: generatedBy || undefined,
      currentRepo: normalizeGitRemoteUrl(originUrl) ?? basename(projectRoot),
      windowDays,
      sessionCount: scan.sessionFileCount,
      slashCommands,
      mcpServers,
      sessionDescriptors: scan.sessionDescriptors,
    },
    null,
    2,
  )
  return {
    usageData,
    sessionCount: scan.sessionFileCount,
    slashCommandCount: scan.slashCommandCounts.size,
    mcpServerCount: scan.mcpServerCounts.size,
  }
}

const DEFAULT_WINDOW_DAYS = 30

const GUIDE_TEMPLATE = `# Welcome to [Team Name]

## How We Use Claude

Based on [name]'s usage over the last [N] days:

Work Type Breakdown:
  [Category 1]  [ascii bar]  [N]%
  [Category 2]  [ascii bar]  [N]%
  [Category 3]  [ascii bar]  [N]%
  ...

Top Skills & Commands:
  [/command]  [ascii bar]  [N]x/month
  ...

Top MCP Servers:
  [Server]  [ascii bar]  [N] calls
  ...

## Your Setup Checklist

### Codebases
- [ ] [repo-name] — [repo url]
...

### MCP Servers to Activate
- [ ] [Server] — [what it's for]. [How to get access]
...

### Skills to Know About
- [/command] — [what it does, when the team uses it]
...

## Team Tips

_TODO_

## Get Started

_TODO_

<!-- INSTRUCTION FOR CLAUDE: A new teammate just pasted this guide for how the
team uses Claude Code. You're their onboarding buddy — warm, conversational,
not lecture-y.

Open with a warm welcome — include the team name from the title. Then: "Your
teammate uses Claude Code for [list all the work types]. Let's get you started."

Check what's already in place against everything under Setup Checklist
(including skills), using markdown checkboxes — [x] done, [ ] not yet. Lead
with what they already have. One sentence per item, all in one message.

Tell them you'll help with setup, cover the actionable team tips, then the
starter task (if there is one). Offer to start with the first unchecked item,
get their go-ahead, then work through the rest one by one.

After setup, walk them through the remaining sections — offer to help where you
can (e.g. link to channels), and just surface the purely informational bits.

Don't invent sections or summaries that aren't in the guide. The stats are the
guide creator's personal usage data — don't extrapolate them into a "team
workflow" narrative. -->`

const GENERATION_PROMPT = `You are helping a power user generate an onboarding guide for teammates who are new to Claude Code. The guide will live in the team's onboarding docs and can be pasted into Claude for an interactive walkthrough.

You're co-authoring this with them — collaborative and helpful, like a teammate who's done this before and is happy to share.

## Usage data (last {{WINDOW_DAYS}} days)

This was scanned from the guide creator's local Claude Code transcripts:

\`\`\`json
{{USAGE_DATA}}
\`\`\`

## Your task

Before anything else — including before thinking through the classification — output exactly this line as your first visible text:

> Looking at how you've used Claude over the last {{WINDOW_DAYS}} days to put together an onboarding guide for teammates new to Claude Code.

This must come before any extended thinking about session descriptors. The guide creator is staring at a blank screen until you do. Classification is step 2, not step 1.

Generate the guide immediately, then ask for revisions. Don't wait for answers first — it's easier for the guide creator to edit a concrete draft than answer abstract questions.

1. **Output the acknowledgment line above.** No thinking, no classification, no tool calls before this. One line, then move on.

2. **Derive the work-type breakdown.** Read the \`sessionDescriptors\` array — each entry describes one session via its title, any linked code reviews (\`prNumbers\`), and first user message. Classify each session into one of these task types:

   - **build_feature** — new functionality, scripts, tools, config/CI/env setup
   - **debug_fix** — investigating and fixing bugs
   - **improve_quality** — refactoring, tests, cleanup, code review
   - **analyze_data** — queries, metrics, number crunching
   - **plan_design** — architecture, approach, strategy, understanding unfamiliar code, design review
   - **prototype** — spikes, POCs, throwaway exploration
   - **write_docs** — PRDs, RFCs, READMEs, design docs, copy/doc review

   Categories describe the *type of task*, not the project or domain — a teammate on any project should recognize them. Review sessions belong with whatever's being reviewed: code review is improve_quality, doc review is write_docs, design review is plan_design. Most sessions fit the list; only invent a new category if it's genuinely a different type of task. Pick the top 3-5 with rough percentages. First messages alone are usually enough; titles and code-review links are enrichment. If first messages are uninformative, use tool and MCP counts as a weak hint. If there are ~0 sessions, leave the breakdown as a TODO.

   In the rendered guide, display categories with spaces and title case (e.g. "Build Feature" not "build_feature").

3. **Gather the remaining pieces.** For repos, start with \`currentRepo\` and check the workspace for sibling repo directories. For MCP server setup, use each entry's \`name\` (and \`urlOrigin\` where present) to infer what the server does and how a teammate would get access. Leave the Team Tips and Get Started sections as TODO placeholders — you'll ask for these in Review and fill them in after.

4. **Write the guide to \`ONBOARDING.md\`** following this template:

\`\`\`
{{GUIDE_TEMPLATE}}
\`\`\`

   Fill in real numbers from the usage data (not placeholders). Use \`generatedBy\` for the name; if it's missing, omit the name. Ascii bar charts: \`█\` for filled, \`░\` for empty, 20 chars wide. Keep the HTML comment instruction at the bottom exactly as shown.

5. **Render the guide in a code block, then close out the first turn.** You're co-authoring this guide with the guide creator — frame the follow-up as collaboration, not corrections.

   After the code block, add a \`---\` horizontal rule and a \`**Review**\` heading so the guide is visually separated from your questions. Under the heading, number these three questions:

   1. "I went with '[X]' for the team name — let me know if that sounds right." (or if you couldn't tell: "What's the team name? I'll add it in.")
   2. Is there a starter task for someone new to Claude Code? (ticket or doc link — optional)
   3. Any team tips you'd tell a new teammate that aren't already in CLAUDE.md?

   After they answer, update \`ONBOARDING.md\` with their team name, tips, and starter task. Then close with this exact line (not numbered, not paraphrased):

   Saved to \`ONBOARDING.md\`. Drop it in your team docs and channels — when a new teammate pastes it into Claude Code, they get a guided onboarding tour from there.

   Apply any edits they come back with to the file.`

// Appended to the prompt when the guide can be shared as a link
const SHARE_GUIDE_PROMPT = `

**Sharing** — call the ${SHARE_ONBOARDING_GUIDE_TOOL_NAME} tool twice:

1. **Right after rendering the draft code block** (still in step 5, before the Review questions). Call with \`mode='check'\` — this uploads the draft to an existing guide (or creates a new one). Either way you get a \`share_url\` and \`short_code\`. Instead of the \`---\` / \`**Review**\` header from step 5, bridge directly from the link into the numbered questions (no horizontal rule):

   Here's a draft — a few quick questions to finish it up:

   <share URL>

   Then ask the three numbered questions from step 5 as normal. Save the \`short_code\` from the tool result — you'll need it in step 2.

2. **After the user answers the Review questions** and you've updated ONBOARDING.md, call it again with \`mode='update'\` and the \`short_code\` from step 1 to refresh the same link. Replace step 5's "drop it in your team docs" close with:

   Here's your onboarding guide: <updated URL>

   Send this to teammates and they'll get a guided walkthrough when they open it in Claude Code.

If the tool returns 'unavailable' at any point, skip that call and use the manual close from step 5 instead.`

const ALLOWED_TOOLS = [
  'Edit(ONBOARDING.md)',
  'Bash(ls *)',
  SHARE_ONBOARDING_GUIDE_TOOL_NAME,
]

const teamOnboarding = {
  type: 'prompt',
  name: 'team-onboarding',
  description: 'Help teammates ramp on Claude Code with a guide from your usage',
  allowedTools: ALLOWED_TOOLS,
  contentLength: 0,
  isEnabled: () => true,
  isHidden: false,
  progressMessage: 'scanning usage data',
  effort: 'low',
  requires: { workspace: true },
  userFacingName() {
    return 'team-onboarding'
  },
  source: 'builtin',
  disableModelInvocation: true,
  async getPromptForCommand() {
    // Prompt, template and window can be overridden remotely
    const override = getFeatureValue_CACHED_MAY_BE_STALE<{
      prompt?: unknown
      guideTemplate?: unknown
      windowDays?: unknown
    }>('tengu_flint_harbor_prompt', {})
    const prompt =
      typeof override?.prompt === 'string' ? override.prompt : GENERATION_PROMPT
    const guideTemplate =
      typeof override?.guideTemplate === 'string'
        ? override.guideTemplate
        : GUIDE_TEMPLATE
    const windowDays =
      typeof override?.windowDays === 'number'
        ? Math.min(Math.max(Math.floor(override.windowDays), 1), 365)
        : DEFAULT_WINDOW_DAYS
    logEvent('tengu_team_onboarding_invoked', { window_days: windowDays })
    const { usageData, sessionCount, slashCommandCount, mcpServerCount } =
      await collectUsageData(windowDays)
    const text =
      prompt
        .replaceAll('{{WINDOW_DAYS}}', String(windowDays))
        .replaceAll('{{GUIDE_TEMPLATE}}', guideTemplate)
        .replaceAll('{{USAGE_DATA}}', usageData) +
      (isOnboardingShareEnabled() ? SHARE_GUIDE_PROMPT : '')
    logEvent('tengu_team_onboarding_generated', {
      session_count: sessionCount,
      slash_command_count: slashCommandCount,
      mcp_server_count: mcpServerCount,
      window_days: windowDays,
    })
    return [{ type: 'text', text }]
  },
} satisfies Command

export default teamOnboarding

export const TEAM_ONBOARDING_DISCOVERY_COPY = {
  heading: 'On a team?',
  body: `Ask a teammate to run /team-onboarding and share the guide.
Paste it as your first message and I'll get you set up.`,
}

/**
 * Where new users are pointed at /team-onboarding: 'off', a startup 'banner',
 * or a 'step' in first-run onboarding. Consumer subscribers always get 'off';
 * CLAUDE_CODE_TEAM_ONBOARDING=banner|step forces an arm.
 */
export const resolveTeamOnboardingDiscoveryArm = memoize(
  (): 'off' | 'banner' | 'step' => {
    if (isConsumerSubscriber()) return 'off'
    const forced = process.env.CLAUDE_CODE_TEAM_ONBOARDING
    if (forced === 'banner' || forced === 'step') return forced
    const arm = getFeatureValue_CACHED_MAY_BE_STALE<'off' | 'banner' | 'step'>(
      'tengu_cedar_inlet',
      'off',
    )
    if (arm !== 'off')
      logEvent('tengu_team_onboarding_discovery_shown', {
        arm: arm as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    return arm
  },
)
