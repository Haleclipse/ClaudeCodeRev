import { feature } from 'bun:bundle'
import * as React from 'react'
import { isSuspendSupported } from 'src/ink/components/App.js'
import { Box, Text } from 'src/ink.js'
import type { ChordFormat } from '../../keybindings/chordFormat.js'
// Side-effect import; no visible usage.
import '../../bootstrap/state.js'
import { isKeybindingCustomizationEnabled } from '../../keybindings/loadUserBindings.js'
import { useShortcutChord } from '../../keybindings/useShortcutChord.js'
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { isFastModeAvailable, isFastModeEnabled } from '../../utils/fastMode.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { getNewlineInstructions } from './utils.js'

/** Format a shortcut for display in the help menu (e.g., "ctrl+o" → "ctrl + o") */
function formatShortcut(shortcut: string): string {
  return shortcut.replaceAll('+', ' + ')
}

/** Chord format for KeyboardShortcutHint in the help menu ("ctrl + o") */
const HELP_MENU_CHORD_FORMAT: ChordFormat = { keyCase: 'lower', modSep: ' + ' }

type Props = {
  dimColor?: boolean
  fixedWidth?: boolean
  gap?: number
  paddingX?: number
}

export function PromptInputHelpMenu(props: Props): React.ReactNode {
  const { dimColor, fixedWidth, gap, paddingX } = props

  // Get configured shortcuts from keybinding system
  const transcriptShortcut = formatShortcut(
    useShortcutDisplay('app:toggleTranscript', 'Global', 'ctrl+o'),
  )
  // Chords (not display strings) for the KeyboardShortcutHint rows
  const todosShortcut = useShortcutChord('app:toggleTodos', 'Global', 'ctrl+t')
  const undoShortcut = useShortcutChord('chat:undo', 'Chat', 'ctrl+_')
  const stashShortcut = useShortcutChord('chat:stash', 'Chat', 'ctrl+s')
  const cycleModeShortcut = useShortcutChord(
    'chat:cycleMode',
    'Chat',
    'shift+tab',
  )
  const modelPickerShortcut = useShortcutChord(
    'chat:modelPicker',
    'Chat',
    'alt+p',
  )
  const fastModeShortcut = useShortcutChord('chat:fastMode', 'Chat', 'alt+o')
  const externalEditorShortcut = useShortcutChord(
    'chat:externalEditor',
    'Chat',
    'ctrl+g',
  )
  const terminalShortcut = formatShortcut(
    useShortcutDisplay('app:toggleTerminal', 'Global', 'meta+j'),
  )
  const imagePasteShortcut = useShortcutChord(
    'chat:imagePaste',
    'Chat',
    'ctrl+v',
  )

  // Compute terminal shortcut element outside JSX to satisfy feature() constraint
  const terminalShortcutElement = feature('TERMINAL_PANEL') ? (
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_terminal_panel', false) ? (
      <Box>
        <Text dimColor={dimColor}>{terminalShortcut} for terminal</Text>
      </Box>
    ) : null
  ) : null

  return (
    <Box paddingX={paddingX} flexDirection="row" gap={gap}>
      <Box flexDirection="column" width={fixedWidth ? 24 : undefined}>
        <Box>
          <Text dimColor={dimColor}>! for shell mode</Text>
        </Box>
        <Box>
          <Text dimColor={dimColor}>/ for commands</Text>
        </Box>
        <Box>
          <Text dimColor={dimColor}>@ for file paths</Text>
        </Box>
        <Box>
          <Text dimColor={dimColor}>& for background</Text>
        </Box>
        <Box>
          <Text dimColor={dimColor}>/btw for side question</Text>
        </Box>
      </Box>
      <Box flexDirection="column" width={fixedWidth ? 35 : undefined}>
        <Box>
          <Text dimColor={dimColor}>double tap esc to clear input</Text>
        </Box>
        <Box>
          <Text dimColor={dimColor}>
            <KeyboardShortcutHint
              chord={cycleModeShortcut}
              action={
                "external" === 'ant' ? 'cycle modes' : 'auto-accept edits'
              }
              format={HELP_MENU_CHORD_FORMAT}
            />
          </Text>
        </Box>
        <Box>
          <Text dimColor={dimColor}>
            {transcriptShortcut} for verbose output
          </Text>
        </Box>
        <Box>
          <Text dimColor={dimColor}>
            <KeyboardShortcutHint
              chord={todosShortcut}
              action="toggle tasks"
              format={HELP_MENU_CHORD_FORMAT}
            />
          </Text>
        </Box>
        {terminalShortcutElement}
        <Box>
          <Text dimColor={dimColor}>{getNewlineInstructions()}</Text>
        </Box>
      </Box>
      <Box flexDirection="column">
        <Box>
          <Text dimColor={dimColor}>
            <KeyboardShortcutHint
              chord={undoShortcut}
              action="undo"
              format={HELP_MENU_CHORD_FORMAT}
            />
          </Text>
        </Box>
        {isSuspendSupported() && (
          <Box>
            <Text dimColor={dimColor}>
              <KeyboardShortcutHint
                chord="ctrl+z"
                action="suspend"
                format={HELP_MENU_CHORD_FORMAT}
              />
            </Text>
          </Box>
        )}
        <Box>
          <Text dimColor={dimColor}>
            <KeyboardShortcutHint
              chord={imagePasteShortcut}
              action="paste images"
              format={HELP_MENU_CHORD_FORMAT}
            />
          </Text>
        </Box>
        <Box>
          <Text dimColor={dimColor}>
            <KeyboardShortcutHint
              chord={modelPickerShortcut}
              action="switch model"
              format={HELP_MENU_CHORD_FORMAT}
            />
          </Text>
        </Box>
        {isFastModeEnabled() && isFastModeAvailable() && (
          <Box>
            <Text dimColor={dimColor}>
              <KeyboardShortcutHint
                chord={fastModeShortcut}
                action="toggle fast mode"
                format={HELP_MENU_CHORD_FORMAT}
              />
            </Text>
          </Box>
        )}
        <Box>
          <Text dimColor={dimColor}>
            <KeyboardShortcutHint
              chord={stashShortcut}
              action="stash prompt"
              format={HELP_MENU_CHORD_FORMAT}
            />
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text dimColor={dimColor}>
            <KeyboardShortcutHint
              chord={externalEditorShortcut}
              action="edit in $EDITOR"
              format={HELP_MENU_CHORD_FORMAT}
            />
          </Text>
        </Box>
        {isKeybindingCustomizationEnabled() && (
          <Box>
            <Text dimColor={dimColor}>/keybindings to customize</Text>
          </Box>
        )}
      </Box>
    </Box>
  )
}
