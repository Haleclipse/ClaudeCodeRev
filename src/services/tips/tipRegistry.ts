import chalk from 'chalk'
import { readFile, stat } from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { getCwd } from 'src/utils/cwd.js'
import { logForDebugging } from 'src/utils/debug.js'
import { fileHistoryEnabled } from 'src/utils/fileHistory.js'
import {
  getInitialSettings,
  getSettings_DEPRECATED,
} from 'src/utils/settings/settings.js'
import { isBridgeEnabled } from '../../bridge/bridgeEnabled.js'
import { shouldOfferTerminalSetup } from '../../commands/terminalSetup/terminalSetup.js'
import { getDesktopUpsellConfig } from '../../components/DesktopUpsell/DesktopUpsellStartup.js'
import { color } from '../../components/design-system/color.js'
import { isFullscreenUpsellEnabled } from '../../components/LogoV2/FullscreenUpsell.js'
import { getShortcutDisplay } from '../../keybindings/shortcutFormat.js'
import { isKairosCronEnabled } from '../../tools/ScheduleCronTool/prompt.js'
import {
  is1PApiCustomer,
  isClaudeAISubscriber,
  isMaxSubscriber,
} from '../../utils/auth.js'
import { countConcurrentSessions } from '../../utils/concurrentSessions.js'
import {
  getGlobalConfig,
  getRemoteControlAtStartup,
} from '../../utils/config.js'
import { isDesktopInstalled } from '../../utils/desktopDeepLink.js'
import { env } from '../../utils/env.js'
import { isEnvTruthy, isRunningOnHomespace } from '../../utils/envUtils.js'
import { cacheKeys } from '../../utils/fileStateCache.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { getWorktreeCount } from '../../utils/git.js'
import { createHyperlink } from '../../utils/hyperlink.js'
import {
  detectRunningIDEsCached,
  getSortedIdeLockfiles,
  isCursorInstalled,
  isSupportedTerminal,
  isSupportedVSCodeTerminal,
  isVSCodeInstalled,
  isWindsurfInstalled,
} from '../../utils/ide.js'
import { loadMarkdownFilesForSubdir } from '../../utils/markdownConfigLoader.js'
import {
  getUserSpecifiedModelSetting,
} from '../../utils/model/model.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from '../../utils/model/providers.js'
import { getPlatform } from '../../utils/platform.js'
import { isPluginInstalled } from '../../utils/plugins/installedPluginsManager.js'
import {
  getMarketplaceCacheOnly,
  loadKnownMarketplacesConfigSafe,
} from '../../utils/plugins/marketplaceManager.js'
import { OFFICIAL_MARKETPLACE_NAME } from '../../utils/plugins/officialMarketplace.js'
import {
  getCurrentSessionAgentColor,
  isCustomTitleEnabled,
} from '../../utils/sessionStorage.js'
import { withTimeout } from '../../utils/sleep.js'
import { isVoiceModeEnabled } from '../../voice/voiceModeEnabled.js'
import { logFeatureSad } from '../analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import {
  checkCachedPassesEligibility,
  formatCreditAmount,
  getCachedReferrerReward,
} from '../api/referral.js'
import { isPushNotifUpsellRelevant } from './remoteControlUpsell.js'
import { shouldExcludeDefaultTips } from './spinnerTipsOverride.js'
import {
  formatTeamArtifactTip,
  getUnseenTeamArtifacts,
  logTeamArtifactTipShown,
  markTeamArtifactsSeen,
} from './teamArtifacts.js'
import { getSessionsSinceLastShown } from './tipHistory.js'
import type { Tip, TipContext } from './types.js'

let _isOfficialMarketplaceInstalledCache: boolean | undefined
async function isOfficialMarketplaceInstalled(): Promise<boolean> {
  if (_isOfficialMarketplaceInstalledCache !== undefined) {
    return _isOfficialMarketplaceInstalledCache
  }
  const config = await loadKnownMarketplacesConfigSafe()
  _isOfficialMarketplaceInstalledCache = OFFICIAL_MARKETPLACE_NAME in config
  return _isOfficialMarketplaceInstalledCache
}

async function isMarketplacePluginRelevant(
  pluginName: string,
  context: TipContext | undefined,
  signals: {
    filePath?: RegExp
    cli?: string[]
    // A dependency named in a manifest file read this session
    manifestDep?: { file: RegExp; pattern: RegExp }[]
  },
): Promise<boolean> {
  if (!(await isOfficialMarketplaceInstalled())) {
    return false
  }
  if (isPluginInstalled(`${pluginName}@${OFFICIAL_MARKETPLACE_NAME}`)) {
    return false
  }
  const { bashTools } = context ?? {}
  if (signals.cli && bashTools?.size) {
    if (signals.cli.some(cmd => bashTools.has(cmd))) {
      return true
    }
  }
  const readFileState = context?.readFileState
  const readFiles = readFileState ? cacheKeys(readFileState) : []
  if (signals.filePath && readFiles.some(fp => signals.filePath!.test(fp))) {
    return true
  }
  if (signals.manifestDep && readFileState && readFiles.length > 0) {
    const states = new Map(readFileState.entries())
    const scan = (async () => {
      for (const { file, pattern } of signals.manifestDep!) {
        for (const filePath of readFiles) {
          if (!file.test(filePath)) continue
          try {
            const state = states.get(filePath)
            // Use the cached content only when it is the whole file
            let content =
              state &&
              state.limit === undefined &&
              (state.offset ?? 1) <= 1 &&
              !state.isPartialView
                ? state.content
                : undefined
            if (!content) {
              if ((await stat(filePath)).size > 512 * 1024) continue
              content = await readFile(filePath, 'utf8')
            }
            if (pattern.test(content)) return true
          } catch {}
        }
      }
      return false
    })()
    if (await withTimeout(scan, 50, 'manifestDep scan').catch(() => false)) {
      return true
    }
  }
  return false
}

// Built once per process
let _marketplaceRelevanceTipsCache: Tip[] | undefined

/**
 * One tip per official marketplace plugin whose `relevance.signals` name what
 * to look for in the session, except those the built-in tips already cover.
 */
async function getMarketplaceRelevanceTips(): Promise<Tip[]> {
  if (_marketplaceRelevanceTipsCache !== undefined) {
    return _marketplaceRelevanceTipsCache
  }
  if (!(await isOfficialMarketplaceInstalled())) {
    _marketplaceRelevanceTipsCache = []
    return _marketplaceRelevanceTipsCache
  }
  const marketplace = await getMarketplaceCacheOnly(
    OFFICIAL_MARKETPLACE_NAME,
  ).catch(() => null)
  if (!marketplace) {
    _marketplaceRelevanceTipsCache = []
    return _marketplaceRelevanceTipsCache
  }
  const tips: Tip[] = []
  for (const plugin of marketplace.plugins) {
    const relevance = plugin.relevance
    if (
      !relevance?.signals ||
      (!relevance.signals.cli?.length &&
        !relevance.signals.filePath &&
        !relevance.signals.manifestDeps?.length)
    ) {
      continue
    }
    let filePath: RegExp | undefined
    let manifestDep: { file: RegExp; pattern: RegExp }[] | undefined
    try {
      if (relevance.signals.filePath) {
        filePath = new RegExp(relevance.signals.filePath, 'i')
      }
      if (relevance.signals.manifestDeps?.length) {
        manifestDep = relevance.signals.manifestDeps.map(dep => ({
          file: new RegExp(dep.file, 'i'),
          pattern: new RegExp(dep.pattern),
        }))
      }
    } catch (error) {
      logForDebugging(
        `Skipping marketplace tip for "${plugin.name}": invalid RegExp in relevance.signals: ${error}`,
        { level: 'warn' },
      )
      continue
    }
    if (externalTips.some(tip => tip.id === `${plugin.name}-plugin`)) continue
    const signals = { cli: relevance.signals.cli, filePath, manifestDep }
    const topic =
      relevance.topic ??
      plugin.name
        .split('-')
        .map(part =>
          part ? part.charAt(0).toUpperCase() + part.slice(1) : part,
        )
        .join('-')
    tips.push({
      id: `marketplace-plugin:${plugin.name}`,
      providerAgnostic: true,
      cooldownSessions: 3,
      content: async context => {
        const highlight = color('suggestion', context.theme)
        return `Working with ${topic}? Install the ${plugin.name} plugin:
${highlight(`/plugin install ${plugin.name}@${OFFICIAL_MARKETPLACE_NAME}`)}`
      },
      isRelevant: async context =>
        isMarketplacePluginRelevant(plugin.name, context, signals),
    })
  }
  _marketplaceRelevanceTipsCache = tips
  return _marketplaceRelevanceTipsCache
}

async function hasUserDefined(kind: 'skills' | 'agents'): Promise<boolean> {
  try {
    return (await loadMarkdownFilesForSubdir(kind, getCwd())).length > 0
  } catch (error) {
    logForDebugging(`hasUserDefined(${kind}) failed: ${error}`)
    return false
  }
}

const isDesktopInstalledMemo = memoize(isDesktopInstalled)

const externalTips: Tip[] = [
  {
    id: 'team-artifacts',
    priority: 4,
    content: async () => {
      const unseen = await getUnseenTeamArtifacts()
      logTeamArtifactTipShown(unseen)
      void markTeamArtifactsSeen()
      return formatTeamArtifactTip(unseen)
    },
    cooldownSessions: 1,
    isRelevant: async () => {
      if (
        !getFeatureValue_CACHED_MAY_BE_STALE('tengu_tussock_oriole', false)
      ) {
        return false
      }
      // A scan that is slow or fails leaves the tip out
      const unseen = await withTimeout(
        getUnseenTeamArtifacts(),
        50,
        'team-artifact scan',
      ).catch(error => {
        logFeatureSad(
          'tips_team_artifact_show',
          error instanceof Error && error.message.includes('team-artifact scan')
            ? 'is_relevant_timeout'
            : 'is_relevant_error',
        )
        return null
      })
      return unseen !== null && unseen.length > 0
    },
  },
  {
    id: 'powerup-onboarding',
    priority: 3,
    providerAgnostic: true,
    content: async ctx => {
      return `New to Claude Code? Run ${color('suggestion', ctx.theme)('/powerup')} for a quick interactive tutorial`
    },
    cooldownSessions: 1,
    async isRelevant() {
      const config = getGlobalConfig()
      if (config.numStartups >= 10) return false
      if (config.powerupsUnlocked?.length) return false
      return getFeatureValue_CACHED_MAY_BE_STALE('tengu_alder_compass', false)
    },
  },
  {
    id: 'new-user-warmup',
    priority: 2,
    providerAgnostic: true,
    content: async () =>
      `Start with small features or bug fixes, tell Claude to propose a plan, and verify its suggested edits`,
    cooldownSessions: 3,
    async isRelevant() {
      const config = getGlobalConfig()
      return config.numStartups < 10
    },
  },
  {
    id: 'plan-mode-for-complex-tasks',
    priority: 2,
    providerAgnostic: true,
    content: async () =>
      `Use Plan Mode to prepare for a complex request before making changes. Press ${getShortcutDisplay('chat:cycleMode', 'Chat', 'shift+tab')} twice to enable.`,
    cooldownSessions: 5,
    isRelevant: async () => {
      if (process.env.USER_TYPE === 'ant') return false
      const config = getGlobalConfig()
      // Show to users who haven't used plan mode recently (7+ days)
      const daysSinceLastUse = config.lastPlanModeUse
        ? (Date.now() - config.lastPlanModeUse) / (1000 * 60 * 60 * 24)
        : Infinity
      return daysSinceLastUse > 7
    },
  },
  {
    id: 'default-permission-mode-config',
    providerAgnostic: true,
    content: async () =>
      `Use /config to change your default permission mode (including Plan Mode)`,
    cooldownSessions: 10,
    isRelevant: async () => {
      try {
        const config = getGlobalConfig()
        const settings = getSettings_DEPRECATED()
        // Show if they've used plan mode but haven't set a default
        const hasUsedPlanMode = Boolean(config.lastPlanModeUse)
        const hasDefaultMode = Boolean(settings?.permissions?.defaultMode)
        return hasUsedPlanMode && !hasDefaultMode
      } catch (error) {
        logForDebugging(
          `Failed to check default-permission-mode-config tip relevance: ${error}`,
          { level: 'warn' },
        )
        return false
      }
    },
  },
  {
    id: 'git-worktrees',
    providerAgnostic: true,
    content: async () =>
      'Use git worktrees to run multiple Claude sessions in parallel.',
    cooldownSessions: 10,
    isRelevant: async () => {
      try {
        const config = getGlobalConfig()
        const worktreeCount = await getWorktreeCount()
        return worktreeCount <= 1 && config.numStartups > 50
      } catch (_) {
        return false
      }
    },
  },
  {
    id: 'color-when-multi-clauding',
    providerAgnostic: true,
    content: async () =>
      'Running multiple Claude sessions? Use /color and /rename to tell them apart at a glance.',
    cooldownSessions: 10,
    isRelevant: async () => {
      if (getCurrentSessionAgentColor()) return false
      const count = await countConcurrentSessions()
      return count >= 2
    },
  },
  {
    id: 'terminal-setup',
    providerAgnostic: true,
    content: async () =>
      env.terminal === 'Apple_Terminal'
        ? 'Run /terminal-setup to enable convenient terminal integration like Option + Enter for new line and more'
        : 'Run /terminal-setup to enable convenient terminal integration like Shift + Enter for new line and more',
    cooldownSessions: 10,
    async isRelevant() {
      if (!shouldOfferTerminalSetup()) return false
      const config = getGlobalConfig()
      if (env.terminal === 'Apple_Terminal') {
        return !config.optionAsMetaKeyInstalled
      }
      return !config.shiftEnterKeyBindingInstalled
    },
  },
  {
    id: 'shift-enter',
    providerAgnostic: true,
    content: async () =>
      env.terminal === 'Apple_Terminal'
        ? 'Press Option+Enter to send a multi-line message'
        : 'Press Shift+Enter to send a multi-line message',
    cooldownSessions: 10,
    async isRelevant() {
      const config = getGlobalConfig()
      return Boolean(
        (env.terminal === 'Apple_Terminal'
          ? config.optionAsMetaKeyInstalled
          : config.shiftEnterKeyBindingInstalled) && config.numStartups > 3,
      )
    },
  },
  {
    id: 'shift-enter-setup',
    providerAgnostic: true,
    content: async () =>
      env.terminal === 'Apple_Terminal'
        ? 'Run /terminal-setup to enable Option+Enter for new lines'
        : 'Run /terminal-setup to enable Shift+Enter for new lines',
    cooldownSessions: 10,
    async isRelevant() {
      if (!shouldOfferTerminalSetup()) {
        return false
      }
      const config = getGlobalConfig()
      return !(env.terminal === 'Apple_Terminal'
        ? config.optionAsMetaKeyInstalled
        : config.shiftEnterKeyBindingInstalled)
    },
  },
  {
    id: 'memory-command',
    providerAgnostic: true,
    content: async () => 'Use /memory to view and manage Claude memory',
    cooldownSessions: 15,
    async isRelevant() {
      const config = getGlobalConfig()
      return config.memoryUsageCount <= 0
    },
  },
  {
    id: 'theme-command',
    providerAgnostic: true,
    content: async () => 'Use /theme to change the color theme',
    cooldownSessions: 20,
    isRelevant: async () => true,
  },
  {
    id: 'colorterm-truecolor',
    providerAgnostic: true,
    content: async () =>
      'Try setting environment variable COLORTERM=truecolor for richer colors',
    cooldownSessions: 30,
    isRelevant: async () => !process.env.COLORTERM && chalk.level < 3,
  },
  {
    id: 'powershell-tool-env',
    providerAgnostic: true,
    content: async () =>
      'Set CLAUDE_CODE_USE_POWERSHELL_TOOL=1 to enable the PowerShell tool (preview)',
    cooldownSessions: 10,
    isRelevant: async () =>
      getPlatform() === 'windows' &&
      process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL === undefined,
  },
  {
    id: 'status-line',
    providerAgnostic: true,
    content: async () =>
      'Use /statusline to set up a custom status line that will display beneath the input box',
    cooldownSessions: 25,
    isRelevant: async () => getSettings_DEPRECATED().statusLine === undefined,
  },
  {
    id: 'prompt-queue',
    providerAgnostic: true,
    content: async () =>
      'Hit Enter to queue up additional messages while Claude is working.',
    cooldownSessions: 5,
    async isRelevant() {
      const config = getGlobalConfig()
      return config.promptQueueUseCount <= 3
    },
  },
  {
    id: 'enter-to-steer-in-relatime',
    providerAgnostic: true,
    content: async () =>
      'Send messages to Claude while it works to steer Claude in real-time',
    cooldownSessions: 20,
    isRelevant: async () => true,
  },
  {
    id: 'todo-list',
    providerAgnostic: true,
    content: async () =>
      'Ask Claude to create a todo list when working on complex tasks to track progress and remain on track',
    cooldownSessions: 20,
    isRelevant: async () => true,
  },
  {
    id: 'vscode-command-install',
    providerAgnostic: true,
    content: async () =>
      `Open the Command Palette (Cmd+Shift+P) and run "Shell Command: Install '${env.terminal === 'vscode' ? 'code' : env.terminal}' command in PATH" to enable IDE integration`,
    cooldownSessions: 0,
    async isRelevant() {
      // Only show this tip if we're in a VS Code-style terminal
      if (!isSupportedVSCodeTerminal()) {
        return false
      }
      if (getPlatform() !== 'macos') {
        return false
      }

      // Check if the relevant command is available
      switch (env.terminal) {
        case 'vscode':
          return !(await isVSCodeInstalled())
        case 'cursor':
          return !(await isCursorInstalled())
        case 'windsurf':
          return !(await isWindsurfInstalled())
        default:
          return false
      }
    },
  },
  {
    id: 'ide-upsell-external-terminal',
    providerAgnostic: true,
    content: async () => 'Connect Claude to your IDE · /ide',
    cooldownSessions: 4,
    async isRelevant() {
      if (isSupportedTerminal()) {
        return false
      }

      // Use lockfiles as a (quicker) signal for running IDEs
      const lockfiles = await getSortedIdeLockfiles()
      if (lockfiles.length !== 0) {
        return false
      }

      const runningIDEs = await detectRunningIDEsCached()
      return runningIDEs.length > 0
    },
  },
  {
    id: 'install-github-app',
    content: async () =>
      'Run /install-github-app to tag @claude right from your Github issues and PRs',
    cooldownSessions: 10,
    isRelevant: async () => !getGlobalConfig().githubActionSetupCount,
  },
  {
    id: 'install-slack-app',
    content: async () => 'Run /install-slack-app to use Claude in Slack',
    cooldownSessions: 10,
    isRelevant: async () => !getGlobalConfig().slackAppInstallCount,
  },
  {
    id: 'permissions',
    providerAgnostic: true,
    content: async () =>
      'Use /permissions to pre-approve and pre-deny bash, edit, and MCP tools',
    cooldownSessions: 10,
    async isRelevant() {
      const config = getGlobalConfig()
      return config.numStartups > 10
    },
  },
  {
    id: 'drag-and-drop-images',
    providerAgnostic: true,
    content: async () =>
      'Did you know you can drag and drop image files into your terminal?',
    cooldownSessions: 10,
    isRelevant: async () => !env.isSSH(),
  },
  {
    id: 'paste-images-mac',
    providerAgnostic: true,
    content: async () =>
      'Paste images into Claude Code using control+v (not cmd+v!)',
    cooldownSessions: 10,
    isRelevant: async () => getPlatform() === 'macos',
  },
  {
    id: 'double-esc',
    providerAgnostic: true,
    content: async () =>
      'Double-tap esc to rewind the conversation to a previous point in time',
    cooldownSessions: 10,
    isRelevant: async () => !fileHistoryEnabled(),
  },
  {
    id: 'double-esc-code-restore',
    providerAgnostic: true,
    content: async () =>
      'Double-tap esc to rewind the code and/or conversation to a previous point in time',
    cooldownSessions: 10,
    isRelevant: async () => fileHistoryEnabled(),
  },
  {
    id: 'continue',
    providerAgnostic: true,
    content: async () =>
      'Run claude --continue or claude --resume to resume a conversation',
    cooldownSessions: 10,
    isRelevant: async () => true,
  },
  {
    id: 'rename-conversation',
    providerAgnostic: true,
    content: async () =>
      'Name your conversations with /rename to find them easily in /resume later',
    cooldownSessions: 15,
    isRelevant: async () =>
      isCustomTitleEnabled() && getGlobalConfig().numStartups > 10,
  },
  {
    id: 'custom-commands',
    providerAgnostic: true,
    content: async () =>
      'Create skills by adding .md files to .claude/skills/ in your project or ~/.claude/skills/ for skills that work in any project',
    cooldownSessions: 15,
    async isRelevant() {
      const config = getGlobalConfig()
      return config.numStartups > 10 && !(await hasUserDefined('skills'))
    },
  },
  {
    id: 'shift-tab',
    providerAgnostic: true,
    content: async () =>
      process.env.USER_TYPE === 'ant'
        ? `Hit ${getShortcutDisplay('chat:cycleMode', 'Chat', 'shift+tab')} to cycle between default mode and auto mode`
        : `Hit ${getShortcutDisplay('chat:cycleMode', 'Chat', 'shift+tab')} to cycle between default mode, auto-accept edit mode, and plan mode`,
    cooldownSessions: 10,
    isRelevant: async () => true,
  },
  {
    id: 'image-paste',
    providerAgnostic: true,
    content: async () =>
      `Use ${getShortcutDisplay('chat:imagePaste', 'Chat', 'ctrl+v')} to paste images from your clipboard`,
    cooldownSessions: 20,
    isRelevant: async () => true,
  },
  {
    id: 'custom-agents',
    providerAgnostic: true,
    content: async () =>
      'Use /agents to optimize specific tasks. Eg. Software Architect, Code Writer, Code Reviewer',
    cooldownSessions: 15,
    async isRelevant() {
      const config = getGlobalConfig()
      return config.numStartups > 5 && !(await hasUserDefined('agents'))
    },
  },
  {
    id: 'agent-flag',
    providerAgnostic: true,
    content: async () =>
      'Use --agent <agent_name> to directly start a conversation with a subagent',
    cooldownSessions: 15,
    async isRelevant() {
      const config = getGlobalConfig()
      return config.numStartups > 5 && (await hasUserDefined('agents'))
    },
  },
  {
    id: 'desktop-app',
    content: async () =>
      'Run Claude Code locally or remotely using the Claude desktop app: clau.de/desktop',
    cooldownSessions: 15,
    isRelevant: async () =>
      getPlatform() !== 'linux' && !(await isDesktopInstalledMemo()),
  },
  {
    id: 'desktop-shortcut',
    content: async ctx => {
      const blue = color('suggestion', ctx.theme)
      return `Continue your session in Claude Code Desktop with ${blue('/desktop')}`
    },
    cooldownSessions: 15,
    isRelevant: async () => {
      if (!getDesktopUpsellConfig().enable_shortcut_tip) return false
      return (
        process.platform === 'darwin' ||
        (process.platform === 'win32' && process.arch === 'x64')
      )
    },
  },
  {
    id: 'web-app',
    content: async () =>
      'Run tasks in the cloud while you keep coding locally · clau.de/web',
    cooldownSessions: 15,
    isRelevant: async () => true,
  },
  {
    id: 'remote-control',
    content: async ctx => {
      const blue = color('suggestion', ctx.theme)
      return `Control this session from ${createHyperlink('https://claude.com/download#mobile', 'the Claude mobile app', { themeName: ctx.theme })} · run ${blue('/remote-control')}`
    },
    cooldownSessions: 15,
    isRelevant: async () =>
      isBridgeEnabled() &&
      !getGlobalConfig().hasUsedRemoteControl &&
      !getRemoteControlAtStartup(),
  },
  {
    id: 'push-notif',
    content: async ctx => {
      return `Get pinged on your phone when long tasks finish · enable push notifications in ${color('suggestion', ctx.theme)('/config')}`
    },
    cooldownSessions: 15,
    isRelevant: async () => isPushNotifUpsellRelevant(),
  },
  {
    id: 'voice-mode',
    content: async () => 'Use /voice to enable push-to-talk dictation',
    cooldownSessions: 10,
    isRelevant: async () =>
      isVoiceModeEnabled() &&
      getInitialSettings().voiceEnabled === undefined &&
      !isRunningOnHomespace() &&
      !isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
      !env.isSSH(),
  },
  {
    id: 'no-flicker',
    providerAgnostic: true,
    content: async () =>
      'Try smoother rendering, lower memory usage, mouse support, and better formatting of copied text · /tui fullscreen',
    cooldownSessions: 10,
    isRelevant: async () =>
      !isFullscreenEnvEnabled() && isFullscreenUpsellEnabled(),
  },
  {
    id: 'console-api-key',
    content: async ctx => {
      return `Build your AI product with Claude API. Run ${color('suggestion', ctx.theme)('/claude-api')} to get started`
    },
    cooldownSessions: 15,
    isRelevant: async () => {
      if (!isClaudeAISubscriber() || !isMaxSubscriber()) return false
      const config = getGlobalConfig()
      if (config.primaryApiKey) return false
      if (config.customApiKeyResponses?.approved?.length) return false
      if (process.env.ANTHROPIC_API_KEY) return false
      if (config.numStartups <= 10) return false
      return (
        getFeatureValue_CACHED_MAY_BE_STALE<string>('tengu_kestrel_arch', 'off') ===
        'on'
      )
    },
  },
  {
    id: 'opusplan-mode-reminder',
    providerAgnostic: true,
    content: async () =>
      `Your default model setting is Opus Plan Mode. Press ${getShortcutDisplay('chat:cycleMode', 'Chat', 'shift+tab')} twice to activate Plan Mode and plan with Claude Opus.`,
    cooldownSessions: 2,
    async isRelevant() {
      if (process.env.USER_TYPE === 'ant') return false
      const config = getGlobalConfig()
      const modelSetting = getUserSpecifiedModelSetting()
      const hasOpusPlanMode = modelSetting === 'opusplan'
      // Show reminder if they have Opus Plan Mode and haven't used plan mode recently (3+ days)
      const daysSinceLastUse = config.lastPlanModeUse
        ? (Date.now() - config.lastPlanModeUse) / (1000 * 60 * 60 * 24)
        : Infinity
      return hasOpusPlanMode && daysSinceLastUse > 3
    },
  },
  {
    id: 'frontend-design-plugin',
    priority: 1,
    providerAgnostic: true,
    content: async ctx => {
      const blue = color('suggestion', ctx.theme)
      return `Working with HTML/CSS? Install the frontend-design plugin:\n${blue(`/plugin install frontend-design@${OFFICIAL_MARKETPLACE_NAME}`)}`
    },
    cooldownSessions: 3,
    isRelevant: async context =>
      isMarketplacePluginRelevant('frontend-design', context, {
        filePath: /\.(html|css|htm)$/i,
      }),
  },
  {
    id: 'vercel-plugin',
    priority: 1,
    providerAgnostic: true,
    content: async ctx => {
      const blue = color('suggestion', ctx.theme)
      return `Working with Vercel? Install the vercel plugin:\n${blue(`/plugin install vercel@${OFFICIAL_MARKETPLACE_NAME}`)}`
    },
    cooldownSessions: 3,
    isRelevant: async context =>
      isMarketplacePluginRelevant('vercel', context, {
        filePath: /(?:^|[/\\])vercel\.json$/i,
        cli: ['vercel'],
      }),
  },
  {
    id: 'stripe-plugin',
    priority: 1,
    providerAgnostic: true,
    content: async ctx => {
      const blue = color('suggestion', ctx.theme)
      return `Working with Stripe? Install the stripe plugin:\n${blue(`/plugin install stripe@${OFFICIAL_MARKETPLACE_NAME}`)}`
    },
    cooldownSessions: 3,
    isRelevant: async context =>
      isMarketplacePluginRelevant('stripe', context, {
        cli: ['stripe'],
        manifestDep: [
          {
            file: /(?:^|[/\\])package\.json$/i,
            pattern: /"stripe"\s*:|"@stripe\//,
          },
          {
            file: /(?:^|[/\\])(?:requirements[^/\\]*\.txt|Pipfile)$/i,
            pattern: /^\s*stripe\b/im,
          },
          {
            file: /(?:^|[/\\])pyproject\.toml$/i,
            pattern: /(?:^|[\s"',[])stripe["']?\s*[=>~]/im,
          },
          {
            file: /(?:^|[/\\])Gemfile$/i,
            pattern: /gem\s+['"]stripe['"]/,
          },
          {
            file: /(?:^|[/\\])go\.mod$/i,
            pattern: /github\.com\/stripe\/stripe-go/,
          },
          {
            file: /(?:^|[/\\])composer\.json$/i,
            pattern: /"stripe\/stripe-php"/,
          },
          {
            file: /(?:\.csproj|(?:^|[/\\])Directory\.Packages\.props)$/i,
            pattern: /Include="Stripe\.net"/i,
          },
          {
            file: /(?:^|[/\\])(?:pom\.xml|build\.gradle(?:\.kts)?)$/i,
            pattern: /com\.stripe/,
          },
        ],
      }),
  },
  {
    id: 'subagent-fanout-nudge',
    providerAgnostic: true,
    content: async ctx => {
      return `Say ${color('suggestion', ctx.theme)('"fan out subagents"')} and Claude sends a team. Each one digs deep so nothing gets missed.`
    },
    cooldownSessions: 3,
    isRelevant: async () => {
      if (!isClaudeAISubscriber()) return true
      return getFeatureValue_CACHED_MAY_BE_STALE('tengu_dune_wren', false)
    },
  },
  {
    id: 'loop-command-nudge',
    providerAgnostic: true,
    content: async ctx => {
      return `${color('suggestion', ctx.theme)('/loop')} runs any prompt on a recurring schedule. Great for monitoring deploys, babysitting PRs, or polling status.`
    },
    cooldownSessions: 3,
    isRelevant: async () => {
      if (!isKairosCronEnabled()) return false
      if (!isClaudeAISubscriber()) return true
      return getFeatureValue_CACHED_MAY_BE_STALE('tengu_garnet_finch', false)
    },
  },
  {
    id: 'goal-command-nudge',
    content: async ctx => {
      const blue = color('suggestion', ctx.theme)
      // First-party API customers always get the original copy
      if (is1PApiCustomer()) {
        return `Set an objective with ${blue('/goal')} — Claude keeps working until it's met`
      }
      switch (
        getFeatureValue_CACHED_MAY_BE_STALE<
          'off' | 'copy_orig' | 'copy_a' | 'copy_b'
        >('tengu_pewter_lark', 'off')
      ) {
        case 'copy_orig':
          return `Set an objective with ${blue('/goal')} — Claude keeps working until it's met`
        case 'copy_b':
          return `Use ${blue('/goal all tests pass')} and Claude keeps going until they do. Step away and come back to a finished task.`
        default:
          return `${blue('/goal')} keeps Claude working until a condition is met. Good for "tests pass", "build succeeds", or long refactors.`
      }
    },
    cooldownSessions: 3,
    isRelevant: async () => {
      if (is1PApiCustomer()) return true
      if (!isClaudeAISubscriber()) return false
      return (
        getFeatureValue_CACHED_MAY_BE_STALE<
          'off' | 'copy_orig' | 'copy_a' | 'copy_b'
        >('tengu_pewter_lark', 'off') !== 'off'
      )
    },
  },
  {
    id: 'guest-passes',
    content: async ctx => {
      const claude = color('claude', ctx.theme)
      const reward = getCachedReferrerReward()
      return reward
        ? `Share Claude Code and earn ${claude(formatCreditAmount(reward))} in usage credits · ${claude('/passes')}`
        : `You have free guest passes to share · ${claude('/passes')}`
    },
    cooldownSessions: 3,
    isRelevant: async () => {
      const config = getGlobalConfig()
      if (config.hasVisitedPasses) {
        return false
      }
      const { eligible } = checkCachedPassesEligibility()
      return eligible
    },
  },
  {
    id: 'feedback-command',
    content: async () => 'Use /feedback to help us improve!',
    cooldownSessions: 15,
    async isRelevant() {
      if (process.env.USER_TYPE === 'ant') {
        return false
      }
      const config = getGlobalConfig()
      return config.numStartups > 5
    },
  },
]
const internalOnlyTips: Tip[] =
  process.env.USER_TYPE === 'ant'
    ? [
        {
          id: 'important-claudemd',
          content: async () =>
            '[ANT-ONLY] Use "IMPORTANT:" prefix for must-follow CLAUDE.md rules',
          cooldownSessions: 30,
          isRelevant: async () => true,
        },
        {
          id: 'skillify',
          content: async () =>
            '[ANT-ONLY] Use /skillify at the end of a workflow to turn it into a reusable skill',
          cooldownSessions: 15,
          isRelevant: async () => true,
        },
      ]
    : []

function getCustomTips(): Tip[] {
  const settings = getInitialSettings()
  const override = settings.spinnerTipsOverride
  if (!override?.tips?.length) return []

  return override.tips.map((content, i) => ({
    id: `custom-tip-${i}`,
    content: async () => content,
    cooldownSessions: 0,
    isRelevant: async () => true,
  }))
}

export async function getRelevantTips(context?: TipContext): Promise<Tip[]> {
  const settings = getInitialSettings()
  const customTips = getCustomTips()

  // If excludeDefault is true and there are custom tips, skip built-in tips entirely
  if (shouldExcludeDefaultTips(settings.spinnerTipsOverride)) {
    return customTips
  }

  // Otherwise, filter built-in tips as before and combine with custom
  const builtInTips = [
    ...externalTips,
    ...internalOnlyTips,
    ...(await getMarketplaceRelevanceTips()),
  ]
  const isThirdParty =
    getAPIProvider() !== 'firstParty' || !isFirstPartyAnthropicBaseUrl()
  const tips = isThirdParty
    ? builtInTips.filter(_ => _.providerAgnostic)
    : builtInTips
  const isRelevant = await Promise.all(tips.map(_ => _.isRelevant(context)))
  const filtered = tips
    .filter((_, index) => isRelevant[index])
    .filter(_ => getSessionsSinceLastShown(_.id) >= _.cooldownSessions)

  return [...filtered, ...customTips]
}
