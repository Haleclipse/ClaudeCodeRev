import React, { useRef, useState } from 'react'
import TextInput from '../../components/TextInput.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { getScrollWheelConfig } from '../../ink/scrollWheelConfig.js'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import {
  is1PEventLoggingEnabled,
  logEventTo1PAwaitable,
} from '../../services/analytics/firstPartyEventLogger.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import {
  defaultState,
  getFullscreenEntryPath,
  isFullscreenEnvEnabled,
} from '../../utils/fullscreen.js'
import { logError } from '../../utils/log.js'
import { redact } from '../../utils/redact.js'
import { relaunchSession } from '../../utils/relaunch.js'
import {
  getInitialSettings,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'

const TUI_MODES = ['default', 'fullscreen']

/** Restart the session on the renderer just saved. */
function restartWithRenderer(mode: 'default' | 'fullscreen') {
  return relaunchSession({
    freshIfNoTranscript: true,
    env: { CLAUDE_CODE_TUI_JUST_SWITCHED: mode },
    dropEnv: [
      'CLAUDE_CODE_NO_FLICKER',
      'CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN',
      'CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL',
    ],
  })
}

/**
 * Asks why fullscreen mode is being left, before restarting on the default
 * renderer.
 */
function TuiOptOutFeedback({
  fromEntryPath,
  bounce,
  onDone,
}: {
  fromEntryPath: ReturnType<typeof getFullscreenEntryPath>
  bounce: boolean
  onDone: LocalJSXCommandOnDone
}): React.ReactNode {
  const [reason, setReason] = useState('')
  const [cursorOffset, setCursorOffset] = useState(0)
  const { columns } = useTerminalSize()
  const submittedRef = useRef(false)

  const handleSubmit = async (input: string) => {
    if (submittedRef.current) return
    submittedRef.current = true
    const trimmed = input.trim()
    if (trimmed) {
      await logEventTo1PAwaitable('tengu_tui_optout_reason', {
        reason: redact(
          trimmed,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        from_entry_path:
          fromEntryPath as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        bounce,
        downsell_gate: defaultState.downsellGateCached === true,
      }).catch(logError)
    }
    restartWithRenderer('default').catch(error => {
      logError(error)
      onDone(
        `Couldn't switch renderers — ${error instanceof Error ? error.message : String(error)}. The setting was saved; restart Claude Code to apply it.`,
        { display: 'system' },
      )
    })
  }

  // Esc skips, like submitting nothing
  useKeybinding('confirm:no', () => void handleSubmit(''), {
    context: 'Settings',
  })

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text>
        To help us make fullscreen mode better, what made you switch back?
        (optional, Enter to skip)
      </Text>
      <Box flexDirection="row" gap={1}>
        <Text>&gt;</Text>
        <TextInput
          value={reason}
          onChange={setReason}
          onSubmit={handleSubmit}
          placeholder={'e.g., "couldn’t copy text"'}
          focus
          showCursor
          columns={Math.max(10, columns - 4)}
          cursorOffset={cursorOffset}
          onChangeCursorOffset={setCursorOffset}
        />
      </Box>
    </Box>
  )
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  const arg = args.trim().toLowerCase()
  const currentRenderer =
    getInitialSettings().tui ??
    (isFullscreenEnvEnabled() ? 'fullscreen' : 'default')
  if (arg === '') {
    onDone(
      `Current renderer: ${currentRenderer}. Usage: /tui <${TUI_MODES.join('|')}>`,
      { display: 'system' },
    )
    return null
  }
  if (!TUI_MODES.includes(arg)) {
    onDone(`Unknown renderer "${arg}". Usage: /tui <${TUI_MODES.join('|')}>`, {
      display: 'system',
    })
    return null
  }
  const mode = arg as 'default' | 'fullscreen'
  if (isBgSession()) {
    onDone(
      'Renderer switching isn’t available in a background session — press ← to detach and run /tui from a foreground session.',
      { display: 'system' },
    )
    return null
  }
  const fullscreen = mode === 'fullscreen'
  // Already on the requested renderer but with `tui` unset: the setting is
  // still written, without restarting.
  const alreadyUsing = fullscreen === isFullscreenEnvEnabled()
  if (alreadyUsing && getInitialSettings().tui !== undefined) {
    onDone(`Already using the ${mode} renderer.`, { display: 'system' })
    return null
  }
  // The restart would take running background tasks with it
  if (!alreadyUsing) {
    const tasks = context.taskRegistry.all()
    const hasActiveTasks = (
      Object.values(tasks) as Array<{ status: string; type: string }>
    ).some(
      task =>
        (task.status === 'running' || task.status === 'pending') &&
        task.type !== 'remote_agent' &&
        task.type !== 'mcp_task',
    )
    if (hasActiveTasks) {
      logEvent('tengu_tui_refused', { active_tasks: true })
      onDone(
        'Cannot switch renderers while background tasks are running — wait for them to finish (or stop them via /tasks), then run /tui again.',
        { display: 'system' },
      )
      return null
    }
  }
  const entryPath = getFullscreenEntryPath()
  const { error } = updateSettingsForSource('userSettings', { tui: mode })
  if (error) {
    onDone(`Failed to save setting: ${error.message}`, { display: 'system' })
    return null
  }
  const scrollConfig = getScrollWheelConfig()
  // Back to default right after switching to fullscreen, or after getting it
  // from the tengu_amber_creek gate
  const bounce =
    (process.env.CLAUDE_CODE_TUI_JUST_SWITCHED === 'fullscreen' ||
      entryPath === 'downsell_on' ||
      defaultState.downsellGateCached === true) &&
    mode === 'default'
  logEvent('tengu_tui_command', {
    fullscreen,
    from: currentRenderer as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    to: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    from_entry_path:
      entryPath as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    session_age_ms: Math.round(process.uptime() * 1000),
    bounce,
    scroll_decay_curve: scrollConfig.useDecayCurve,
    scroll_base: scrollConfig.base,
    scroll_xtermjs: scrollConfig.xtermJs,
  })
  if (alreadyUsing) {
    onDone(`Already using the ${mode} renderer.`, { display: 'system' })
    return null
  }
  if (
    mode === 'default' &&
    (bounce || entryPath === 'gb_on') &&
    is1PEventLoggingEnabled() &&
    isPolicyAllowed('allow_product_feedback')
  ) {
    return (
      <TuiOptOutFeedback
        fromEntryPath={entryPath}
        bounce={bounce}
        onDone={onDone}
      />
    )
  }
  return restartWithRenderer(mode).catch(error => {
    logError(error)
    onDone(
      `Couldn't switch renderers — ${error instanceof Error ? error.message : String(error)}. The setting was saved; restart Claude Code to apply it.`,
      { display: 'system' },
    )
    return null
  })
}
