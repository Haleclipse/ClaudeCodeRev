import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { clamp } from '../ink/layout/geometry.js'
import {
  getLastProbeInput,
  setScrollProbeActive,
  subscribeScrollProbe,
} from '../ink/scrollProbe.js'
import {
  getDefaultScrollSpeedBase,
  getScrollWheelConfig,
  resetScrollWheelConfig,
  type ScrollWheelConfig,
} from '../ink/scrollWheelConfig.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import { Box, Text } from '../ink.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logError } from '../utils/log.js'
import { shortenHomePath } from '../utils/path.js'
import {
  getSettingsFilePathForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import { plural } from '../utils/stringUtils.js'
import { Pane } from './design-system/Pane.js'

/** The editor's terminal wheel sensitivity, read before the dialog opens */
type EditorSensitivity = {
  editor: string
  sensitivity: number | null
  recommended: number
}

type Props = {
  onDone: (result: string) => void
  /** Ask the scroll probe for preview text in the transcript */
  showDemoRuler?: boolean
  editorSensitivity?: EditorSensitivity | null
}

const MIN_SCROLL_SPEED = 1
const MAX_SCROLL_SPEED = 10
const SCROLL_SPEED_ENV = 'CLAUDE_CODE_SCROLL_SPEED'

/**
 * The /scroll-speed dialog. Left and right set CLAUDE_CODE_SCROLL_SPEED in the
 * process, so the next wheel event uses the new value; Enter saves it to the
 * user settings `env`.
 */
export function ScrollSpeedDialog({
  onDone,
  showDemoRuler = true,
  editorSensitivity = null,
}: Props): React.ReactNode {
  // CLAUDE_CODE_SCROLL_SPEED as it was when the dialog opened
  const initialEnvRef = useRef(process.env[SCROLL_SPEED_ENV])
  const config = getScrollWheelConfig()
  const autoSpeed = getDefaultScrollSpeedBase(
    config.xtermJs,
    config.wheelFlood,
    config.wtSession,
  )
  const [speed, setSpeed] = useState(() =>
    clamp(Math.round(config.base), MIN_SCROLL_SPEED, MAX_SCROLL_SPEED),
  )
  const [isSet, setIsSet] = useState(initialEnvRef.current !== undefined)
  const sawWheelRef = useRef(false)
  const sawTrackpadRef = useRef(false)
  // Where events are neither xterm.js nor wheel-flood ones, note whether they
  // come from a wheel or a trackpad
  const classifyDevice = !config.xtermJs && !config.wheelFlood

  useEffect(() => {
    setScrollProbeActive(true, { demoRuler: showDemoRuler })
    const unsubscribe = classifyDevice
      ? subscribeScrollProbe(() => {
          const input = getLastProbeInput()
          if (!input) return
          if (input.wheelMode) sawWheelRef.current = true
          else sawTrackpadRef.current = true
        })
      : undefined
    return () => {
      unsubscribe?.()
      setScrollProbeActive(false)
    }
  }, [showDemoRuler, classifyDevice])

  function adjust(delta: number): void {
    const next = clamp(speed + delta, MIN_SCROLL_SPEED, MAX_SCROLL_SPEED)
    if (next === speed) return
    process.env[SCROLL_SPEED_ENV] = String(next)
    resetScrollWheelConfig()
    setIsSet(true)
    setSpeed(next)
  }

  function resetToAuto(): void {
    delete process.env[SCROLL_SPEED_ENV]
    resetScrollWheelConfig()
    setSpeed(clamp(Math.round(autoSpeed), MIN_SCROLL_SPEED, MAX_SCROLL_SPEED))
    setIsSet(false)
  }

  function restoreEnv(): void {
    if (initialEnvRef.current === undefined) {
      delete process.env[SCROLL_SPEED_ENV]
    } else {
      process.env[SCROLL_SPEED_ENV] = initialEnvRef.current
    }
    resetScrollWheelConfig()
  }

  function cancel(): void {
    restoreEnv()
    onDone('Scroll speed unchanged')
  }

  function save(): void {
    const resetsToAuto = !isSet
    const env = {
      [SCROLL_SPEED_ENV]: resetsToAuto ? undefined : String(speed),
    }
    const { error } = updateSettingsForSource('userSettings', { env })
    if (error) {
      logError(error)
      restoreEnv()
      onDone(`Couldn't save scroll speed: ${error.message}`)
      return
    }
    logEvent('tengu_scroll_speed_set', {
      scroll_speed: resetsToAuto ? autoSpeed : speed,
      scroll_speed_auto: autoSpeed,
      reset_to_auto: resetsToAuto,
      xterm_js: config.xtermJs,
      wheel_flood: config.wheelFlood,
      wt_session: config.wtSession,
      use_decay_curve: config.useDecayCurve,
      saw_scroll_wheel: sawWheelRef.current,
      saw_trackpad: sawTrackpadRef.current,
      editor_wheel_sensitivity: editorSensitivity?.sensitivity ?? undefined,
      term_program:
        config.termProgram as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      term_program_version:
        config.termProgramVersion as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    const settingsFile = `\`${shortenHomePath(getSettingsFilePathForSource('userSettings') ?? 'settings.json')}\``
    onDone(
      resetsToAuto
        ? `Scroll speed reset to auto (${autoSpeed} ${plural(autoSpeed, 'line')} per notch) · removed from ${settingsFile}`
        : `Scroll speed set to ${speed} ${plural(speed, 'line')} per notch · saved to ${settingsFile}`,
    )
  }

  function handleKeyDown(e: KeyboardEvent): void {
    if (e.key === 'left') {
      e.preventDefault()
      adjust(-1)
    } else if (e.key === 'right') {
      e.preventDefault()
      adjust(1)
    } else if (e.key === 'return') {
      e.preventDefault()
      save()
    } else if (
      e.key === 'escape' ||
      (e.ctrl && (e.key === 'c' || e.key === 'd'))
    ) {
      e.preventDefault()
      cancel()
    } else if (e.key === 'r') {
      e.preventDefault()
      resetToAuto()
    }
  }

  const isAuto = !isSet
  return (
    <Box
      flexDirection="column"
      tabIndex={0}
      autoFocus
      onKeyDown={handleKeyDown}
    >
      <Pane color="permission">
        <Box flexDirection="column">
          <Text bold>Scroll speed</Text>
          <Box height={1} />
          <Box>
            <Text color="permission">{renderSlider(speed)}</Text>
            <Text>
              {'  '}
              {speed} {plural(speed, 'line')} per wheel notch
            </Text>
            {isAuto && <Text dimColor> (auto)</Text>}
            {!isAuto && <Text dimColor> · auto is {autoSpeed}</Text>}
          </Box>
          <Box height={1} />
          <InfoRow label="Terminal" value={describeTerminal(config)} />
          {editorSensitivity && (
            <InfoRow
              label="Editor"
              value={describeEditorSensitivity(editorSensitivity)}
            />
          )}
          <Box height={1} />
          <Text dimColor>
            Scroll to feel it · ←/→ adjust · r reset to auto · Enter save · Esc
            cancel
          </Text>
        </Box>
      </Pane>
    </Box>
  )
}

function InfoRow({
  label,
  value,
}: {
  label: string
  value: string
}): React.ReactNode {
  return (
    <Box>
      <Box width={12}>
        <Text dimColor>{label}</Text>
      </Box>
      <Text>{value}</Text>
    </Box>
  )
}

function renderSlider(speed: number): string {
  const filled = clamp(speed, MIN_SCROLL_SPEED, MAX_SCROLL_SPEED)
  return '■'.repeat(filled) + '·'.repeat(MAX_SCROLL_SPEED - filled)
}

/** Terminal name, platform and the wheel event kind */
function describeTerminal(config: ScrollWheelConfig): string {
  const parts = [getTerminalName(config), getPlatformName(config.platform)]
  if (config.wheelFlood) parts.push('high-rate wheel events')
  else if (config.xtermJs) parts.push('xterm.js')
  else if (config.wtSession) parts.push('Windows Terminal')
  return parts.join(' · ')
}

function getTerminalName(config: ScrollWheelConfig): string {
  if (process.env.CURSOR_TRACE_ID !== undefined) return 'Cursor'
  const askpass = process.env.VSCODE_GIT_ASKPASS_MAIN ?? ''
  if (askpass.includes('cursor')) return 'Cursor (remote)'
  if (askpass.includes('windsurf')) return 'Windsurf'
  if (askpass.includes('antigravity')) return 'Antigravity'
  if (config.termProgram === 'vscode') {
    return `VS Code${config.termProgramVersion !== 'unset' ? ` ${config.termProgramVersion}` : ''}`
  }
  switch (config.termProgram) {
    case 'unset':
      return config.wtSession || config.platform === 'win32'
        ? 'Windows console'
        : 'terminal'
    case 'iTerm.app':
      return 'iTerm2'
    case 'Apple_Terminal':
      return 'Terminal.app'
    case 'ghostty':
      return 'Ghostty'
    case 'WezTerm':
      return 'WezTerm'
    case 'WarpTerminal':
      return 'Warp'
    default:
      return config.termProgram
  }
}

function getPlatformName(platform: NodeJS.Platform): string {
  switch (platform) {
    case 'darwin':
      return 'macOS'
    case 'win32':
      return 'Windows'
    case 'linux':
      return 'Linux'
    default:
      return platform
  }
}

function describeEditorSensitivity(setting: EditorSensitivity): string {
  const editor = setting.editor === 'VSCode' ? 'VS Code' : setting.editor
  if (setting.sensitivity === null) {
    return `${editor} wheel sensitivity unset · /terminal-setup sets it to ${setting.recommended}`
  }
  if (setting.sensitivity >= setting.recommended) {
    return `${editor} wheel sensitivity ${setting.sensitivity}`
  }
  return `${editor} wheel sensitivity ${setting.sensitivity} · /terminal-setup raises it to ${setting.recommended}`
}
