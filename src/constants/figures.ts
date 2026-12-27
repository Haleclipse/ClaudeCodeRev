import { getPlatform } from '../utils/platform.js'

// The former is better vertically aligned, but isn't usually supported on Windows/Linux
export const BLACK_CIRCLE = getPlatform() === 'macos' ? '⏺' : '●'
export const BULLET_OPERATOR = '∙'
export const SEARCH_ICON = '\u2315' // ⌕ - default SearchBox prefix
export const TEARDROP_ASTERISK = '✻'
export const UP_ARROW = '\u2191' // ↑ - used for opus 1m merge notice
export const DOWN_ARROW = '\u2193' // ↓ - used for scroll hint
export const LEFT_ARROW = '\u2190' // ← - used for the /agents tab-switch hint
export const RIGHT_ARROW = '\u2192' // → - used for the /agents tab-switch hint
export const LIGHTNING_BOLT = '↯' // \u21af - used for fast mode indicator
export const EFFORT_LOW = '○' // \u25cb - effort level: low
export const EFFORT_MEDIUM = '◐' // \u25d0 - effort level: medium
export const EFFORT_HIGH = '●' // \u25cf - effort level: high
export const EFFORT_XHIGH = '◉' // \u25c9 - effort level: xhigh (Opus 4.7 only)
export const EFFORT_MAX = '◈' // \u25c8 - effort level: max (Opus 4.6/4.7 only)
export const GOAL_ICON = '\u25ce' // ◎ - active /goal indicator

// Media/trigger status indicators
export const PLAY_ICON = '\u25b6' // ▶
export const PAUSE_ICON = '\u23f8' // ⏸

// MCP subscription indicators
export const REFRESH_ARROW = '\u21bb' // ↻ - used for resource update indicator
export const CHANNEL_ARROW = '\u2190' // ← - inbound channel message indicator
export const INJECTED_ARROW = '\u2192' // → - cross-session injected message indicator
export const FORK_GLYPH = '\u2442' // ⑂ - fork directive indicator

// Review status indicators (ultrareview diamond states)
export const DIAMOND_OPEN = '\u25c7' // ◇ - running
export const DIAMOND_FILLED = '\u25c6' // ◆ - completed/failed
export const REFERENCE_MARK = '\u203b' // ※ - komejirushi, away-summary recap marker
export const WARNING_SIGN = '\u26a0' // ⚠ - warning sign (no variation selector)
export const FRAME_ICON = '\u29c9' // ⧉ - frame links of a job

// Issue flag indicator
export const FLAG_ICON = '\u2691' // ⚑ - used for issue flag banner

// Blockquote indicator
export const BLOCKQUOTE_BAR = '\u258e' // ▎ - left one-quarter block, used as blockquote line prefix
export const FULL_BLOCK = '\u2588' // █
export const HEAVY_HORIZONTAL = '\u2501' // ━ - heavy box-drawing horizontal
export const LIGHT_HORIZONTAL = '─' // ─ - light box-drawing horizontal

// Bridge status indicators
export const BRIDGE_SPINNER_FRAMES = [
  '\u00b7|\u00b7',
  '\u00b7/\u00b7',
  '\u00b7\u2014\u00b7',
  '\u00b7\\\u00b7',
]
export const BRIDGE_READY_INDICATOR = '\u00b7\u2714\ufe0e\u00b7'
export const BRIDGE_FAILED_INDICATOR = '\u00d7'

// Tree connectors (design-system Tree, treeify defaults)
export const TREE_CHARS = {
  branch: '\u251c', // ├
  last: '\u2514', // └
  pipe: '\u2502', // │
}
