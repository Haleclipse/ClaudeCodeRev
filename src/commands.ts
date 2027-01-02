// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import addDir from './commands/add-dir/index.js'
import autofixPr from './commands/autofix-pr/index.js'
import backfillSessions from './commands/backfill-sessions/index.js'
import btw from './commands/btw/index.js'
import issue from './commands/issue/index.js'
import feedback from './commands/feedback/index.js'
import clear from './commands/clear/index.js'
import color, { colorNonInteractive } from './commands/color/index.js'
import commit from './commands/commit.js'
import copy from './commands/copy/index.js'
import desktop from './commands/desktop/index.js'
import commitPushPr from './commands/commit-push-pr.js'
import compact from './commands/compact/index.js'
import {
  autocompact,
  autocompactNonInteractive,
} from './commands/autocompact/index.js'
import config from './commands/config/index.js'
import { context, contextNonInteractive } from './commands/context/index.js'
import diff from './commands/diff/index.js'
import doctor from './commands/doctor/index.js'
import memory from './commands/memory/index.js'
import toggleMemory from './commands/toggle-memory/index.js'
import help from './commands/help/index.js'
import ide from './commands/ide/index.js'
import init from './commands/init.js'
import initVerifiers from './commands/init-verifiers.js'
import keybindings from './commands/keybindings/index.js'
import login from './commands/login/index.js'
import logout from './commands/logout/index.js'
import installGitHubApp from './commands/install-github-app/index.js'
import installSlackApp from './commands/install-slack-app/index.js'
import breakCache from './commands/break-cache/index.js'
import mcp from './commands/mcp/index.js'
import mobile from './commands/mobile/index.js'
import onboarding from './commands/onboarding/index.js'
import powerup from './commands/powerup/index.js'
import releaseNotes from './commands/release-notes/index.js'
import rename, { renameNonInteractive } from './commands/rename/index.js'
import resume from './commands/resume/index.js'
import setupBedrock from './commands/setup-bedrock/index.js'
import setupVertex from './commands/setup-vertex/index.js'
import review, { ultrareview } from './commands/review.js'
import session from './commands/session/index.js'
import share from './commands/share/index.js'
import scrollSpeed from './commands/scroll-speed/index.js'
import skills from './commands/skills/index.js'
import status from './commands/status/index.js'
import tasks from './commands/tasks/index.js'
import teleport from './commands/teleport/index.js'
/* eslint-disable @typescript-eslint/no-require-imports */
const agentsPlatform =
  process.env.USER_TYPE === 'ant'
    ? require('./commands/agents-platform/index.js').default
    : null
/* eslint-enable @typescript-eslint/no-require-imports */
import securityReview from './commands/security-review.js'
import bughunter from './commands/bughunter/index.js'
import terminalSetup from './commands/terminalSetup/index.js'
import ultraplan from './commands/ultraplan.js'
import { usage, usageNonInteractive } from './commands/usage/index.js'
import theme from './commands/theme/index.js'
import tui from './commands/tui/index.js'
import {
  isAgentsFleetEnabled,
  isDaemonWorkerRegistryEnabled,
} from './cli/fleetGate.js'
import { feature } from 'bun:bundle'
// Dead code elimination: conditional imports
/* eslint-disable @typescript-eslint/no-require-imports */
const briefCommand = require('./commands/brief.js').default
const bridge = feature('BRIDGE_MODE')
  ? require('./commands/bridge/index.js').default
  : null
const remoteControlServerCommand =
  feature('DAEMON') && feature('BRIDGE_MODE')
    ? require('./commands/remoteControlServer/index.js').default
    : null
const voiceCommand = feature('VOICE_MODE')
  ? require('./commands/voice/index.js').default
  : null
const recapCommand = feature('AWAY_SUMMARY')
  ? (
      require('./commands/recap/index.js') as typeof import('./commands/recap/index.js')
    ).default
  : null
// Gated command slot after /recap; always null
const gatedCommandAfterRecap: Command | null = null
// Gated command slots; always null
const gatedSlashCommand1: Command | null = null
const gatedSlashCommand2: Command | null = null
const gatedSlashCommand3: Command | null = null
const gatedSlashCommand4: Command | null = null
const goalModule =
  require('./commands/goal/index.js') as typeof import('./commands/goal/index.js')
const goal = goalModule.default
const goalNonInteractive = goalModule.goalNonInteractive
const workflowsCmd = feature('WORKFLOW_SCRIPTS')
  ? (
      require('./commands/workflows/index.js') as typeof import('./commands/workflows/index.js')
    ).default
  : null
const webCmd = (
  require('./commands/remote-setup/index.js') as typeof import('./commands/remote-setup/index.js')
).default
const clearSkillIndexCache = feature('EXPERIMENTAL_SKILL_SEARCH')
  ? (
      require('./services/skillSearch/localSearch.js') as typeof import('./services/skillSearch/localSearch.js')
    ).clearSkillIndexCache
  : null
// Empty command list, spread into COMMANDS() between autofixPr and teleport
const remoteWorkflowCommands: Command[] = []
const subscribePr = feature('KAIROS_GITHUB_WEBHOOKS')
  ? require('./commands/subscribe-pr.js').default
  : null
const teamOnboarding = feature('TEAM_ONBOARDING')
  ? require('./commands/team-onboarding/index.js').default
  : null
const peersCmd = feature('UDS_INBOX')
  ? (
      require('./commands/peers/index.js') as typeof import('./commands/peers/index.js')
    ).default
  : null
// Gated command module slot; always null
const prideModule = null as {
  default?: Command
  prideNonInteractive?: Command
} | null
const pride = prideModule?.default ?? null
const prideNonInteractive = prideModule?.prideNonInteractive ?? null
const backgroundCmd = feature('BG_SESSIONS')
  ? (
      require('./commands/background/index.js') as typeof import('./commands/background/index.js')
    ).default
  : null
const stopCmdModule = feature('BG_SESSIONS')
  ? (require('./commands/stop/index.js') as typeof import('./commands/stop/index.js'))
  : null
const stopCmd = stopCmdModule?.default ?? null
const stopCmdNonInteractive = stopCmdModule?.stopNonInteractive ?? null
const forkCmd = feature('FORK_SUBAGENT')
  ? (
      require('./commands/fork/index.js') as typeof import('./commands/fork/index.js')
    ).default
  : null
const forceSnip = feature('HISTORY_SNIP')
  ? require('./commands/force-snip.js').default
  : null
// Gated command slot; always null
const gatedInternalCommand: Command | null = null
/* eslint-enable @typescript-eslint/no-require-imports */
import permissions from './commands/permissions/index.js'
import plan from './commands/plan/index.js'
import fast, { fastNonInteractive } from './commands/fast/index.js'
import passes from './commands/passes/index.js'
import privacySettings from './commands/privacy-settings/index.js'
import hooks from './commands/hooks/index.js'
import loops from './commands/loops/index.js'
import branch from './commands/branch/index.js'
import agents from './commands/agents/index.js'
import plugin from './commands/plugin/index.js'
import reloadPlugins from './commands/reload-plugins/index.js'
import rewind from './commands/rewind/index.js'
import heapDump from './commands/heapdump/index.js'
import mockLimits from './commands/mock-limits/index.js'
import bridgeKick from './commands/bridge-kick.js'
import version, { versionNonInteractive } from './commands/version.js'
import {
  resetLimits,
  resetLimitsNonInteractive,
} from './commands/reset-limits/index.js'
import antTrace from './commands/ant-trace/index.js'
import perfIssue from './commands/perf-issue/index.js'
import gatedStub from './commands/gated-stub/index.js'
import sandboxToggle from './commands/sandbox-toggle/index.js'
import chrome from './commands/chrome/index.js'
import stickers from './commands/stickers/index.js'
import radio from './commands/radio/index.js'
import advisor from './commands/advisor/index.js'
import { logError } from './utils/log.js'
import { toError } from './utils/errors.js'
import { logForDebugging } from './utils/debug.js'
import { logPluginNameCollisions } from './utils/telemetry/pluginTelemetry.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from './services/analytics/featureHealth.js'
import {
  getSkillDirCommands,
  clearSkillCaches,
  getDynamicSkills,
} from './skills/loadSkillsDir.js'
import { recordRemoteStartupPhase } from './utils/telemetry/remoteStartupTiming.js'
import { getBundledSkills } from './skills/bundledSkills.js'
import { getBuiltinPluginSkillCommands } from './plugins/builtinPlugins.js'
import {
  getPluginCommands,
  clearPluginCommandCache,
  getPluginSkills,
  clearPluginSkillsCache,
} from './utils/plugins/loadPluginCommands.js'
import { getPluginDisplayName } from './utils/plugins/pluginDisplayName.js'
import memoize from 'lodash-es/memoize.js'
import { isUsing3PServices, isClaudeAISubscriber } from './utils/auth.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from './utils/model/providers.js'
import env from './commands/env/index.js'
import exit, { exitNonInteractive } from './commands/exit/index.js'
import update from './commands/update/index.js'
import exportCommand from './commands/export/index.js'
import model, { modelNonInteractive } from './commands/model/index.js'
import remoteEnv from './commands/remote-env/index.js'
import upgrade from './commands/upgrade/index.js'
import {
  extraUsage,
  extraUsageNonInteractive,
  extraUsageAlias,
  extraUsageAliasNonInteractive,
} from './commands/extra-usage/index.js'
import proTrialExpired from './commands/pro-trial-expired/index.js'
import rateLimitOptions from './commands/rate-limit-options/index.js'
import statusline from './commands/statusline.js'
import effort, { effortNonInteractive } from './commands/effort/index.js'
import focus from './commands/focus/index.js'
// insights.ts is 113KB (3200 lines, includes diffLines/html rendering). Lazy
// shim defers the heavy module until /insights is actually invoked.
const usageReport: Command = {
  type: 'prompt',
  name: 'insights',
  description: 'Generate a report analyzing your Claude Code sessions',
  contentLength: 0,
  progressMessage: 'analyzing your sessions',
  source: 'builtin',
  disableModelInvocation: true,
  requires: { workspace: true },
  async getPromptForCommand(args, context) {
    const real = (await import('./commands/insights.js')).default
    if (real.type !== 'prompt') throw new Error('unreachable')
    return real.getPromptForCommand(args, context)
  },
}
import oauthRefresh from './commands/oauth-refresh/index.js'
import debugToolCall from './commands/debug-tool-call/index.js'
import internalStubB from './commands/internal-stub-b/index.js'
import { getSettingSourceName } from './utils/settings/constants.js'
import { getInitialSettings } from './utils/settings/settings.js'
import {
  type Command,
  getCommandName,
  isCommandEnabled,
} from './types/command.js'

// Re-export types from the centralized location
export type {
  Command,
  CommandBase,
  CommandResultDisplay,
  LocalCommandResult,
  LocalJSXCommandContext,
  PromptCommand,
  ResumeEntrypoint,
} from './types/command.js'
export { getCommandName, isCommandEnabled } from './types/command.js'

// Commands that get eliminated from the external build
export const INTERNAL_ONLY_COMMANDS = [
  autocompactNonInteractive,
  backfillSessions,
  breakCache,
  bughunter,
  commit,
  commitPushPr,
  issue,
  initVerifiers,
  ...(forceSnip ? [forceSnip] : []),
  mockLimits,
  bridgeKick,
  ...(gatedInternalCommand ? [gatedInternalCommand] : []),
  version,
  versionNonInteractive,
  ...(subscribePr ? [subscribePr] : []),
  resetLimits,
  resetLimitsNonInteractive,
  onboarding,
  share,
  antTrace,
  perfIssue,
  gatedStub,
  env,
  oauthRefresh,
  debugToolCall,
  internalStubB,
  agentsPlatform,
].filter(Boolean)

// Declared as a function so that we don't run this until getCommands is called,
// since underlying functions read from config, which can't be read at module initialization time
const COMMANDS = memoize((): Command[] => [
  addDir,
  advisor,
  agents,
  autocompact,
  ...(forkCmd ? [forkCmd] : []),
  branch,
  btw,
  chrome,
  clear,
  color,
  ...(pride ? [pride] : []),
  compact,
  config,
  copy,
  desktop,
  context,
  contextNonInteractive,
  diff,
  ...(backgroundCmd && isAgentsFleetEnabled() ? [backgroundCmd] : []),
  ...(stopCmd && isAgentsFleetEnabled() ? [stopCmd] : []),
  doctor,
  effort,
  exit,
  fast,
  focus,
  heapDump,
  help,
  ide,
  init,
  keybindings,
  installGitHubApp,
  installSlackApp,
  mcp,
  memory,
  mobile,
  toggleMemory,
  model,
  remoteEnv,
  plugin,
  releaseNotes,
  reloadPlugins,
  rename,
  resume,
  setupBedrock,
  setupVertex,
  session,
  skills,
  status,
  statusline,
  stickers,
  theme,
  tui,
  feedback,
  review,
  ultrareview,
  ultraplan,
  rewind,
  securityReview,
  terminalSetup,
  scrollSpeed,
  update,
  upgrade,
  extraUsage,
  extraUsageNonInteractive,
  extraUsageAlias,
  extraUsageAliasNonInteractive,
  rateLimitOptions,
  proTrialExpired,
  usage,
  usageNonInteractive,
  usageReport,
  webCmd,
  briefCommand,
  ...(bridge ? [bridge] : []),
  ...(remoteControlServerCommand && isDaemonWorkerRegistryEnabled()
    ? [remoteControlServerCommand]
    : []),
  ...(voiceCommand ? [voiceCommand] : []),
  ...(recapCommand ? [recapCommand] : []),
  ...(gatedCommandAfterRecap ? [gatedCommandAfterRecap] : []),
  permissions,
  plan,
  powerup,
  privacySettings,
  goal,
  goalNonInteractive,
  hooks,
  loops,
  exportCommand,
  sandboxToggle,
  login(),
  ...(!isUsing3PServices() || getAPIProvider() === 'gateway' ? [logout] : []),
  passes,
  ...(peersCmd ? [peersCmd] : []),
  tasks,
  autofixPr,
  // Gated; contents not visible.
  ...[],
  ...remoteWorkflowCommands,
  teleport,
  ...(workflowsCmd ? [workflowsCmd] : []),
  ...(teamOnboarding ? [teamOnboarding] : []),
  radio,
  ...(gatedSlashCommand1 ? [gatedSlashCommand1] : []),
  ...(gatedSlashCommand2 ? [gatedSlashCommand2] : []),
  ...(gatedSlashCommand3 ? [gatedSlashCommand3] : []),
  ...(gatedSlashCommand4 ? [gatedSlashCommand4] : []),
  ...(process.env.USER_TYPE === 'ant' && !process.env.IS_DEMO
    ? INTERNAL_ONLY_COMMANDS
    : []),
])

export const builtInCommandNames = memoize(
  (): Set<string> =>
    new Set(COMMANDS().flatMap(_ => [_.name, ...(_.aliases ?? [])])),
)

async function getSkills(cwd: string): Promise<{
  skillDirCommands: Command[]
  pluginSkills: Command[]
  bundledSkills: Command[]
  builtinPluginSkills: Command[]
}> {
  // Set by whichever source failed to load; the later failure wins
  let loadError: string | null = null
  try {
    const [skillDirCommands, pluginSkills] = await Promise.all([
      getSkillDirCommands(cwd).catch(err => {
        logError(toError(err))
        loadError = 'cmd_load_skill_dir_failed'
        logForDebugging(
          'Skill directory commands failed to load, continuing without them',
        )
        return []
      }),
      getPluginSkills().catch(err => {
        logError(toError(err))
        loadError = 'cmd_load_plugin_skills_failed'
        logForDebugging('Plugin skills failed to load, continuing without them')
        return []
      }),
    ])
    // Bundled skills are registered synchronously at startup
    const bundledSkills = getBundledSkills()
    // Built-in plugin skills come from enabled built-in plugins
    const builtinPluginSkills = getBuiltinPluginSkillCommands()
    logForDebugging(
      `getSkills returning: ${skillDirCommands.length} skill dir commands, ${pluginSkills.length} plugin skills, ${bundledSkills.length} bundled skills, ${builtinPluginSkills.length} builtin plugin skills`,
    )
    if (loadError) {
      logFeatureBad('cmd_load', loadError)
    } else {
      logFeatureOk('cmd_load')
    }
    return {
      skillDirCommands,
      pluginSkills,
      bundledSkills,
      builtinPluginSkills,
    }
  } catch (err) {
    // This should never happen since we catch at the Promise level, but defensive
    logError(toError(err))
    logFeatureSad('cmd_load', 'cmd_load_skills_failed')
    logForDebugging('Unexpected error in getSkills, returning empty')
    return {
      skillDirCommands: [],
      pluginSkills: [],
      bundledSkills: [],
      builtinPluginSkills: [],
    }
  }
}

/* eslint-disable @typescript-eslint/no-require-imports */
const getWorkflowCommands = feature('WORKFLOW_SCRIPTS')
  ? (
      require('./tools/WorkflowTool/createWorkflowCommand.js') as typeof import('./tools/WorkflowTool/createWorkflowCommand.js')
    ).getWorkflowCommands
  : null
/* eslint-enable @typescript-eslint/no-require-imports */
// Gated command cache clearer; always null
const clearGatedCommandCache = null as (() => void) | null

/**
 * Filters commands by their declared `availability` (auth/provider requirement).
 * Commands without `availability` are treated as universal.
 * This runs before `isEnabled()` so that provider-gated commands are hidden
 * regardless of feature-flag state.
 *
 * Not memoized — auth state can change mid-session (e.g. after /login),
 * so this must be re-evaluated on every getCommands() call.
 */
export function meetsAvailabilityRequirement(cmd: Command): boolean {
  if (!cmd.availability) return true
  for (const a of cmd.availability) {
    switch (a) {
      case 'claude-ai':
        if (isClaudeAISubscriber()) return true
        break
      case 'console':
        // Console API key user = direct 1P API customer (not 3P, not claude.ai).
        // Excludes 3P (Bedrock/Vertex/Foundry) who don't set ANTHROPIC_BASE_URL
        // and gateway users who proxy through a custom base URL.
        if (
          !isClaudeAISubscriber() &&
          !isUsing3PServices() &&
          isFirstPartyAnthropicBaseUrl()
        )
          return true
        break
      default: {
        const _exhaustive: never = a
        void _exhaustive
        break
      }
    }
  }
  return false
}

/**
 * Loads all command sources (skills, plugins, workflows). Memoized by cwd
 * because loading is expensive (disk I/O, dynamic imports).
 */
const loadAllCommands = memoize(async (cwd: string): Promise<Command[]> => {
  const skillsStart = performance.now()
  const [
    { skillDirCommands, pluginSkills, bundledSkills, builtinPluginSkills },
    pluginCommands,
    workflowCommands,
  ] = await Promise.all([
    getSkills(cwd).then(skills => {
      recordRemoteStartupPhase(
        'skills_load_ms',
        performance.now() - skillsStart,
      )
      return skills
    }),
    getPluginCommands(),
    getWorkflowCommands ? getWorkflowCommands(cwd) : Promise.resolve([]),
  ])

  // findCommand takes the first match, so earlier sources win a name clash:
  // the user's and project's skills and plugin commands come before bundled
  // skills.
  const allCommands = filterShadowedFallbackSkills([
    ...skillDirCommands,
    ...workflowCommands,
    ...pluginCommands,
    ...pluginSkills,
    ...bundledSkills,
    ...builtinPluginSkills,
    ...COMMANDS(),
  ])
  // Reversed so that the command in effect is reported as the winner
  logPluginNameCollisions(
    'command',
    allCommands
      .map(cmd => ({
        name: cmd.name,
        source: cmd.type === 'prompt' ? cmd.source : 'builtin',
      }))
      .reverse(),
    { resolves: true },
  )
  return allCommands
})

/**
 * Returns commands available to the current user. The expensive loading is
 * memoized, but availability and isEnabled checks run fresh every call so
 * auth changes (e.g. /login) take effect immediately.
 */
export async function getCommands(cwd: string): Promise<Command[]> {
  const allCommands = await loadAllCommands(cwd)

  // Get dynamic skills discovered during file operations
  const dynamicSkills = getDynamicSkills()

  // Build base commands without dynamic skills
  const baseCommands = allCommands.filter(
    _ => meetsAvailabilityRequirement(_) && isCommandEnabled(_),
  )

  if (dynamicSkills.length === 0) {
    return baseCommands
  }

  // Dedupe dynamic skills - only add if not already present
  const baseCommandNames = new Set(baseCommands.map(c => c.name))
  const uniqueDynamicSkills = dynamicSkills.filter(
    s =>
      !baseCommandNames.has(s.name) &&
      meetsAvailabilityRequirement(s) &&
      isCommandEnabled(s),
  )

  if (uniqueDynamicSkills.length === 0) {
    return baseCommands
  }

  // Insert dynamic skills after plugin skills but before built-in commands
  const builtInNames = new Set(COMMANDS().map(c => c.name))
  const insertIndex = baseCommands.findIndex(c => builtInNames.has(c.name))

  if (insertIndex === -1) {
    return filterShadowedFallbackSkills([
      ...baseCommands,
      ...uniqueDynamicSkills,
    ])
  }

  return filterShadowedFallbackSkills([
    ...baseCommands.slice(0, insertIndex),
    ...uniqueDynamicSkills,
    ...baseCommands.slice(insertIndex),
  ])
}

/**
 * Clears only the memoization caches for commands, WITHOUT clearing skill caches.
 * Use this when dynamic skills are added to invalidate cached command lists.
 */
export function clearCommandMemoizationCaches(): void {
  loadAllCommands.cache?.clear?.()
  getSkillToolCommands.cache?.clear?.()
  getSlashCommandToolSkills.cache?.clear?.()
  clearGatedCommandCache?.()
  // getSkillIndex in skillSearch/localSearch.ts is a separate memoization layer
  // built ON TOP of getSkillToolCommands/getCommands. Clearing only the inner
  // caches is a no-op for the outer — lodash memoize returns the cached result
  // without ever reaching the cleared inners. Must clear it explicitly.
  clearSkillIndexCache?.()
}

export function clearCommandsCache(): void {
  clearCommandMemoizationCaches()
  clearPluginCommandCache()
  clearPluginSkillsCache()
  clearSkillCaches()
}

/**
 * Drops `fallback` skills whose name is the `:` suffix of a loaded plugin,
 * bundled or MCP skill that the model can invoke.
 */
export function filterShadowedFallbackSkills(commands: Command[]): Command[] {
  const suffixes = new Set<string>()
  for (const cmd of commands) {
    if (
      cmd.type !== 'prompt' ||
      (cmd.loadedFrom !== 'plugin' &&
        cmd.loadedFrom !== 'bundled' &&
        cmd.loadedFrom !== 'mcp')
    ) {
      continue
    }
    if (cmd.disableModelInvocation || isSkillHiddenFromModel(cmd)) continue
    const colon = cmd.name.lastIndexOf(':')
    if (colon > 0) suffixes.add(cmd.name.slice(colon + 1))
  }
  if (suffixes.size === 0) return commands
  return commands.filter(cmd => {
    if (cmd.type !== 'prompt' || !cmd.fallback || !suffixes.has(cmd.name)) {
      return true
    }
    logForDebugging(
      `Dropping fallback skill '${cmd.name}' — a plugin/MCP skill with the same suffix is loaded`,
    )
    return false
  })
}

/**
 * Filter AppState.mcp.commands to MCP-provided skills (prompt-type,
 * model-invocable, loaded from MCP). These live outside getCommands() so
 * callers that need MCP skills in their skill index thread them through
 * separately.
 */
export function getMcpSkillCommands(
  mcpCommands: readonly Command[],
): readonly Command[] {
  if (feature('MCP_SKILLS')) {
    return mcpCommands.filter(
      cmd =>
        cmd.type === 'prompt' &&
        cmd.loadedFrom === 'mcp' &&
        !cmd.disableModelInvocation,
    )
  }
  return []
}

export type SkillOverride = 'on' | 'name-only' | 'user-invocable-only' | 'off'

/**
 * Per-skill override from the skillOverrides setting. Plugin skills and
 * non-prompt commands are always 'on'.
 */
export function getSkillOverride(cmd: Command): SkillOverride {
  if (cmd.type !== 'prompt' || cmd.source === 'plugin') return 'on'
  return getInitialSettings().skillOverrides?.[cmd.name] ?? 'on'
}

/** Overridden to 'user-invocable-only' or 'off': not model-invocable. */
export function isSkillHiddenFromModel(cmd: Command): boolean {
  const override = getSkillOverride(cmd)
  return override === 'user-invocable-only' || override === 'off'
}

export function isSkillOff(cmd: Command): boolean {
  return getSkillOverride(cmd) === 'off'
}

export function isSkillToolCommand(cmd: Command): boolean {
  return (
    cmd.type === 'prompt' &&
    !cmd.disableModelInvocation &&
    !isSkillHiddenFromModel(cmd) &&
    // Always include skills from /skills/ dirs, bundled skills, and legacy /commands/ entries
    // (they all get an auto-derived description from the first line if frontmatter is missing).
    // Plugin/MCP commands still require an explicit description to appear in the listing.
    (cmd.source === 'builtin' ||
      cmd.loadedFrom === 'bundled' ||
      cmd.loadedFrom === 'skills' ||
      cmd.loadedFrom === 'commands_DEPRECATED' ||
      cmd.hasUserSpecifiedDescription ||
      !!cmd.whenToUse)
  )
}

// SkillTool shows ALL prompt-based commands that the model can invoke
// This includes both skills (from /skills/) and commands (from /commands/)
export const getSkillToolCommands = memoize(
  async (cwd: string): Promise<Command[]> => {
    const allCommands = await getCommands(cwd)
    return allCommands.filter(isSkillToolCommand)
  },
)

// Filters commands to include only skills. Skills are commands that provide
// specialized capabilities for the model to use. They are identified by
// loadedFrom being 'skills', 'plugin', or 'bundled', or having disableModelInvocation set.
export const getSlashCommandToolSkills = memoize(
  async (cwd: string): Promise<Command[]> => {
    try {
      const allCommands = await getCommands(cwd)
      const skills = allCommands.filter(
        cmd =>
          cmd.type === 'prompt' &&
          cmd.source !== 'builtin' &&
          !isSkillOff(cmd) &&
          (cmd.hasUserSpecifiedDescription || cmd.whenToUse) &&
          (cmd.loadedFrom === 'skills' ||
            cmd.loadedFrom === 'plugin' ||
            cmd.loadedFrom === 'bundled' ||
            cmd.disableModelInvocation),
      )
      logFeatureOk('cmd_load')
      return skills
    } catch (error) {
      logError(toError(error))
      logFeatureSad('cmd_load', 'cmd_load_slash_tool_skills_failed')
      // Return empty array rather than throwing - skills are non-critical
      // This prevents skill loading failures from breaking the entire system
      logForDebugging('Returning empty skills array due to load failure')
      return []
    }
  },
)

/**
 * Commands that are safe to use in remote mode (--remote).
 * These only affect local TUI state and don't depend on local filesystem,
 * git, shell, IDE, MCP, or other local execution context.
 *
 * Used in two places:
 * 1. Pre-filtering commands in main.tsx before REPL renders (prevents race with CCR init)
 * 2. Preserving local-only commands in REPL's handleRemoteInit after CCR filters
 */
export const REMOTE_SAFE_COMMANDS: Set<Command> = new Set([
  session, // Shows QR code / URL for remote session
  exit, // Exit the TUI
  help, // Show help
  theme, // Change terminal theme
  color, // Change agent color
  ...(pride ? [pride] : []),
  usage, // Show session cost, plan usage and activity stats
  copy, // Copy last message
  feedback, // Send feedback
  issue,
  mobile, // Mobile QR code
  releaseNotes,
  exportCommand,
  doctor,
  terminalSetup,
  privacySettings,
  focus,
  powerup,
  passes,
  extraUsage,
  extraUsageAlias,
  resetLimits,
  resetLimitsNonInteractive,
  ...(agentsPlatform ? [agentsPlatform] : []),
  ...(remoteControlServerCommand ? [remoteControlServerCommand] : []),
  rename,
  btw,
  context,
  plan,
  effort,
  fast,
  model,
  version,
  clear, // Clear screen
  compact,
  goalNonInteractive,
  stickers,
  radio,
  breakCache,
  env,
  toggleMemory,
  reloadPlugins,
  ...(forceSnip ? [forceSnip] : []),
  ...(recapCommand ? [recapCommand] : []),
])

/**
 * Builtin commands of type 'local' that ARE safe to execute when received
 * over the Remote Control bridge. These produce text output that streams
 * back to the mobile/web client and have no terminal-only side effects.
 *
 * 'local-jsx' commands are blocked by type (they render Ink UI) and
 * 'prompt' commands are allowed by type (they expand to text sent to the
 * model) — this set only gates 'local' commands.
 *
 * When adding a new 'local' command that should work from mobile, add it
 * here. Default is blocked.
 */
export const BRIDGE_SAFE_COMMANDS: Set<Command> = new Set([
  compact, // Shrink context — useful mid-session from a phone
  autocompactNonInteractive,
  clear, // Wipe transcript
  usageNonInteractive, // Show session cost
  contextNonInteractive,
  goalNonInteractive,
  exitNonInteractive,
  ...(stopCmdNonInteractive ? [stopCmdNonInteractive] : []),
  versionNonInteractive,
  extraUsageNonInteractive,
  extraUsageAliasNonInteractive,
  renameNonInteractive,
  colorNonInteractive,
  ...(prideNonInteractive ? [prideNonInteractive] : []),
  ...(gatedInternalCommand ? [gatedInternalCommand] : []),
  fastNonInteractive,
  effortNonInteractive,
  modelNonInteractive,
  resetLimitsNonInteractive,
  ...(recapCommand ? [recapCommand] : []),
  ...(peersCmd ? [peersCmd] : []),
  ...(gatedSlashCommand1 ? [gatedSlashCommand1] : []),
  reloadPlugins,
  update,
])

/**
 * Whether a slash command is safe to execute when its input arrived over the
 * Remote Control bridge (mobile/web client).
 *
 * PR #19134 blanket-blocked all slash commands from bridge inbound because
 * `/model` from iOS was popping the local Ink picker. This predicate relaxes
 * that with an explicit allowlist: 'prompt' commands (skills) expand to text
 * and are safe by construction; 'local' commands need an explicit opt-in via
 * BRIDGE_SAFE_COMMANDS; 'local-jsx' commands render Ink UI and stay blocked.
 */
export function isBridgeSafeCommand(cmd: Command): boolean {
  if (cmd.type === 'local-jsx') return false
  if (cmd.type === 'prompt') return true
  return BRIDGE_SAFE_COMMANDS.has(cmd)
}

/**
 * For a 'local-jsx' command, the same-named 'local' command in
 * BRIDGE_SAFE_COMMANDS that Remote Control input runs instead.
 */
export function getBridgeLocalCommand(cmd: Command): Command | undefined {
  if (cmd.type !== 'local-jsx') return undefined
  for (const candidate of BRIDGE_SAFE_COMMANDS) {
    if (candidate.name === cmd.name && candidate.type === 'local') {
      return candidate
    }
  }
  return undefined
}

/**
 * Whether a slash command can run over the Remote Control bridge: bridge-safe
 * itself, or has a local stand-in (getBridgeLocalCommand).
 */
export function isBridgeExecutableCommand(cmd: Command): boolean {
  return isBridgeSafeCommand(cmd) || getBridgeLocalCommand(cmd) !== undefined
}

/**
 * What a command needs from the session it runs in: its own `requires`, or the
 * default for its type.
 */
function getCommandRequirements(cmd: Command) {
  if (cmd.requires) {
    return {
      workspace: cmd.requires.workspace ?? false,
      ink: cmd.requires.ink ?? false,
    }
  }
  switch (cmd.type) {
    case 'prompt':
      return { workspace: false, ink: false }
    case 'local':
      return { workspace: true, ink: false }
    case 'local-jsx':
      return { workspace: true, ink: true }
  }
}

/**
 * Whether a command works from a thin client: it needs no local workspace, or
 * it declares how to reach the remote session.
 */
function isThinClientCommand(cmd: Command): boolean {
  return (
    !getCommandRequirements(cmd).workspace ||
    cmd.thinClientDispatch !== undefined
  )
}

/**
 * Filter commands for a REPL whose session runs elsewhere: built-in and bundled
 * skills that need no local workspace, plus REMOTE_SAFE_COMMANDS.
 * Used to pre-filter commands when rendering the REPL in --remote mode,
 * preventing local-only commands from being briefly available before
 * the CCR init message arrives.
 */
export function filterCommandsForThinClient(commands: Command[]): Command[] {
  return commands.filter(
    cmd =>
      (cmd.type === 'prompt' &&
        (cmd.source === 'builtin' || cmd.source === 'bundled') &&
        isThinClientCommand(cmd)) ||
      REMOTE_SAFE_COMMANDS.has(cmd),
  )
}

export function filterNonInteractiveCommands(commands: Command[]): Command[] {
  return commands.filter(
    command =>
      (command.type === 'prompt' && !command.disableNonInteractive) ||
      (command.type === 'local' && command.supportsNonInteractive),
  )
}

function commandMatchesName(command: Command, name: string): boolean {
  return (
    command.name === name ||
    getCommandName(command) === name ||
    (command.aliases?.includes(name) ?? false)
  )
}

export function findCommand(
  commandName: string,
  commands: Command[],
): Command | undefined {
  return commands.find(command => commandMatchesName(command, commandName))
}

export function hasCommand(commandName: string, commands: Command[]): boolean {
  return findCommand(commandName, commands) !== undefined
}

export function filterSkillsByAllowlist(
  commands: Command[],
  allowlist: string[] | undefined,
): Command[] {
  if (allowlist === undefined) return commands
  return commands.filter(cmd =>
    allowlist.some(
      name => commandMatchesName(cmd, name) || cmd.name.endsWith(`:${name}`),
    ),
  )
}

export function getCommand(commandName: string, commands: Command[]): Command {
  const command = findCommand(commandName, commands)
  if (!command) {
    throw ReferenceError(
      `Command ${commandName} not found. Available commands: ${commands
        .map(_ => {
          const name = getCommandName(_)
          return _.aliases ? `${name} (aliases: ${_.aliases.join(', ')})` : name
        })
        .sort((a, b) => a.localeCompare(b))
        .join(', ')}`,
    )
  }

  return command
}

/**
 * Formats a command's description with its source annotation for user-facing UI.
 * Use this in typeahead, help screens, and other places where users need to see
 * where a command comes from.
 *
 * For model-facing prompts (like SkillTool), use cmd.description directly.
 */
export function formatDescriptionWithSource(cmd: Command): string {
  if (cmd.type !== 'prompt') {
    return cmd.description
  }

  if (cmd.kind === 'workflow') {
    return `${cmd.description} (workflow)`
  }

  if (cmd.source === 'plugin') {
    const pluginManifest = cmd.pluginInfo?.pluginManifest
    if (pluginManifest) {
      return `(${getPluginDisplayName(pluginManifest)}) ${cmd.description}`
    }
    return `${cmd.description} (plugin)`
  }

  if (
    cmd.source === 'builtin' ||
    cmd.source === 'mcp' ||
    cmd.source === 'bundled'
  ) {
    return cmd.description
  }

  return `${cmd.description} (${getSettingSourceName(cmd.source)})`
}
