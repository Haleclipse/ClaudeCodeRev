// These constants are in a separate file to avoid circular dependency issues.
// Do NOT add imports to this file - it must remain dependency-free.

export const NOTIFICATION_CHANNELS = [
  'auto',
  'iterm2',
  'iterm2_with_bell',
  'terminal_bell',
  'kitty',
  'ghostty',
  'notifications_disabled',
] as const

// Valid editor modes (excludes deprecated 'emacs' which is auto-migrated to 'normal')
export const EDITOR_MODES = ['normal', 'vim'] as const

// Valid ways for spawned teammates to execute
export const TEAMMATE_MODES = ['auto', 'tmux', 'in-process'] as const

// Built-in color themes
export const THEME_NAMES = [
  'dark',
  'light',
  'light-daltonized',
  'dark-daltonized',
  'light-ansi',
  'dark-ansi',
] as const

// Theme preferences: a built-in theme, or 'auto' to follow the system
export const THEME_SETTINGS = ['auto', ...THEME_NAMES] as const
