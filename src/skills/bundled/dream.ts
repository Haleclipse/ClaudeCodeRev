import { feature } from 'bun:bundle'
import { getKairosActive, getOriginalCwd } from '../../bootstrap/state.js'
import { getAutoMemPath, isAutoMemoryEnabled } from '../../memdir/paths.js'
import { getFeatureValue_CACHED_WITH_REFRESH } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { recordConsolidation } from '../../services/autoDream/consolidationLock.js'
import { buildConsolidationPrompt } from '../../services/autoDream/consolidationPrompt.js'
import {
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
  CRON_LIST_TOOL_NAME,
  DEFAULT_MAX_AGE_DAYS,
  isKairosCronEnabled,
} from '../../tools/ScheduleCronTool/prompt.js'
import { getProjectDir } from '../../utils/sessionStorage.js'
import { registerBundledSkill } from '../bundledSkills.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const teamMemPaths = feature('TEAMMEM')
  ? (require('../../memdir/teamMemPaths.js') as typeof import('../../memdir/teamMemPaths.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

const SCHEDULE_ARG_RE = /^(nightly|schedule|overnight)\b/i
const CONSOLIDATE_ARG = 'consolidate'
const DREAM_REFRESH_MS = 5 * 60 * 1000

function isDreamEnabled(): boolean {
  return (
    !getKairosActive() &&
    isAutoMemoryEnabled() &&
    getFeatureValue_CACHED_WITH_REFRESH(
      'tengu_kairos_dream',
      false,
      DREAM_REFRESH_MS,
    )
  )
}

function randomNightlyCron(): string {
  const minuteOfNight = Math.floor(Math.random() * 360)
  return `${minuteOfNight % 60} ${Math.floor(minuteOfNight / 60)} * * *`
}

function buildSchedulePrompt(
  memoryRoot: string,
  transcriptDir: string,
  cron: string,
  extra: string,
  teamMemoryEnabled: boolean,
): string {
  const [minute = '0', hour = '3'] = cron.split(' ')
  const h = parseInt(hour, 10)
  const m = parseInt(minute, 10)
  const ampm = h < 12 ? 'am' : 'pm'
  const hour12 = h === 0 ? 12 : h > 12 ? h - 12 : h
  const localTime = `${hour12}:${m.toString().padStart(2, '0')}${ampm}`
  return `# Dream: Schedule Nightly Consolidation

The user wants to set up a recurring nightly memory consolidation job.

**Step 1 — Dedup any existing nightly job**

Call ${CRON_LIST_TOOL_NAME} and check for an existing task with prompt \`"/dream consolidate"\`. If one exists, delete it with ${CRON_DELETE_TOOL_NAME} first so renewal doesn't leave overlapping jobs.

**Step 2 — Schedule**

Call ${CRON_CREATE_TOOL_NAME} with:
- \`cron\`: \`"${cron}"\`
- \`prompt\`: \`"/dream consolidate"\`
- \`recurring\`: true
- \`durable\`: true

(The \`consolidate\` suffix means this prompt won't match SCHEDULING_KEYWORDS when it fires (so it runs the consolidation path), won't exact-match migrateAssistantTasksPermanent()'s \`'/dream'\` check (so it stays non-permanent), and resolves via the primary name on both bundled and disk skills (so it keeps working if the bundled skill is disabled via kill-switch or KAIROS activation).)

**Step 3 — Confirm**

Tell the user:
- /dream will run nightly at ~${localTime} local to consolidate and organize memories
- The schedule persists across sessions (written to .claude/scheduled_tasks.json)
- Recurring tasks auto-expire after ${DEFAULT_MAX_AGE_DAYS} days — re-run \`/dream nightly\` to renew
- Cancel anytime with ${CRON_DELETE_TOOL_NAME} (include the job ID)

**Step 4 — Run an immediate consolidation**

${buildConsolidationPrompt(memoryRoot, transcriptDir, extra, teamMemoryEnabled)}`
}

export function registerDreamSkill(): void {
  registerBundledSkill({
    name: 'dream',
    aliases: ['learn'],
    description:
      'Reflective memory consolidation — review recent activity, synthesize learnings into typed memory files, and prune stale entries.',
    whenToUse:
      'When the user wants Claude to reflect on and consolidate its memories, organize topic files, prune stale entries, or schedule nightly consolidation. Trigger phrases: "dream", "learn", "dream nightly", "consolidate memories", "learn from your experiences", "organize your memories".',
    argumentHint: '[nightly]',
    userInvocable: true,
    context: 'fork',
    isEnabled: isDreamEnabled,
    async getPromptForCommand(args) {
      const memoryRoot = getAutoMemPath()
      const transcriptDir = getProjectDir(getOriginalCwd())
      const teamMemoryEnabled = teamMemPaths?.isTeamMemoryEnabled() ?? false
      let trimmed = args.trim()
      if (trimmed === CONSOLIDATE_ARG) trimmed = ''
      const scheduleMatch = SCHEDULE_ARG_RE.exec(trimmed)
      if (scheduleMatch) {
        const extra = trimmed.slice(scheduleMatch[0].length).trim()
        if (!isKairosCronEnabled()) {
          logEvent('tengu_dream_invoked', {
            mode: 'schedule_unavailable' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          return [
            {
              type: 'text',
              text: 'Scheduling is not available in this environment. Tell the user they can run `/dream` without arguments to consolidate memories now. Do not call any tools.',
            },
          ]
        }
        const cron = randomNightlyCron()
        const [minute = '0', hour = '0'] = cron.split(' ')
        logEvent('tengu_dream_invoked', {
          mode: 'schedule' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          cron_hour: parseInt(hour, 10),
          cron_minute: parseInt(minute, 10),
          team_memory_enabled: teamMemoryEnabled,
        })
        return [
          {
            type: 'text',
            text: buildSchedulePrompt(
              memoryRoot,
              transcriptDir,
              cron,
              extra,
              teamMemoryEnabled,
            ),
          },
        ]
      }
      logEvent('tengu_dream_invoked', {
        mode: 'consolidate' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        has_args: trimmed.length > 0,
        team_memory_enabled: teamMemoryEnabled,
      })
      void recordConsolidation()
      return [
        {
          type: 'text',
          text: buildConsolidationPrompt(
            memoryRoot,
            transcriptDir,
            trimmed,
            teamMemoryEnabled,
          ),
        },
      ]
    },
  })
}
