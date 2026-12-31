import { join } from 'path'
import React, {
  Suspense,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { KeybindingWarnings } from 'src/components/KeybindingWarnings.js'
import { McpParsingWarnings } from 'src/components/mcp/McpParsingWarnings.js'
import { getModelMaxOutputTokens } from 'src/utils/context.js'
import { getClaudeConfigHomeDir } from 'src/utils/envUtils.js'
import type { SettingSource } from 'src/utils/settings/constants.js'
import { getOriginalCwd } from '../bootstrap/state.js'
import { isDaemonCliEnabled } from '../cli/fleetGate.js'
import type { CommandResultDisplay } from '../commands.js'
import { BackgroundServerSection } from '../components/BackgroundServerSection.js'
import { Byline } from '../components/design-system/Byline.js'
import { KeyboardShortcutHint } from '../components/design-system/KeyboardShortcutHint.js'
import { LoadingState } from '../components/design-system/LoadingState.js'
import { Pane } from '../components/design-system/Pane.js'
import { StatusIcon } from '../components/design-system/StatusIcon.js'
import { Tree, TreeRow } from '../components/design-system/Tree.js'
import { SkillListingDoctorSection } from '../components/DoctorUnusedSection.js'
import { SandboxDoctorSection } from '../components/sandbox/SandboxDoctorSection.js'
import { ValidationErrorsList } from '../components/ValidationErrorsList.js'
import { useSettingsErrors } from '../hooks/notifs/useSettingsErrors.js'
import { useExitOnCtrlCDWithKeybindings } from '../hooks/useExitOnCtrlCDWithKeybindings.js'
import { Box, Text } from '../ink.js'
import {
  defaultKeybindingLoaderStore,
  getKeybindingsPath,
} from '../keybindings/loadUserBindings.js'
import { useKeybindings } from '../keybindings/useKeybinding.js'
import { logFeatureOk } from '../services/analytics/featureHealth.js'
import { useAppState } from '../state/appStoreContext.js'
import {
  getPluginErrorMessage,
  getPluginWarningMessage,
  type PluginError,
  type PluginWarning,
} from '../types/plugin.js'
import {
  getGcsDistTags,
  getNpmDistTags,
  type NpmDistTags,
} from '../utils/autoUpdater.js'
import {
  type ContextWarning,
  type ContextWarnings,
  checkContextWarnings,
} from '../utils/doctorContextWarnings.js'
import {
  type DiagnosticInfo,
  getDoctorDiagnostic,
} from '../utils/doctorDiagnostic.js'
import { validateBoundedIntEnvVar } from '../utils/envValidation.js'
import { pathExists } from '../utils/file.js'
import {
  cleanupStaleLocks,
  getAllLockInfo,
  isPidBasedLockingEnabled,
  type LockInfo,
} from '../utils/nativeInstaller/pidLock.js'
import { isEssentialTrafficOnly } from '../utils/privacyLevel.js'
import { getAutoUpdatesChannel } from '../utils/releaseChannel.js'
import { SandboxManager } from '../utils/sandbox/sandbox-adapter.js'
import {
  formatIneffectivePluginDisable,
  getIneffectivePluginDisables,
  type IneffectivePluginDisable,
} from '../utils/settings/pluginDisableOverrides.js'
import type { ValidationError } from '../utils/settings/validation.js'
import {
  BASH_MAX_OUTPUT_DEFAULT,
  BASH_MAX_OUTPUT_UPPER_LIMIT,
} from '../utils/shell/outputLimits.js'
import {
  TASK_MAX_OUTPUT_DEFAULT,
  TASK_MAX_OUTPUT_UPPER_LIMIT,
} from '../utils/task/outputFormatting.js'
import { getXDGStateHome } from '../utils/xdg.js'

type Props = {
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay; shouldQuery?: boolean },
  ) => void
}

type AgentInfo = {
  activeAgents: Array<{
    agentType: string
    source: SettingSource | 'built-in' | 'plugin'
  }>
  userAgentsDir: string
  projectAgentsDir: string
  userDirExists: boolean
  projectDirExists: boolean
  failedFiles: Array<{ path: string; error: string }>
}

type VersionLockInfo = {
  enabled: boolean
  locks: LockInfo[]
  locksDir: string
  staleLocksCleaned: number
}

export function DistTagsDisplay({
  promise,
}: {
  promise: Promise<{ tags: NpmDistTags; isNative: boolean }>
}): React.ReactNode {
  const { tags: distTags, isNative } = use(promise)
  if (!distTags.latest) {
    return isNative && isEssentialTrafficOnly() ? (
      <Tree.Node dimColor>
        Version check skipped (essential-traffic-only mode)
      </Tree.Node>
    ) : (
      <Tree.Node dimColor>Failed to fetch versions</Tree.Node>
    )
  }
  return (
    <Tree.Group>
      {distTags.stable && (
        <Tree.Node>Stable version: {distTags.stable}</Tree.Node>
      )}
      <Tree.Node>Latest version: {distTags.latest}</Tree.Node>
    </Tree.Group>
  )
}

export function Doctor({ onDone }: Props): React.ReactNode {
  'use no memo'
  const agentDefinitions = useAppState(s => s.agentDefinitions)
  const toolPermissionContext = useAppState(s => s.toolPermissionContext)
  const pluginsErrors = useAppState(s => s.plugins.errors)
  const pluginsWarnings = useAppState(s => s.plugins.warnings)
  useExitOnCtrlCDWithKeybindings()

  const [diagnostic, setDiagnostic] = useState<DiagnosticInfo | null>(null)
  const [agentInfo, setAgentInfo] = useState<AgentInfo | null>(null)
  const [contextWarnings, setContextWarnings] =
    useState<ContextWarnings | null>(null)
  const [versionLockInfo, setVersionLockInfo] =
    useState<VersionLockInfo | null>(null)
  const validationErrors = useSettingsErrors()

  // Create promise once for dist-tags fetch (depends on diagnostic)
  const distTagsPromise = useMemo(async () => {
    const diag = await getDoctorDiagnostic()
    const isNative = diag.installationType === 'native'
    const fetchDistTags = isNative ? getGcsDistTags : getNpmDistTags
    const tags = await fetchDistTags().catch(() => ({
      latest: null,
      stable: null,
    }))
    return { tags, isNative }
  }, [])
  const autoUpdatesChannel = getAutoUpdatesChannel()

  const errorsExcludingMcp = validationErrors.filter(
    error => error.mcpErrorMetadata === undefined,
  )

  const envValidationErrors = useMemo(() => {
    const envVars = [
      {
        name: 'BASH_MAX_OUTPUT_LENGTH',
        default: BASH_MAX_OUTPUT_DEFAULT,
        upperLimit: BASH_MAX_OUTPUT_UPPER_LIMIT,
      },
      {
        name: 'TASK_MAX_OUTPUT_LENGTH',
        default: TASK_MAX_OUTPUT_DEFAULT,
        upperLimit: TASK_MAX_OUTPUT_UPPER_LIMIT,
      },
      {
        name: 'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
        // Check for values against the latest supported model
        ...getModelMaxOutputTokens('claude-opus-4-6'),
      },
    ]
    return envVars
      .map(v => {
        const value = process.env[v.name]
        const result = validateBoundedIntEnvVar(
          v.name,
          value,
          v.default,
          v.upperLimit,
        )
        return { name: v.name, ...result }
      })
      .filter(v => v.status !== 'valid')
  }, [])

  useEffect(() => {
    logFeatureOk('screen_doctor')
    void getDoctorDiagnostic({ probeKeychain: true }).then(setDiagnostic)

    void (async () => {
      const userAgentsDir = join(getClaudeConfigHomeDir(), 'agents')
      const projectAgentsDir = join(getOriginalCwd(), '.claude', 'agents')

      const { activeAgents, allAgents, failedFiles } = agentDefinitions

      const [userDirExists, projectDirExists] = await Promise.all([
        pathExists(userAgentsDir),
        pathExists(projectAgentsDir),
      ])

      const agentInfoData = {
        activeAgents: activeAgents.map(a => ({
          agentType: a.agentType,
          source: a.source,
        })),
        userAgentsDir,
        projectAgentsDir,
        userDirExists,
        projectDirExists,
        failedFiles: failedFiles ?? [],
      }
      setAgentInfo(agentInfoData)

      const warnings = await checkContextWarnings(
        {
          activeAgents,
          allAgents,
          failedFiles,
        },
        async () => toolPermissionContext,
      )
      setContextWarnings(warnings)

      // Fetch version lock info if PID-based locking is enabled
      if (isPidBasedLockingEnabled()) {
        const locksDir = join(getXDGStateHome(), 'claude', 'locks')
        const staleLocksCleaned = cleanupStaleLocks(locksDir)
        const locks = getAllLockInfo(locksDir)
        setVersionLockInfo({
          enabled: true,
          locks,
          locksDir,
          staleLocksCleaned,
        })
      } else {
        setVersionLockInfo({
          enabled: false,
          locks: [],
          locksDir: '',
          staleLocksCleaned: 0,
        })
      }
    })()
  }, [toolPermissionContext, agentDefinitions])

  const handleDismiss = useCallback(() => {
    onDone('Claude Code diagnostics dismissed', { display: 'system' })
  }, [onDone])

  // Plugins disabled in user settings but enabled by another source, read once
  const ineffectivePluginDisables = useMemo(
    () => getIneffectivePluginDisables(),
    [],
  )

  // Prompt asking Claude to fix the reported issues; null when there are none
  const fixPrompt = useMemo(
    () =>
      buildFixPrompt(
        diagnostic,
        agentInfo,
        errorsExcludingMcp,
        pluginsErrors,
        pluginsWarnings,
        contextWarnings,
        envValidationErrors,
        undefined,
        undefined,
        ineffectivePluginDisables,
      ),
    [
      diagnostic,
      agentInfo,
      errorsExcludingMcp,
      pluginsErrors,
      pluginsWarnings,
      contextWarnings,
      envValidationErrors,
      ineffectivePluginDisables,
    ],
  )

  // Handle dismiss via keybindings (Enter, Escape, or Ctrl+C)
  useKeybindings(
    {
      'confirm:yes': handleDismiss,
      'confirm:no': handleDismiss,
    },
    { context: 'Confirmation' },
  )

  // doctor:fix (f) sends the issues to Claude as a user message
  useKeybindings(
    {
      'doctor:fix': () => {
        if (fixPrompt) {
          onDone(fixPrompt, { display: 'user', shouldQuery: true })
        }
      },
    },
    { context: 'Doctor', isActive: fixPrompt !== null },
  )

  // Loading state
  if (!diagnostic) {
    return (
      <Pane>
        <LoadingState message="Checking installation status…" dimColor />
      </Pane>
    )
  }

  // Format the diagnostic output according to spec
  const body = (
    <>
      <Box flexDirection="column">
        <Text bold>Diagnostics</Text>
        <Tree variant="tree">
          <Tree.Node>
            Currently running: {diagnostic.installationType} (
            {diagnostic.version})
          </Tree.Node>
          {MACRO.GIT_SHA && (
            <Tree.Node>Commit: {MACRO.GIT_SHA.slice(0, 12)}</Tree.Node>
          )}
          <Tree.Node>
            Platform: {process.platform}-{process.arch}
          </Tree.Node>
          {diagnostic.packageManager && (
            <Tree.Node>Package manager: {diagnostic.packageManager}</Tree.Node>
          )}
          <Tree.Node>Path: {diagnostic.installationPath}</Tree.Node>
          {diagnostic.invokedBinary !== diagnostic.installationPath && (
            <Tree.Node>Invoked: {diagnostic.invokedBinary}</Tree.Node>
          )}
          <Tree.Node>
            Config install method: {diagnostic.configInstallMethod}
          </Tree.Node>
          <Tree.Node>
            Search: {diagnostic.ripgrepStatus.working ? 'OK' : 'Not working'} (
            {diagnostic.ripgrepStatus.mode === 'embedded'
              ? 'bundled'
              : diagnostic.ripgrepStatus.mode === 'builtin'
                ? 'vendor'
                : diagnostic.ripgrepStatus.systemPath || 'system'}
            )
          </Tree.Node>
        </Tree>
      </Box>

      {/* Show multiple installations warning */}
      {diagnostic.multipleInstallations.length > 1 && (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <StatusIcon status="warning" withSpace />
            Multiple installations found
          </Text>
          <Tree variant="tree">
            {diagnostic.multipleInstallations.map((install, i) => (
              <Tree.Node key={i}>
                {install.type} at {install.path}
              </Tree.Node>
            ))}
          </Tree>
        </Box>
      )}

      {/* Show configuration warnings */}
      {diagnostic.warnings.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {diagnostic.warnings.map((warning, i) => (
            <Box key={i} flexDirection="column">
              <Text>
                <StatusIcon status="warning" withSpace />
                {warning.issue}
              </Text>
              <TreeRow connectors={['space', 'last']}>
                <Text dimColor>{warning.fix}</Text>
              </TreeRow>
            </Box>
          ))}
        </Box>
      )}

      {/* Show invalid settings errors */}
      {errorsExcludingMcp.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Invalid settings</Text>
          <ValidationErrorsList errors={errorsExcludingMcp} />
        </Box>
      )}

      {/* Updates section */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold>Updates</Text>
        <Tree variant="tree">
          <Tree.Node>
            Auto-updates:{' '}
            {diagnostic.packageManager
              ? 'Managed by package manager'
              : diagnostic.autoUpdates}
          </Tree.Node>
          {diagnostic.hasUpdatePermissions !== null && (
            <Tree.Node>
              Update permissions:{' '}
              {diagnostic.hasUpdatePermissions ? 'Yes' : 'No (requires sudo)'}
            </Tree.Node>
          )}
          <Tree.Node>
            Auto-update channel:{' '}
            {autoUpdatesChannel === 'rc' ? 'slow' : autoUpdatesChannel}
          </Tree.Node>
          <Suspense
            fallback={<Tree.Node dimColor>Checking for updates…</Tree.Node>}
          >
            <DistTagsDisplay promise={distTagsPromise} />
          </Suspense>
        </Tree>
      </Box>

      <SandboxDoctorSection />

      {isDaemonCliEnabled() ? <BackgroundServerSection /> : null}

      <McpParsingWarnings />

      <KeybindingWarnings />
      <SkillListingDoctorSection />

      {/* Environment Variables */}
      {envValidationErrors.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Environment variables</Text>
          <Tree variant="tree">
            {envValidationErrors.map((validation, i) => (
              <Tree.Node key={i}>
                <Text>
                  {validation.name}:{' '}
                  <Text
                    color={validation.status === 'capped' ? 'warning' : 'error'}
                  >
                    {validation.message}
                  </Text>
                </Text>
              </Tree.Node>
            ))}
          </Tree>
        </Box>
      )}

      {/* Version Locks (PID-based locking) */}
      {versionLockInfo?.enabled &&
        (versionLockInfo.locks.length > 0 ||
          versionLockInfo.staleLocksCleaned > 0) && (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>Version locks</Text>
            <Tree variant="tree">
              {versionLockInfo.staleLocksCleaned > 0 && (
                <Tree.Node dimColor>
                  Cleaned {versionLockInfo.staleLocksCleaned} stale lock(s)
                </Tree.Node>
              )}
              {versionLockInfo.locks.map((lock, i) => (
                <Tree.Node key={i}>
                  <Text>
                    {lock.version}: PID {lock.pid}{' '}
                    {lock.isProcessRunning ? (
                      <Text>(running)</Text>
                    ) : (
                      <Text color="warning">(stale)</Text>
                    )}
                  </Text>
                </Tree.Node>
              ))}
            </Tree>
          </Box>
        )}

      {agentInfo && agentInfo.failedFiles.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <StatusIcon status="error" withSpace />
            <Text bold>Agent parse errors</Text>
          </Text>
          <Tree variant="tree">
            <Tree.Node
              color="error"
              label={`Failed to parse ${agentInfo.failedFiles.length} agent file(s):`}
            >
              {agentInfo.failedFiles.map((file, i) => (
                <Tree.Node key={i} dimColor>
                  {file.path}: {file.error}
                </Tree.Node>
              ))}
            </Tree.Node>
          </Tree>
        </Box>
      )}

      <PluginErrorsSection
        errors={pluginsErrors}
        warnings={pluginsWarnings}
      />

      <IneffectivePluginDisablesSection
        disables={ineffectivePluginDisables}
      />

      {/* Unreachable Permission Rules Warning */}
      {contextWarnings?.unreachableRulesWarning && (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <StatusIcon status="warning" withSpace />
            <Text bold>Unreachable permission rules</Text>
          </Text>
          <Tree variant="tree">
            <Tree.Node
              color="warning"
              label={contextWarnings.unreachableRulesWarning.message}
            >
              {contextWarnings.unreachableRulesWarning.details.map(
                (detail, i) => (
                  <Tree.Node key={i} dimColor>
                    {detail}
                  </Tree.Node>
                ),
              )}
            </Tree.Node>
          </Tree>
        </Box>
      )}

      {/* Context Usage Warnings */}
      {contextWarnings &&
        (contextWarnings.claudeMdWarning || contextWarnings.agentWarning) && (
          <Box flexDirection="column" marginTop={1}>
            <Text>
              <StatusIcon status="warning" withSpace />
              <Text bold>Context usage warnings</Text>
            </Text>
            <Tree variant="tree">
              {contextWarnings.claudeMdWarning && (
                <ContextWarningSection
                  warning={contextWarnings.claudeMdWarning}
                />
              )}
              {contextWarnings.agentWarning && (
                <ContextWarningSection warning={contextWarnings.agentWarning} />
              )}
            </Tree>
          </Box>
        )}
    </>
  )

  return (
    <Pane>
      <Box flexDirection="column">{body}</Box>

      <Box marginTop={1}>
        <Text dimColor>Still having issues? Run /feedback to report details.</Text>
      </Box>

      <Box marginTop={1}>
        <Text dimColor italic>
          <Byline>
            <KeyboardShortcutHint chord="enter" action="continue" />
            {fixPrompt && (
              <KeyboardShortcutHint chord="f" action="fix with Claude" />
            )}
          </Byline>
        </Text>
      </Box>
    </Pane>
  )
}

// Errors from the sandbox dependency check, when the sandbox is in use here
function getSandboxDependencyErrors(): string[] {
  return SandboxManager.isSupportedPlatform() &&
    SandboxManager.isSandboxEnabledInSettings() &&
    SandboxManager.isPlatformInEnabledList()
    ? SandboxManager.checkDependencies().errors
    : []
}

export function IneffectivePluginDisablesSection({
  disables,
}: {
  disables: IneffectivePluginDisable[]
}): React.ReactNode {
  if (disables.length === 0) return null
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text>
        <StatusIcon status="warning" withSpace />
        <Text bold>Plugin settings overridden</Text>
      </Text>
      <Tree variant="tree">
        <Tree.Node
          color="warning"
          label="These plugins are disabled in ~/.claude/settings.json, but a higher-precedence source re-enables them:"
        >
          {disables.map((disable, i) => (
            <Tree.Node key={i} dimColor>
              {formatIneffectivePluginDisable(disable)}
            </Tree.Node>
          ))}
        </Tree.Node>
      </Tree>
    </Box>
  )
}

function PluginProblemRow({
  source,
  plugin,
  message,
}: {
  source: string
  plugin?: string
  message: string
}): React.ReactNode {
  return (
    <Tree.Node dimColor>
      {source || 'unknown'}
      {plugin ? ` [${plugin}]` : ''}: {message}
    </Tree.Node>
  )
}

/**
 * Plugin load errors, and notes about plugins that did load.
 */
export function PluginErrorsSection({
  errors,
  warnings,
}: {
  errors: PluginError[]
  warnings: PluginWarning[]
}): React.ReactNode {
  if (errors.length === 0 && warnings.length === 0) return null
  return (
    <>
      {errors.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <StatusIcon status="error" withSpace />
            <Text bold>Plugin errors</Text>
          </Text>
          <Tree variant="tree">
            <Tree.Node
              color="error"
              label={`${errors.length} plugin error(s) detected:`}
            >
              {errors.map((error, i) => (
                <PluginProblemRow
                  key={i}
                  source={error.source}
                  plugin={'plugin' in error ? error.plugin : undefined}
                  message={getPluginErrorMessage(error)}
                />
              ))}
            </Tree.Node>
          </Tree>
        </Box>
      )}
      {warnings.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <StatusIcon status="warning" withSpace />
            <Text bold>Plugin notes</Text>
          </Text>
          <Tree variant="tree">
            <Tree.Node
              color="warning"
              label={`${warnings.length} plugin note(s):`}
            >
              {warnings.map((warning, i) => (
                <PluginProblemRow
                  key={i}
                  source={warning.source}
                  plugin={'plugin' in warning ? warning.plugin : undefined}
                  message={getPluginWarningMessage(warning)}
                />
              ))}
            </Tree.Node>
          </Tree>
        </Box>
      )}
    </>
  )
}

/**
 * Builds the "fix these issues" prompt from everything /doctor reports.
 * Returns null when there is nothing to fix.
 */
export function buildFixPrompt(
  diagnostic: DiagnosticInfo | null,
  agentInfo: AgentInfo | null,
  settingsErrors: ValidationError[],
  pluginErrors: PluginError[],
  pluginWarnings: PluginWarning[],
  contextWarnings: ContextWarnings | null,
  envValidationErrors: ReadonlyArray<{ name: string; message: string }>,
  keybindingWarnings = defaultKeybindingLoaderStore.warnings,
  sandboxErrors = getSandboxDependencyErrors(),
  ineffectivePluginDisables: IneffectivePluginDisable[] = [],
): string | null {
  const issues: string[] = []
  for (const warning of diagnostic?.warnings ?? []) {
    issues.push(`- ${warning.issue}\n  Suggested fix: ${warning.fix}`)
  }
  for (const warning of keybindingWarnings) {
    issues.push(
      `- Keybinding (${getKeybindingsPath()}): ${warning.message}${warning.suggestion ? `\n  Suggested fix: ${warning.suggestion}` : ''}`,
    )
  }
  for (const file of agentInfo?.failedFiles ?? []) {
    issues.push(
      `- Agent file failed to parse: ${file.path}\n  Error: ${file.error}`,
    )
  }
  for (const error of settingsErrors) {
    const where = [error.file, error.path].filter(Boolean).join(' › ')
    issues.push(
      `- Settings${where ? ` (${where})` : ''}: ${error.message}${error.suggestion ? `\n  Suggested fix: ${error.suggestion}` : ''}`,
    )
  }
  for (const error of pluginErrors) {
    const where = ['plugin' in error && error.plugin, error.source]
      .filter(Boolean)
      .join(' @ ')
    issues.push(
      `- Plugin${where ? ` (${where})` : ''}: ${getPluginErrorMessage(error)}`,
    )
  }
  for (const disable of ineffectivePluginDisables) {
    issues.push(`- Plugin setting: ${formatIneffectivePluginDisable(disable)}`)
  }
  for (const warning of pluginWarnings) {
    const where = [
      'plugin' in warning ? warning.plugin : undefined,
      warning.source,
    ]
      .filter(Boolean)
      .join(' @ ')
    issues.push(
      `- Plugin note${where ? ` (${where})` : ''}: ${getPluginWarningMessage(warning)}`,
    )
  }
  for (const err of sandboxErrors) {
    issues.push(`- Sandbox: ${err}\n  (See /sandbox for install instructions)`)
  }
  for (const warning of [
    contextWarnings?.claudeMdWarning,
    contextWarnings?.agentWarning,
    contextWarnings?.unreachableRulesWarning,
  ]) {
    if (warning) {
      issues.push(`- ${warning.message}\n  ${warning.details.join('\n  ')}`)
    }
  }
  for (const validation of envValidationErrors) {
    issues.push(
      `- Environment variable ${validation.name}: ${validation.message}`,
    )
  }
  if (issues.length === 0) return null
  return [
    'Help me fix the issues reported by /doctor below.',
    '',
    'For each issue: briefly explain what the fix will do, then ask me to confirm before running any shell command that deletes files, modifies global config, or changes my installation. Safe read-only checks are fine without asking. If a suggested fix looks wrong for my setup, say so instead of running it.',
    '',
    issues.join('\n'),
  ].join('\n')
}

function ContextWarningSection({
  warning,
}: {
  warning: ContextWarning
}): React.ReactNode {
  return (
    <Tree.Node color="warning" label={warning.message}>
      {warning.details.map((detail, i) => (
        <Tree.Node key={i} dimColor>
          {detail}
        </Tree.Node>
      ))}
    </Tree.Node>
  )
}
