// Only the dependency imports and an unread prefix constant are visible; the
// module has no visible members. The two React imports each leave their own
// binding.
import 'react/compiler-runtime'
import 'react'
import 'react'
import { FRAME_ICON } from '../constants/figures.js'
import '../hooks/useTerminalSize.js'
import '../ink/stringWidth.js'
import '../ink.js'
import '../keybindings/useShortcutChord.js'
import '../keybindings/useKeybinding.js'
import '../services/analytics/featureHealth.js'
import '../state/appStoreContext.js'
import '../utils/browser.js'
import '../utils/truncate.js'
import './design-system/KeyboardShortcutHint.js'
import '../keybindings/chordFormat.js'

const UNUSED_ISSUE_FRAME_PREFIX = `${FRAME_ICON}  `
