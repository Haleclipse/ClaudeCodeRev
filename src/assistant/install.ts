import { randomUUID } from 'crypto'
import { mkdir, readFile, writeFile } from 'fs/promises'
import { join, sep } from 'path'
import { getMemoryBaseDir } from '../memdir/paths.js'
import { withFeatureHealth } from '../services/analytics/featureHealth.js'
// Side-effect import; no visible usage.
import '../utils/cronTasks.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { addFileGlobRuleToGitignore } from '../utils/git/gitignore.js'
import { safeParseJSON } from '../utils/json.js'
import { sanitizePath } from '../utils/path.js'
import { jsonStringify } from '../utils/slowOperations.js'
import assistantTemplate from './templates/assistant.md'
import catchUpTemplate from './templates/catch-up.md'
import userProfileTemplate from './templates/claude-md.md'
import dreamTemplate from './templates/dream.md'
import morningCheckinTemplate from './templates/morning-checkin.md'
import preMeetingCheckinTemplate from './templates/pre-meeting-checkin.md'

const CATCH_UP_TASK_ID = 'catch-up'
const CATCH_UP_CRON = '0 */2 * * *'
const CATCH_UP_PROMPT = '/catch-up'
const MORNING_CHECKIN_TASK_ID = 'morning-checkin'
const MORNING_CHECKIN_PROMPT = '/morning-checkin'
const DREAM_PROMPT = '/dream'
const INITIAL_CATCH_UP_STATE = `{
  "lastRunAt": null,
  "priorities": [],
  "lastSnapshot": {},
  "noiseFloor": {}
}
`

/** A minute between 1:00 and 4:59, every day. */
function randomDreamCron(): string {
  const minutes = 60 + Math.floor(Math.random() * 240)
  return `${minutes % 60} ${Math.floor(minutes / 60)} * * *`
}

/** A minute between 7:00 and 8:59, every day. */
function randomMorningCheckinCron(): string {
  const minutes = 420 + Math.floor(Math.random() * 120)
  return `${minutes % 60} ${Math.floor(minutes / 60)} * * *`
}

/** Replace `{{KEY}}` placeholders; unknown keys are kept as written. */
function fillTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) =>
    key in values ? values[key]! : match,
  )
}

/** Write a file only when it does not exist yet. */
async function writeIfMissing(path: string, content: string): Promise<void> {
  try {
    await writeFile(path, content, { encoding: 'utf8', flag: 'wx' })
  } catch (e) {
    if (getErrnoCode(e) !== 'EEXIST') throw e
  }
}

/**
 * Set up an assistant in `dir`: the agent persona, the skills, the recurring
 * scheduled tasks and the settings. Templates and state files that already
 * exist are left as they are.
 */
export async function scaffoldAssistant(
  dir: string,
  options: {
    permissionMode?: string
    model?: string | null
    assistantName?: string
  } = {},
): Promise<void> {
  return withFeatureHealth('assistant_install', async () => {
    const claudeDir = join(dir, '.claude')
    const agentsDir = join(claudeDir, 'agents')
    const skillsDir = join(claudeDir, 'skills')
    const catchUpDir = join(skillsDir, 'catch-up')
    const morningCheckinDir = join(skillsDir, 'morning-checkin')
    const preMeetingCheckinDir = join(skillsDir, 'pre-meeting-checkin')
    const dreamDir = join(skillsDir, 'dream')
    await mkdir(agentsDir, { recursive: true })
    await mkdir(catchUpDir, { recursive: true })
    await mkdir(morningCheckinDir, { recursive: true })
    await mkdir(preMeetingCheckinDir, { recursive: true })
    await mkdir(dreamDir, { recursive: true })
    await writeIfMissing(join(claudeDir, 'first-run'), '')

    const settingsPath = join(claudeDir, 'settings.json')
    let settings: Record<string, unknown> = {}
    try {
      const raw = await readFile(settingsPath, 'utf8')
      const parsed = safeParseJSON(raw)
      if (parsed && typeof parsed === 'object') {
        settings = parsed as Record<string, unknown>
      }
    } catch (e) {
      if (!isENOENT(e)) throw e
    }
    settings.assistant = true
    if (options.permissionMode) {
      const permissions =
        settings.permissions && typeof settings.permissions === 'object'
          ? settings.permissions
          : {}
      settings.permissions = {
        ...permissions,
        defaultMode: options.permissionMode,
      }
    }
    if (options.model !== undefined) {
      if (options.model === null) {
        delete settings.model
      } else {
        settings.model = options.model
      }
    }
    if (options.assistantName) settings.assistantName = options.assistantName
    await writeFile(
      settingsPath,
      jsonStringify(settings, null, 2) + '\n',
      'utf8',
    )

    const localSettingsPath = join(claudeDir, 'settings.local.json')
    let localSettings: Record<string, unknown> = {}
    try {
      const raw = await readFile(localSettingsPath, 'utf8')
      const parsed = safeParseJSON(raw)
      if (parsed && typeof parsed === 'object') {
        localSettings = parsed as Record<string, unknown>
      }
    } catch (e) {
      if (!isENOENT(e)) throw e
    }
    const memoryDir = join(dir, 'memory')
    if (
      localSettings.assistant !== true ||
      localSettings.defaultView !== 'chat' ||
      localSettings.autoMemoryDirectory !== memoryDir
    ) {
      localSettings.assistant = true
      localSettings.defaultView = 'chat'
      localSettings.autoMemoryDirectory = memoryDir
      await writeFile(
        localSettingsPath,
        jsonStringify(localSettings, null, 2) + '\n',
        'utf8',
      )
      void addFileGlobRuleToGitignore(
        join('.claude', 'settings.local.json'),
        dir,
      )
    }

    const projectMemoryDir = join(
      getMemoryBaseDir(),
      'projects',
      sanitizePath(dir),
      'memory',
    )
    const memoryRoot = projectMemoryDir + sep
    const templateValues = { MEMORY_ROOT: memoryRoot }
    await writeIfMissing(
      join(agentsDir, 'assistant.md'),
      fillTemplate(assistantTemplate, templateValues),
    )
    await writeIfMissing(
      join(claudeDir, 'scheduled_tasks.json'),
      jsonStringify(
        {
          tasks: [
            {
              id: CATCH_UP_TASK_ID,
              cron: CATCH_UP_CRON,
              prompt: CATCH_UP_PROMPT,
              createdAt: Date.now(),
              recurring: true,
              permanent: true,
            },
            {
              id: MORNING_CHECKIN_TASK_ID,
              cron: randomMorningCheckinCron(),
              prompt: MORNING_CHECKIN_PROMPT,
              createdAt: Date.now(),
              recurring: true,
              permanent: true,
            },
            {
              id: randomUUID().slice(0, 8),
              cron: randomDreamCron(),
              prompt: DREAM_PROMPT,
              createdAt: Date.now(),
              recurring: true,
              permanent: true,
            },
          ],
        },
        null,
        2,
      ) + '\n',
    )
    await writeIfMissing(
      join(dreamDir, 'SKILL.md'),
      fillTemplate(dreamTemplate, templateValues),
    )
    await writeIfMissing(join(catchUpDir, 'SKILL.md'), catchUpTemplate)
    await writeIfMissing(
      join(morningCheckinDir, 'SKILL.md'),
      morningCheckinTemplate,
    )
    await writeIfMissing(
      join(preMeetingCheckinDir, 'SKILL.md'),
      preMeetingCheckinTemplate,
    )
    await writeIfMissing(
      join(claudeDir, 'catch-up-state.json'),
      INITIAL_CATCH_UP_STATE,
    )
    await writeIfMissing(
      join(dir, 'CLAUDE.md'),
      fillTemplate(userProfileTemplate, templateValues),
    )
  })
}
