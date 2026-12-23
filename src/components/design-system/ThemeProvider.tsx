import { feature } from 'bun:bundle'
import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import useStdin from '../../ink/hooks/use-stdin.js'
import {
  type CustomTheme,
  getCustomThemeSlug,
  loadUserThemes,
  pluginThemeStore,
  watchCustomThemesDir,
} from '../../utils/customThemes.js'
import {
  getConfigSetting,
  setUserSetting,
} from '../../utils/settings/configSettings.js'
import {
  getSystemThemeName,
  type SystemTheme,
} from '../../utils/systemTheme.js'
import {
  applyThemeOverrides,
  getTheme,
  type Theme,
  type ThemeName,
  type ThemeSetting,
} from '../../utils/theme.js'

type ThemeContextValue = {
  /** The saved user preference. May be 'auto'. */
  themeSetting: ThemeSetting
  setThemeSetting: (setting: ThemeSetting) => void
  setPreviewTheme: (setting: ThemeSetting) => void
  savePreview: () => void
  cancelPreview: () => void
  /** The resolved theme to render with. Never 'auto'. */
  currentTheme: ThemeName
  /** Colors of `currentTheme` with custom theme overrides applied. */
  resolvedTheme: Theme
  /** User themes followed by plugin themes. */
  customThemes: CustomTheme[]
  /** The custom theme in effect, if the setting selects one. */
  activeCustomTheme: CustomTheme | undefined
  reloadCustomThemes: () => void
  /** Colors to render instead of the active custom theme's (editor preview). */
  setPreviewOverrides: (overrides: Partial<Theme> | null) => void
}

// Non-'auto' default so useTheme() works without a provider (tests, tooling).
const DEFAULT_THEME: ThemeName = 'dark'

const ThemeContext = createContext<ThemeContextValue>({
  themeSetting: DEFAULT_THEME,
  setThemeSetting: () => {},
  setPreviewTheme: () => {},
  savePreview: () => {},
  cancelPreview: () => {},
  currentTheme: DEFAULT_THEME,
  resolvedTheme: getTheme(DEFAULT_THEME),
  customThemes: [],
  activeCustomTheme: undefined,
  reloadCustomThemes: () => {},
  setPreviewOverrides: () => {},
})

type Props = {
  children: React.ReactNode
  initialState?: ThemeSetting
  onThemeSave?: (setting: ThemeSetting) => void
}

function defaultInitialTheme(): ThemeSetting {
  return getConfigSetting('theme', 'dark').value
}

function defaultSaveTheme(setting: ThemeSetting): void {
  setUserSetting('theme', setting)
}

export function ThemeProvider({
  children,
  initialState,
  onThemeSave = defaultSaveTheme,
}: Props) {
  const [themeSetting, setThemeSetting] = useState(
    initialState ?? defaultInitialTheme,
  )
  const [previewTheme, setPreviewTheme] = useState<ThemeSetting | null>(null)
  const [previewOverrides, setPreviewOverrides] =
    useState<Partial<Theme> | null>(null)
  const [userThemes, setUserThemes] = useState(() => loadUserThemes())
  const pluginThemes = useSyncExternalStore(
    pluginThemeStore.subscribe,
    pluginThemeStore.getState,
  )
  const customThemes = useMemo(
    () => [...userThemes, ...pluginThemes],
    [userThemes, pluginThemes],
  )

  // Track terminal theme for 'auto' resolution. Seeds from $COLORFGBG (or
  // 'dark' if unset); the OSC 11 watcher corrects it on first poll.
  const [systemTheme, setSystemTheme] = useState<SystemTheme>(() =>
    (initialState ?? themeSetting) === 'auto' ? getSystemThemeName() : 'dark',
  )

  // The setting currently in effect (preview wins while picker is open)
  const activeSetting = previewTheme ?? themeSetting

  const reloadCustomThemes = () => setUserThemes(loadUserThemes())

  useEffect(() => watchCustomThemesDir(reloadCustomThemes), [])

  const { internal_querier } = useStdin()

  // Watch for live terminal theme changes while 'auto' is active.
  // Positive feature() pattern so the watcher import is dead-code-eliminated
  // in builds without AUTO_THEME.
  useEffect(() => {
    if (feature('AUTO_THEME')) {
      if (activeSetting !== 'auto' || !internal_querier) return
      let cleanup: (() => void) | undefined
      let cancelled = false
      void import('../../utils/systemThemeWatcher.js').then(
        ({ watchSystemTheme }) => {
          if (cancelled) return
          cleanup = watchSystemTheme(internal_querier, setSystemTheme)
        },
      )
      return () => {
        cancelled = true
        cleanup?.()
      }
    }
  }, [activeSetting, internal_querier])

  const customSlug = getCustomThemeSlug(activeSetting)
  const activeCustomTheme = customSlug
    ? customThemes.find(theme => theme.slug === customSlug)
    : undefined
  const currentTheme: ThemeName = activeCustomTheme
    ? activeCustomTheme.base
    : activeSetting === 'auto'
      ? systemTheme
      : customSlug
        ? 'dark'
        : (activeSetting as ThemeName)
  const resolvedTheme = useMemo(
    () =>
      applyThemeOverrides(
        getTheme(currentTheme),
        previewOverrides ?? activeCustomTheme?.overrides,
      ),
    [currentTheme, previewOverrides, activeCustomTheme],
  )

  const value = useMemo<ThemeContextValue>(
    () => ({
      themeSetting,
      setThemeSetting: (newSetting: ThemeSetting) => {
        setThemeSetting(newSetting)
        setPreviewTheme(null)
        // Switching to 'auto' restarts the watcher (activeSetting dep), whose
        // first poll fires immediately. Seed from the cache so the OSC
        // round-trip doesn't flash the wrong palette.
        if (newSetting === 'auto') {
          setSystemTheme(getSystemThemeName())
        }
        onThemeSave(newSetting)
      },
      setPreviewTheme: (newSetting: ThemeSetting) => {
        setPreviewTheme(newSetting)
        if (newSetting === 'auto') {
          setSystemTheme(getSystemThemeName())
        }
      },
      savePreview: () => {
        if (previewTheme !== null) {
          setThemeSetting(previewTheme)
          setPreviewTheme(null)
          onThemeSave(previewTheme)
        }
      },
      cancelPreview: () => {
        if (previewTheme !== null) {
          setPreviewTheme(null)
        }
      },
      currentTheme,
      resolvedTheme,
      customThemes,
      activeCustomTheme,
      reloadCustomThemes,
      setPreviewOverrides,
    }),
    [
      themeSetting,
      previewTheme,
      currentTheme,
      onThemeSave,
      resolvedTheme,
      customThemes,
      activeCustomTheme,
    ],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

/**
 * Returns the resolved theme for rendering (never 'auto') and a setter that
 * accepts any ThemeSetting (including 'auto').
 */
export function useTheme(): [ThemeName, (setting: ThemeSetting) => void] {
  const { currentTheme, setThemeSetting } = useContext(ThemeContext)
  return [currentTheme, setThemeSetting]
}

/**
 * Returns the raw theme setting as stored in config. Use this in UI that
 * needs to show 'auto' as a distinct choice (e.g., ThemePicker).
 */
export function useThemeSetting(): ThemeSetting {
  return useContext(ThemeContext).themeSetting
}

export function usePreviewTheme() {
  const { setPreviewTheme, savePreview, cancelPreview } =
    useContext(ThemeContext)
  return { setPreviewTheme, savePreview, cancelPreview }
}

/** The colors to render with, custom theme overrides included. */
export function useResolvedTheme(): Theme {
  return useContext(ThemeContext).resolvedTheme
}

export function useCustomThemes() {
  const {
    customThemes,
    activeCustomTheme,
    reloadCustomThemes,
    setPreviewOverrides,
  } = useContext(ThemeContext)
  return {
    customThemes,
    activeCustomTheme,
    reloadCustomThemes,
    setPreviewOverrides,
  }
}
