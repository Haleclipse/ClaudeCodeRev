/**
 * User keybinding configuration loader with hot-reload support.
 *
 * Loads keybindings from ~/.claude/keybindings.json and watches
 * for changes to reload them automatically.
 *
 * NOTE: User keybinding customization is gated by
 * isKeybindingCustomizationEnabled(); when it is disabled, the default
 * bindings are used.
 */

import chokidar, { type FSWatcher } from 'chokidar'
import { readFileSync } from 'fs'
import { readFile, stat } from 'fs/promises'
import { dirname, join } from 'path'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { logEvent } from '../services/analytics/index.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { errorMessage, isENOENT } from '../utils/errors.js'
import { createSignal, type Signal } from '../utils/signal.js'
import { jsonParse } from '../utils/slowOperations.js'
import { DEFAULT_BINDINGS } from './defaultBindings.js'
import { parseBindings } from './parser.js'
import type { ParsedBinding } from './types.js'
import {
  checkDuplicateKeysInJson,
  isKeybindingBlockArray,
  type KeybindingWarning,
  validateBindings,
} from './validate.js'

/**
 * Check if keybinding customization is enabled.
 *
 * Returns the tengu_keybinding_customization_release GrowthBook gate, which
 * defaults to true when GrowthBook has no value (e.g. Bedrock, Vertex).
 *
 * This function is exported so other parts of the codebase (e.g., /doctor)
 * can check the same condition consistently.
 */
export function isKeybindingCustomizationEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_keybinding_customization_release',
    true,
  )
}

/**
 * Time in milliseconds to wait for file writes to stabilize.
 */
const FILE_STABILITY_THRESHOLD_MS = 500

/**
 * Polling interval for checking file stability.
 */
const FILE_STABILITY_POLL_INTERVAL_MS = 200

/**
 * Result of loading keybindings, including any validation warnings.
 */
export type KeybindingsLoadResult = {
  bindings: ParsedBinding[]
  warnings: KeybindingWarning[]
}

/**
 * Loader state: the file watcher, cached bindings / warnings and the change
 * signal. Listeners on `changed` receive the full result when the file changes.
 */
export type KeybindingLoaderStore = {
  bindings: ParsedBinding[] | null
  warnings: KeybindingWarning[]
  watcher: FSWatcher | null
  initialized: boolean
  disposed: boolean
  /**
   * Tracks the date (YYYY-MM-DD) when we last logged a custom keybindings load event.
   * Used to ensure we fire the event at most once per day.
   */
  lastCustomBindingsLogDate: string | null
  changed: Signal<[result: KeybindingsLoadResult]>
  /** Clean up the file watcher. */
  [Symbol.dispose](): void
}

export function createKeybindingLoaderStore(): KeybindingLoaderStore {
  const store: KeybindingLoaderStore = {
    bindings: null,
    warnings: [],
    watcher: null,
    initialized: false,
    disposed: false,
    lastCustomBindingsLogDate: null,
    changed: createSignal<[result: KeybindingsLoadResult]>(),
    [Symbol.dispose]() {
      store.disposed = true
      if (store.watcher) {
        void store.watcher.close()
        store.watcher = null
      }
      store.changed.clear()
    },
  }
  return store
}

export const defaultKeybindingLoaderStore = createKeybindingLoaderStore()

/**
 * Log a telemetry event when custom keybindings are loaded, at most once per day.
 * This lets us estimate the percentage of users who customize their keybindings.
 */
function logCustomBindingsLoadedOncePerDay(
  store: KeybindingLoaderStore,
  userBindingCount: number,
): void {
  const today = new Date().toISOString().slice(0, 10)
  if (store.lastCustomBindingsLogDate === today) return
  store.lastCustomBindingsLogDate = today
  logEvent('tengu_custom_keybindings_loaded', {
    user_binding_count: userBindingCount,
  })
}

/**
 * Get the path to the user keybindings file.
 */
export function getKeybindingsPath(): string {
  return join(getClaudeConfigHomeDir(), 'keybindings.json')
}

/**
 * Parse default bindings (cached for performance).
 */
function getDefaultParsedBindings(): ParsedBinding[] {
  return parseBindings(DEFAULT_BINDINGS)
}

/**
 * Load and parse keybindings from user config file.
 * Returns merged default + user bindings along with validation warnings.
 *
 * Returns default bindings only when keybinding customization is disabled.
 */
export async function loadKeybindings(
  store: KeybindingLoaderStore,
): Promise<KeybindingsLoadResult> {
  const defaultBindings = getDefaultParsedBindings()

  // Skip user config loading when customization is disabled
  if (!isKeybindingCustomizationEnabled()) {
    return { bindings: defaultBindings, warnings: [] }
  }

  const userPath = getKeybindingsPath()

  try {
    const content = await readFile(userPath, 'utf-8')
    const parsed: unknown = jsonParse(content)

    // Extract bindings array from object wrapper format: { "bindings": [...] }
    let userBlocks: unknown
    if (typeof parsed === 'object' && parsed !== null && 'bindings' in parsed) {
      userBlocks = (parsed as { bindings: unknown }).bindings
    } else {
      // Invalid format - missing bindings property
      const errorMessage = 'keybindings.json must have a "bindings" array'
      const suggestion = 'Use format: { "bindings": [ ... ] }'
      logForDebugging(`[keybindings] Invalid keybindings.json: ${errorMessage}`)
      logFeatureBad(
        'keybinding_load_user_config',
        'keybinding_config_invalid_format',
      )
      return {
        bindings: defaultBindings,
        warnings: [
          {
            type: 'parse_error',
            severity: 'error',
            message: errorMessage,
            suggestion,
          },
        ],
      }
    }

    // Validate structure - bindings must be an array of valid keybinding blocks
    if (!isKeybindingBlockArray(userBlocks)) {
      const errorMessage = !Array.isArray(userBlocks)
        ? '"bindings" must be an array'
        : 'keybindings.json contains invalid block structure'
      const suggestion = !Array.isArray(userBlocks)
        ? 'Set "bindings" to an array of keybinding blocks'
        : 'Each block must have "context" (string) and "bindings" (object mapping keys to a string action or null)'
      logForDebugging(`[keybindings] Invalid keybindings.json: ${errorMessage}`)
      logFeatureBad(
        'keybinding_load_user_config',
        'keybinding_config_invalid_structure',
      )
      return {
        bindings: defaultBindings,
        warnings: [
          {
            type: 'parse_error',
            severity: 'error',
            message: errorMessage,
            suggestion,
          },
        ],
      }
    }

    const userParsed = parseBindings(userBlocks)
    logForDebugging(
      `[keybindings] Loaded ${userParsed.length} user bindings from ${userPath}`,
    )

    // User bindings come after defaults, so they override
    const mergedBindings = [...defaultBindings, ...userParsed]

    logCustomBindingsLoadedOncePerDay(store, userParsed.length)

    // Run validation on user config
    // First check for duplicate keys in raw JSON (JSON.parse silently drops earlier values)
    const duplicateKeyWarnings = checkDuplicateKeysInJson(content)
    const warnings = [
      ...duplicateKeyWarnings,
      ...validateBindings(userBlocks, mergedBindings),
    ]

    if (warnings.length > 0) {
      logForDebugging(
        `[keybindings] Found ${warnings.length} validation issue(s)`,
      )
    }

    logFeatureOk('keybinding_load_user_config')
    return { bindings: mergedBindings, warnings }
  } catch (error) {
    // File doesn't exist - use defaults (user can run /keybindings to create)
    if (isENOENT(error)) {
      logFeatureOk('keybinding_load_user_config')
      return { bindings: defaultBindings, warnings: [] }
    }

    // Other error - log and return defaults with warning
    logForDebugging(
      `[keybindings] Error loading ${userPath}: ${errorMessage(error)}`,
    )
    logFeatureBad(
      'keybinding_load_user_config',
      'keybinding_config_parse_error',
    )
    return {
      bindings: defaultBindings,
      warnings: [
        {
          type: 'parse_error',
          severity: 'error',
          message: `Failed to parse keybindings.json: ${errorMessage(error)}`,
        },
      ],
    }
  }
}

/**
 * Load keybindings synchronously (for initial render).
 * Uses cached value if available.
 */
export function loadKeybindingsSync(
  store: KeybindingLoaderStore,
): ParsedBinding[] {
  if (store.bindings) {
    return store.bindings
  }

  const result = loadKeybindingsSyncWithWarnings(store)
  return result.bindings
}

/**
 * Load keybindings synchronously with validation warnings.
 * Uses cached values if available.
 *
 * Returns default bindings only when keybinding customization is disabled.
 */
export function loadKeybindingsSyncWithWarnings(
  store: KeybindingLoaderStore,
): KeybindingsLoadResult {
  if (store.bindings) {
    return { bindings: store.bindings, warnings: store.warnings }
  }

  const defaultBindings = getDefaultParsedBindings()

  // Skip user config loading when customization is disabled
  if (!isKeybindingCustomizationEnabled()) {
    store.bindings = defaultBindings
    store.warnings = []
    return { bindings: store.bindings, warnings: store.warnings }
  }

  const userPath = getKeybindingsPath()

  try {
    // sync IO: called from sync context (React useState initializer)
    const content = readFileSync(userPath, 'utf-8')
    const parsed: unknown = jsonParse(content)

    // Extract bindings array from object wrapper format: { "bindings": [...] }
    let userBlocks: unknown
    if (typeof parsed === 'object' && parsed !== null && 'bindings' in parsed) {
      userBlocks = (parsed as { bindings: unknown }).bindings
    } else {
      // Invalid format - missing bindings property
      logFeatureBad(
        'keybinding_load_user_config',
        'keybinding_config_invalid_format',
      )
      store.bindings = defaultBindings
      store.warnings = [
        {
          type: 'parse_error',
          severity: 'error',
          message: 'keybindings.json must have a "bindings" array',
          suggestion: 'Use format: { "bindings": [ ... ] }',
        },
      ]
      return { bindings: store.bindings, warnings: store.warnings }
    }

    // Validate structure - bindings must be an array of valid keybinding blocks
    if (!isKeybindingBlockArray(userBlocks)) {
      const errorMessage = !Array.isArray(userBlocks)
        ? '"bindings" must be an array'
        : 'keybindings.json contains invalid block structure'
      const suggestion = !Array.isArray(userBlocks)
        ? 'Set "bindings" to an array of keybinding blocks'
        : 'Each block must have "context" (string) and "bindings" (object mapping keys to a string action or null)'
      logFeatureBad(
        'keybinding_load_user_config',
        'keybinding_config_invalid_structure',
      )
      store.bindings = defaultBindings
      store.warnings = [
        {
          type: 'parse_error',
          severity: 'error',
          message: errorMessage,
          suggestion,
        },
      ]
      return { bindings: store.bindings, warnings: store.warnings }
    }

    const userParsed = parseBindings(userBlocks)
    logForDebugging(
      `[keybindings] Loaded ${userParsed.length} user bindings from ${userPath}`,
    )
    store.bindings = [...defaultBindings, ...userParsed]

    logCustomBindingsLoadedOncePerDay(store, userParsed.length)

    // Run validation - check for duplicate keys in raw JSON first
    const duplicateKeyWarnings = checkDuplicateKeysInJson(content)
    store.warnings = [
      ...duplicateKeyWarnings,
      ...validateBindings(userBlocks, store.bindings),
    ]
    if (store.warnings.length > 0) {
      logForDebugging(
        `[keybindings] Found ${store.warnings.length} validation issue(s)`,
      )
    }

    logFeatureOk('keybinding_load_user_config')
    return { bindings: store.bindings, warnings: store.warnings }
  } catch (error) {
    // File doesn't exist - use defaults (user can run /keybindings to create)
    if (isENOENT(error)) {
      logFeatureOk('keybinding_load_user_config')
      store.bindings = defaultBindings
      store.warnings = []
      return { bindings: store.bindings, warnings: store.warnings }
    }

    // Other error - log and return defaults with warning (same as the async
    // loader) instead of silently ignoring a broken keybindings.json
    logForDebugging(
      `[keybindings] Error loading ${userPath}: ${errorMessage(error)}`,
    )
    logFeatureBad(
      'keybinding_load_user_config',
      'keybinding_config_parse_error',
    )
    store.bindings = defaultBindings
    store.warnings = [
      {
        type: 'parse_error',
        severity: 'error',
        message: `Failed to parse keybindings.json: ${errorMessage(error)}`,
      },
    ]
    return { bindings: store.bindings, warnings: store.warnings }
  }
}

/**
 * Initialize file watching for keybindings.json.
 * Call this once when the app starts.
 *
 * This is a no-op when user customization is disabled.
 */
export async function initializeKeybindingWatcher(
  store: KeybindingLoaderStore,
): Promise<void> {
  if (store.initialized || store.disposed) return

  // Skip file watching when customization is disabled
  if (!isKeybindingCustomizationEnabled()) {
    logForDebugging(
      '[keybindings] Skipping file watcher - user customization disabled',
    )
    return
  }

  const userPath = getKeybindingsPath()
  const watchDir = dirname(userPath)

  // Only watch if parent directory exists
  try {
    const stats = await stat(watchDir)
    if (!stats.isDirectory()) {
      logForDebugging(
        `[keybindings] Not watching: ${watchDir} is not a directory`,
      )
      logFeatureSad('keybinding_watcher_init', 'watch_dir_inaccessible')
      return
    }
  } catch {
    logForDebugging(`[keybindings] Not watching: ${watchDir} does not exist`)
    logFeatureSad('keybinding_watcher_init', 'watch_dir_inaccessible')
    return
  }

  // Set initialized only after we've confirmed we can watch
  store.initialized = true

  logForDebugging(`[keybindings] Watching for changes to ${userPath}`)

  store.watcher = chokidar.watch(userPath, {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: FILE_STABILITY_THRESHOLD_MS,
      pollInterval: FILE_STABILITY_POLL_INTERVAL_MS,
    },
    ignorePermissionErrors: true,
    usePolling: true,
    interval: 2000,
    atomic: true,
  })

  store.watcher.on('add', path => handleChange(store, path))
  store.watcher.on('change', path => handleChange(store, path))
  store.watcher.on('unlink', path => handleDelete(store, path))
  store.watcher.on('error', error =>
    logForDebugging(`[keybindings] watcher error: ${errorMessage(error)}`, {
      level: 'warn',
    }),
  )

  // Register cleanup
  registerCleanup(store)
  logFeatureOk('keybinding_watcher_init')
}

async function handleChange(
  store: KeybindingLoaderStore,
  path: string,
): Promise<void> {
  logForDebugging(`[keybindings] Detected change to ${path}`)

  try {
    const result = await loadKeybindings(store)
    store.bindings = result.bindings
    store.warnings = result.warnings

    // Notify all listeners with the full result
    store.changed.emit(result)
    logFeatureOk('keybinding_hot_reload')
  } catch (error) {
    logForDebugging(`[keybindings] Error reloading: ${errorMessage(error)}`)
    logFeatureSad('keybinding_hot_reload', 'keybinding_reload_failed')
  }
}

function handleDelete(store: KeybindingLoaderStore, path: string): void {
  logForDebugging(`[keybindings] Detected deletion of ${path}`)

  // Reset to defaults when file is deleted
  const defaultBindings = getDefaultParsedBindings()
  store.bindings = defaultBindings
  store.warnings = []

  store.changed.emit({ bindings: defaultBindings, warnings: [] })
}

/**
 * Get the cached keybinding warnings of the default store.
 * Returns empty array if no warnings or bindings haven't been loaded yet.
 */
export function getCachedKeybindingWarnings(): KeybindingWarning[] {
  return defaultKeybindingLoaderStore.warnings
}

/**
 * Reset the default store's state for testing.
 */
export function resetKeybindingLoaderForTesting(): void {
  const store = defaultKeybindingLoaderStore
  store.initialized = false
  store.disposed = false
  store.bindings = null
  store.warnings = []
  store.lastCustomBindingsLogDate = null
  if (store.watcher) {
    void store.watcher.close()
    store.watcher = null
  }
  store.changed.clear()
}
