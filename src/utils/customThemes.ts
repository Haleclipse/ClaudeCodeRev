/**
 * User and plugin defined themes.
 *
 * A theme is a `{ name, base, overrides }` JSON file. User themes live in
 * `<config dir>/themes/<slug>.json`; plugin themes carry a `<plugin>:` slug
 * prefix. The theme setting refers to one as `custom:<slug>`.
 */

import chokidar from 'chokidar'
import { readdirSync, readFileSync, statSync } from 'fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'fs/promises'
import { basename, extname, join } from 'path'
import { createStore } from '../state/store.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import {
  errorMessage,
  getErrnoCode,
  isENOENT,
  isFsInaccessible,
} from './errors.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import {
  getTheme,
  isThemeName,
  isValidColor,
  type Theme,
  type ThemeName,
} from './theme.js'

export type CustomThemeSource = 'user' | { plugin: string }

export type CustomTheme = {
  slug: string
  name: string
  base: ThemeName
  overrides: Partial<Theme>
  source: CustomThemeSource
}

const CUSTOM_THEME_PREFIX = 'custom:'
const MAX_THEME_FILE_BYTES = 256 * 1024

/** slug -> base theme, for resolving `custom:<slug>` outside React. */
let slugToBase: Map<string, ThemeName> | undefined

export function getCustomThemeBase(slug: string): ThemeName | undefined {
  return slugToBase?.get(slug)
}

export function registerThemeBases(themes: readonly CustomTheme[]): void {
  slugToBase ??= new Map()
  for (const theme of themes) {
    slugToBase.set(theme.slug, theme.base)
  }
}

/** Themes contributed by plugins. */
export const pluginThemeStore = createStore<CustomTheme[]>([])

export function getCustomThemesDir(): string {
  return join(getClaudeConfigHomeDir(), 'themes')
}

export function toCustomThemeSetting(slug: string): `custom:${string}` {
  return `${CUSTOM_THEME_PREFIX}${slug}`
}

export function getCustomThemeSlug(setting: string): string | null {
  return setting.startsWith(CUSTOM_THEME_PREFIX)
    ? setting.slice(CUSTOM_THEME_PREFIX.length)
    : null
}

function parseTheme(
  slug: string,
  content: string,
  source: CustomThemeSource,
): CustomTheme | undefined {
  let data: unknown
  try {
    data = jsonParse(content)
  } catch {
    logForDebugging(`[theme] ${slug}.json: invalid JSON`, { level: 'warn' })
    return
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return
  const theme = data as {
    name?: unknown
    base?: unknown
    overrides?: unknown
  }
  const base = isThemeName(theme.base) ? theme.base : 'dark'
  const name = typeof theme.name === 'string' ? theme.name : slug
  const overrides: Record<string, string> = {}
  if (typeof theme.overrides === 'object' && theme.overrides !== null) {
    const preset = getTheme(base)
    for (const [key, value] of Object.entries(theme.overrides)) {
      if (Object.hasOwn(preset, key) && isValidColor(value)) {
        overrides[key] = value
      }
    }
  }
  return { slug, name, base, overrides, source }
}

function readThemeFile(
  path: string,
  slug: string,
  source: CustomThemeSource,
): CustomTheme | undefined {
  let content: string
  try {
    if (statSync(path).size > MAX_THEME_FILE_BYTES) {
      logForDebugging(`[theme] ${path} exceeds 256KB; skipping`, {
        level: 'warn',
      })
      return
    }
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(`[theme] failed to read ${path}`, { level: 'warn' })
    }
    return
  }
  return parseTheme(slug, content, source)
}

async function readThemeFileAsync(
  path: string,
  slug: string,
  source: CustomThemeSource,
): Promise<CustomTheme | undefined> {
  let content: string
  try {
    if ((await stat(path)).size > MAX_THEME_FILE_BYTES) {
      logForDebugging(`[theme] ${path} exceeds 256KB; skipping`, {
        level: 'warn',
      })
      return
    }
    content = await readFile(path, 'utf8')
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(`[theme] failed to read ${path}`, { level: 'warn' })
    }
    return
  }
  return parseTheme(slug, content, source)
}

/** Loads every `.json` theme in a directory, or a single theme file. */
export function loadThemesFromPath(
  path: string,
  source: CustomThemeSource,
  slugPrefix = '',
): CustomTheme[] {
  let entries: string[]
  try {
    entries = readdirSync(path)
  } catch (error) {
    if (getErrnoCode(error) === 'ENOTDIR') {
      const theme = readThemeFile(
        path,
        slugPrefix + basename(path, '.json'),
        source,
      )
      return theme ? [theme] : []
    }
    if (!isFsInaccessible(error)) {
      logForDebugging(`[theme] readdir ${path} failed`, { level: 'warn' })
    }
    return []
  }
  const themes: CustomTheme[] = []
  for (const entry of entries) {
    if (extname(entry) !== '.json') continue
    const theme = readThemeFile(
      join(path, entry),
      slugPrefix + basename(entry, '.json'),
      source,
    )
    if (theme) themes.push(theme)
  }
  return themes
}

/** Same as loadThemesFromPath without blocking the event loop (plugins). */
export async function loadThemesFromPathAsync(
  path: string,
  source: CustomThemeSource,
  slugPrefix = '',
): Promise<CustomTheme[]> {
  let entries: string[]
  try {
    entries = await readdir(path)
  } catch (error) {
    if (getErrnoCode(error) === 'ENOTDIR') {
      const theme = await readThemeFileAsync(
        path,
        slugPrefix + basename(path, '.json'),
        source,
      )
      return theme ? [theme] : []
    }
    if (!isFsInaccessible(error)) {
      logForDebugging(`[theme] readdir ${path} failed`, { level: 'warn' })
    }
    return []
  }
  const themes: CustomTheme[] = []
  for (const entry of entries) {
    if (extname(entry) !== '.json') continue
    const theme = await readThemeFileAsync(
      join(path, entry),
      slugPrefix + basename(entry, '.json'),
      source,
    )
    if (theme) themes.push(theme)
  }
  return themes
}

export function loadUserThemes(): CustomTheme[] {
  const themes = loadThemesFromPath(getCustomThemesDir(), 'user')
  slugToBase = new Map(themes.map(theme => [theme.slug, theme.base]))
  registerThemeBases(pluginThemeStore.getState())
  return themes.sort((a, b) => a.name.localeCompare(b.name))
}

export async function saveCustomTheme(theme: CustomTheme): Promise<void> {
  const dir = getCustomThemesDir()
  await mkdir(dir, { recursive: true })
  const file = {
    name: theme.name,
    base: theme.base,
    overrides: theme.overrides,
  }
  await writeFile(
    join(dir, `${theme.slug}.json`),
    jsonStringify(file, null, 2) + '\n',
    'utf8',
  )
}

export function slugifyThemeName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'theme'
  )
}

/** Calls `onChange` when a theme file is added, changed or removed. */
export function watchCustomThemesDir(onChange: () => void): () => void {
  const watcher = chokidar.watch(getCustomThemesDir(), {
    persistent: true,
    ignoreInitial: true,
    depth: 0,
    awaitWriteFinish: {
      stabilityThreshold: 300,
      pollInterval: 100,
    },
    ignorePermissionErrors: true,
  })
  watcher.on('add', onChange)
  watcher.on('change', onChange)
  watcher.on('unlink', onChange)
  watcher.on('error', error =>
    logForDebugging(`[theme] watcher error: ${errorMessage(error)}`, {
      level: 'warn',
    }),
  )
  return () => void watcher.close()
}
