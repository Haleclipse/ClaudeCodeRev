import chalk from 'chalk'
import { randomBytes } from 'crypto'
import { copyFile, mkdir, readFile, writeFile } from 'fs/promises'
import { homedir, platform } from 'os'
import { dirname, join } from 'path'
import type { ThemeName } from 'src/utils/theme.js'
import { pathToFileURL } from 'url'
import { supportsHyperlinks } from '../../ink/supports-hyperlinks.js'
import { color } from '../../ink.js'
import { maybeMarkProjectOnboardingComplete } from '../../projectOnboardingState.js'
import type { ToolUseContext } from '../../Tool.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import {
  backupTerminalPreferences,
  checkAndRestoreTerminalBackup,
  getTerminalPlistPath,
  markTerminalSetupComplete,
} from '../../utils/appleTerminalBackup.js'
import { setupShellCompletion } from '../../utils/completionCache.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { env } from '../../utils/env.js'
import { isFsInaccessible } from '../../utils/errors.js'
import { execFileNoThrow } from '../../utils/execFileNoThrow.js'
// Side-effect import; no visible usage.
import '../../utils/fullscreen.js'
import {
  addItemToJSONCArray,
  safeParseJSONC,
  setJSONCObjectKey,
} from '../../utils/json.js'
import { logError } from '../../utils/log.js'
import { getMacOSMajorVersion, getPlatform } from '../../utils/platform.js'
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'

const EOL = '\n'

// Terminals that natively support CSI u / Kitty keyboard protocol
const NATIVE_CSIU_TERMINALS: Record<string, string> = {
  ghostty: 'Ghostty',
  kitty: 'Kitty',
  'iTerm.app': 'iTerm2',
  WezTerm: 'WezTerm',
  WarpTerminal: 'Warp',
  'windows-terminal': 'Windows Terminal',
}

// Where to allow clipboard access by hand
const ITERM2_CLIPBOARD_SETTING_PATH =
  'iTerm2 → Settings → General → Selection → check "Applications in terminal may access clipboard"'

const VSCODE_SCROLL_SENSITIVITY_KEY =
  'terminal.integrated.mouseWheelScrollSensitivity'
const VSCODE_SCROLL_SENSITIVITY = 3

/**
 * Detect if we're running in a VSCode Remote SSH session.
 * In this case, keybindings need to be installed on the LOCAL machine,
 * not the remote server where Claude is running.
 */
function isVSCodeRemoteSSH(): boolean {
  const askpassMain = process.env.VSCODE_GIT_ASKPASS_MAIN ?? ''
  const path = process.env.PATH ?? ''

  // Check both env vars - VSCODE_GIT_ASKPASS_MAIN is more reliable when git extension
  // is active, and PATH is a fallback. Omit path separator for Windows compatibility.
  return (
    askpassMain.includes('.vscode-server') ||
    askpassMain.includes('.cursor-server') ||
    askpassMain.includes('.windsurf-server') ||
    path.includes('.vscode-server') ||
    path.includes('.cursor-server') ||
    path.includes('.windsurf-server')
  )
}

export function getNativeCSIuTerminalDisplayName(): string | null {
  if (!env.terminal || !(env.terminal in NATIVE_CSIU_TERMINALS)) {
    return null
  }
  return NATIVE_CSIU_TERMINALS[env.terminal] ?? null
}

/**
 * Format a file path as a clickable hyperlink.
 *
 * Paths containing spaces (e.g., "Application Support") are not clickable
 * in most terminals - they get split at the space. OSC 8 hyperlinks solve
 * this by embedding a file:// URL that the terminal can open on click,
 * while displaying the clean path to the user.
 *
 * Unlike createHyperlink(), this doesn't apply any color styling so the
 * path inherits the parent's styling (e.g., chalk.dim).
 */
function formatPathLink(filePath: string): string {
  if (!supportsHyperlinks()) {
    return filePath
  }
  const fileUrl = pathToFileURL(filePath).href
  // OSC 8 hyperlink: \e]8;;URL\a TEXT \e]8;;\a
  return `\x1b]8;;${fileUrl}\x07${filePath}\x1b]8;;\x07`
}

// Appended to the setup messages; always empty.
function getSetupMessageSuffix(): string {
  return ''
}

export function shouldOfferTerminalSetup(): boolean {
  // iTerm2, WezTerm, Ghostty, Kitty, and Warp natively support CSI u / Kitty
  // keyboard protocol, which Claude Code already parses. No setup needed for
  // these terminals.
  return (
    (platform() === 'darwin' && env.terminal === 'Apple_Terminal') ||
    env.terminal === 'vscode' ||
    env.terminal === 'cursor' ||
    env.terminal === 'windsurf' ||
    env.terminal === 'alacritty' ||
    env.terminal === 'zed'
  )
}

export async function setupTerminal(theme: ThemeName): Promise<string> {
  let result = ''

  switch (env.terminal) {
    case 'Apple_Terminal':
      result = await enableOptionAsMetaForTerminal(theme)
      break
    case 'vscode':
      result = await installBindingsForVSCodeTerminal('VSCode', theme)
      result += await configureVSCodeScrollSensitivity('VSCode', theme)
      break
    case 'cursor':
      result = await installBindingsForVSCodeTerminal('Cursor', theme)
      result += await configureVSCodeScrollSensitivity('Cursor', theme)
      break
    case 'windsurf':
      result = await installBindingsForVSCodeTerminal('Windsurf', theme)
      result += await configureVSCodeScrollSensitivity('Windsurf', theme)
      break
    case 'alacritty':
      result = await installBindingsForAlacritty(theme)
      break
    case 'zed':
      result = await installBindingsForZed(theme)
      break
    case null:
      break
  }

  saveGlobalConfig(current => {
    if (
      ['vscode', 'cursor', 'windsurf', 'alacritty', 'zed'].includes(
        env.terminal ?? '',
      )
    ) {
      if (current.shiftEnterKeyBindingInstalled === true) return current
      return { ...current, shiftEnterKeyBindingInstalled: true }
    } else if (env.terminal === 'Apple_Terminal') {
      if (current.optionAsMetaKeyInstalled === true) return current
      return { ...current, optionAsMetaKeyInstalled: true }
    }
    return current
  })

  maybeMarkProjectOnboardingComplete()

  // Install shell completions (ant-only, since the completion command is ant-only)
  if ("external" === 'ant') {
    result += await setupShellCompletion(theme)
  }

  return result
}

/**
 * Turn on iTerm2's "Applications in terminal may access clipboard" setting,
 * for /copy. Returns the text to show.
 */
export async function enableITerm2ClipboardAccess(
  theme: ThemeName,
): Promise<string> {
  const manualHint = chalk.dim(ITERM2_CLIPBOARD_SETTING_PATH)
  try {
    const { stdout, code } = await execFileNoThrow('defaults', [
      'read',
      'com.googlecode.iterm2',
      'AllowClipboardAccess',
    ])
    if (code === 0 && stdout.trim() === '1') {
      return `${color('success', theme)('iTerm2 clipboard access already enabled')}${EOL}${EOL}`
    }
    const { code: writeCode } = await execFileNoThrow('defaults', [
      'write',
      'com.googlecode.iterm2',
      'AllowClipboardAccess',
      '-bool',
      'true',
    ])
    if (writeCode !== 0) {
      return `${color('warning', theme)("Couldn't update iTerm2 clipboard setting.")}${EOL}${manualHint}${EOL}${EOL}`
    }
    return `${color('success', theme)('Enabled "Applications in terminal may access clipboard" in iTerm2')}${EOL}${chalk.dim('Restart iTerm2 for this to take effect. Undo: defaults write com.googlecode.iterm2 AllowClipboardAccess -bool false')}${EOL}${EOL}`
  } catch (error) {
    logError(error)
    return `${color('warning', theme)("Couldn't update iTerm2 clipboard setting.")}${EOL}${manualHint}${EOL}${EOL}`
  }
}

export function isShiftEnterKeyBindingInstalled(): boolean {
  return getGlobalConfig().shiftEnterKeyBindingInstalled === true
}

export function hasUsedBackslashReturn(): boolean {
  return getGlobalConfig().hasUsedBackslashReturn === true
}

export function markBackslashReturnUsed(): void {
  const config = getGlobalConfig()
  if (!config.hasUsedBackslashReturn) {
    saveGlobalConfig(current => ({
      ...current,
      hasUsedBackslashReturn: true,
    }))
  }
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
  _args: string,
): Promise<null> {
  // In iTerm2, also under tmux or screen, clipboard access is what's left to set
  // up
  if (
    platform() === 'darwin' &&
    process.env.__CFBundleIdentifier === 'com.googlecode.iterm2' &&
    (env.terminal === 'iTerm.app' ||
      env.terminal === 'tmux' ||
      env.terminal === 'screen' ||
      env.terminal === null)
  ) {
    const clipboardStatus = await enableITerm2ClipboardAccess(
      context.options.theme,
    )
    const message = `${clipboardStatus}Shift+Enter is natively supported in iTerm2.

No configuration needed. Just use Shift+Enter to add newlines.${getSetupMessageSuffix()}`
    onDone(message)
    return null
  }

  if (env.terminal && env.terminal in NATIVE_CSIU_TERMINALS) {
    const message = `Shift+Enter is natively supported in ${NATIVE_CSIU_TERMINALS[env.terminal]}.

No configuration needed. Just use Shift+Enter to add newlines.${getSetupMessageSuffix()}`
    onDone(message)
    return null
  }

  // Check if terminal is supported
  if (!shouldOfferTerminalSetup()) {
    const terminalName = env.terminal || 'your current terminal'
    const currentPlatform = getPlatform()

    // Build platform-specific terminal suggestions
    let platformTerminals = ''
    if (currentPlatform === 'macos') {
      platformTerminals = '   • macOS: Apple Terminal\n'
    }
    // For Linux and other platforms, we don't show native terminal options
    // since they're not currently supported

    const remoteClipboardHint =
      process.env.LC_TERMINAL === 'iTerm2'
        ? `${EOL}${EOL}You appear to be connected from iTerm2 on another machine. For /copy to reach your local clipboard, on that machine open:${EOL}${chalk.dim(ITERM2_CLIPBOARD_SETTING_PATH)}`
        : ''
    const message = `Terminal setup cannot be run from ${terminalName}.

This command configures a convenient Shift+Enter shortcut for multi-line prompts.
${chalk.dim('Note: You can already use backslash (\\\\) + return to add newlines.')}

To set up the shortcut (optional):
1. Exit tmux/screen temporarily
2. Run /terminal-setup directly in one of these terminals:
${platformTerminals}   • IDE: VSCode, Cursor, Windsurf, Zed
   • Other: Alacritty
3. Return to tmux/screen - settings will persist

${chalk.dim('Note: iTerm2, WezTerm, Ghostty, Kitty, Warp, and Windows Terminal support Shift+Enter natively.')}${remoteClipboardHint}${getSetupMessageSuffix()}`
    onDone(message)
    return null
  }

  const result = await setupTerminal(context.options.theme)
  onDone(result + getSetupMessageSuffix())
  return null
}

/**
 * The editor's terminal wheel sensitivity, for /scroll-speed. Null outside VS
 * Code, Cursor and Windsurf terminals and in a Remote SSH session.
 */
export async function readVSCodeScrollSensitivity(): Promise<{
  editor: 'VSCode' | 'Cursor' | 'Windsurf'
  sensitivity: number | null
  recommended: number
} | null> {
  const editor = getVSCodeEditorName()
  if (!editor || isVSCodeRemoteSSH()) return null

  try {
    const content = await readFile(
      join(getVSCodeUserDir(editor), 'settings.json'),
      { encoding: 'utf-8' },
    )
    const settings = safeParseJSONC(content)
    const value =
      settings && typeof settings === 'object' && !Array.isArray(settings)
        ? (settings as Record<string, unknown>)[VSCODE_SCROLL_SENSITIVITY_KEY]
        : undefined
    return {
      editor,
      sensitivity: typeof value === 'number' ? value : null,
      recommended: VSCODE_SCROLL_SENSITIVITY,
    }
  } catch (e: unknown) {
    if (!isFsInaccessible(e)) logError(e)
    return {
      editor,
      sensitivity: null,
      recommended: VSCODE_SCROLL_SENSITIVITY,
    }
  }
}

function getVSCodeEditorName(): 'VSCode' | 'Cursor' | 'Windsurf' | null {
  switch (env.terminal) {
    case 'vscode':
      return 'VSCode'
    case 'cursor':
      return 'Cursor'
    case 'windsurf':
      return 'Windsurf'
    default:
      return null
  }
}

function getVSCodeUserDir(editor: 'VSCode' | 'Cursor' | 'Windsurf'): string {
  const editorDir = editor === 'VSCode' ? 'Code' : editor
  return join(
    homedir(),
    platform() === 'win32'
      ? join('AppData', 'Roaming', editorDir, 'User')
      : platform() === 'darwin'
        ? join('Library', 'Application Support', editorDir, 'User')
        : join('.config', editorDir, 'User'),
  )
}

/**
 * Add the terminal mouse wheel sensitivity setting to the editor's user
 * settings.json, leaving an existing value alone. Returns the text to append to
 * the setup message.
 */
async function configureVSCodeScrollSensitivity(
  editor: 'VSCode' | 'Cursor' | 'Windsurf',
  theme: ThemeName,
): Promise<string> {
  const manualHint = chalk.dim(
    `For smoother scrolling, set "${VSCODE_SCROLL_SENSITIVITY_KEY}": ${VSCODE_SCROLL_SENSITIVITY} in ${editor} settings.`,
  )
  // Same as for keybindings: the settings file is on the local machine
  if (isVSCodeRemoteSSH()) return `${manualHint}${EOL}`

  const settingsPath = join(getVSCodeUserDir(editor), 'settings.json')

  try {
    let content = '{}'
    let fileExists = false
    try {
      content = await readFile(settingsPath, { encoding: 'utf-8' })
      fileExists = true
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) throw e
    }

    const settings = safeParseJSONC(content)
    if (
      settings === null ||
      typeof settings !== 'object' ||
      Array.isArray(settings)
    ) {
      return `${color(
        'warning',
        theme,
      )(
        `${editor} settings.json isn't a JSON object; not modifying it.`,
      )}${EOL}${manualHint}${EOL}`
    }
    if (VSCODE_SCROLL_SENSITIVITY_KEY in settings) {
      return `${color(
        'success',
        theme,
      )(
        `${editor} ${VSCODE_SCROLL_SENSITIVITY_KEY} already set; leaving as-is`,
      )}${EOL}${chalk.dim(`See ${formatPathLink(settingsPath)}`)}${EOL}`
    }

    const updatedContent = setJSONCObjectKey(
      content,
      VSCODE_SCROLL_SENSITIVITY_KEY,
      VSCODE_SCROLL_SENSITIVITY,
    )
    if (updatedContent === content) {
      return `${color(
        'warning',
        theme,
      )(`Couldn't update ${editor} settings.json.`)}${EOL}${manualHint}${EOL}`
    }

    if (fileExists) {
      const backupPath = `${settingsPath}.${randomBytes(4).toString('hex')}.bak`
      try {
        await copyFile(settingsPath, backupPath)
      } catch {
        return `${color(
          'warning',
          theme,
        )(
          `Couldn't back up ${editor} settings.json; not modifying it.`,
        )}${EOL}${manualHint}${EOL}`
      }
    }

    await writeFile(settingsPath, updatedContent, { encoding: 'utf-8' })
    return `${color(
      'success',
      theme,
    )(
      `Set ${editor} terminal scroll sensitivity to ${VSCODE_SCROLL_SENSITIVITY}`,
    )}${EOL}${chalk.dim(`See ${formatPathLink(settingsPath)}`)}${EOL}`
  } catch (error) {
    logForDebugging(
      `Couldn't update ${editor} settings.json at ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`,
      { level: 'error' },
    )
    return `${color(
      'warning',
      theme,
    )(`Couldn't update ${editor} settings.json.`)}${EOL}${manualHint}${EOL}`
  }
}

type VSCodeKeybinding = {
  key: string
  command: string
  args: { text: string }
  when: string
}

async function installBindingsForVSCodeTerminal(
  editor: 'VSCode' | 'Cursor' | 'Windsurf' = 'VSCode',
  theme: ThemeName,
): Promise<string> {
  // Check if we're running in a VSCode Remote SSH session
  // In this case, keybindings need to be installed on the LOCAL machine
  if (isVSCodeRemoteSSH()) {
    return `${color(
      'warning',
      theme,
    )(
      `Cannot install keybindings from a remote ${editor} session.`,
    )}${EOL}${EOL}${editor} keybindings must be installed on your local machine, not the remote server.${EOL}${EOL}To install the Shift+Enter keybinding:${EOL}1. Open ${editor} on your local machine (not connected to remote)${EOL}2. Open the Command Palette (Cmd/Ctrl+Shift+P) → "Preferences: Open Keyboard Shortcuts (JSON)"${EOL}3. Add this keybinding (the file must be a JSON array):${EOL}${EOL}${chalk.dim(`[
  {
    "key": "shift+enter",
    "command": "workbench.action.terminal.sendSequence",
    "args": { "text": "\\u001b\\r" },
    "when": "terminalFocus"
  }
]`)}${EOL}`
  }

  const userDirPath = getVSCodeUserDir(editor)
  const keybindingsPath = join(userDirPath, 'keybindings.json')

  try {
    // Ensure user directory exists (idempotent with recursive)
    await mkdir(userDirPath, { recursive: true })

    // Read existing keybindings file, or default to empty array if it doesn't exist
    let content = '[]'
    let keybindings: VSCodeKeybinding[] = []
    let fileExists = false
    try {
      content = await readFile(keybindingsPath, { encoding: 'utf-8' })
      fileExists = true
      keybindings = (safeParseJSONC(content) as VSCodeKeybinding[]) ?? []
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) throw e
    }

    // Backup the existing file before modifying it
    if (fileExists) {
      const randomSha = randomBytes(4).toString('hex')
      const backupPath = `${keybindingsPath}.${randomSha}.bak`
      try {
        await copyFile(keybindingsPath, backupPath)
      } catch {
        return `${color(
          'warning',
          theme,
        )(
          `Error backing up existing ${editor} terminal keybindings. Bailing out.`,
        )}${EOL}${chalk.dim(`See ${formatPathLink(keybindingsPath)}`)}${EOL}${chalk.dim(`Backup path: ${formatPathLink(backupPath)}`)}${EOL}`
      }
    }

    // Create the new keybinding
    const newKeybinding: VSCodeKeybinding = {
      key: 'shift+enter',
      command: 'workbench.action.terminal.sendSequence',
      args: { text: '\u001b\r' },
      when: 'terminalFocus',
    }

    // Check if keybinding already exists
    const existingBinding = keybindings.find(
      binding =>
        binding.key === newKeybinding.key &&
        binding.command === newKeybinding.command &&
        binding.when === newKeybinding.when,
    )
    if (existingBinding) {
      const seeKeybindings = chalk.dim(
        `See ${formatPathLink(keybindingsPath)}`,
      )
      if (existingBinding.args?.text === newKeybinding.args.text) {
        return `${color(
          'success',
          theme,
        )(
          `${editor} terminal Shift+Enter key binding already configured`,
        )}${EOL}${seeKeybindings}${EOL}`
      }
      return `${color(
        'warning',
        theme,
      )(
        `${editor} already has a Shift+Enter terminal binding with different args; leaving it as-is.`,
      )}${EOL}${seeKeybindings}${EOL}`
    }

    // Modify the content by adding the new keybinding while preserving comments and formatting
    const updatedContent = addItemToJSONCArray(content, newKeybinding)

    // Write the updated content back to the file
    await writeFile(keybindingsPath, updatedContent, { encoding: 'utf-8' })

    return `${color(
      'success',
      theme,
    )(
      `Installed ${editor} terminal Shift+Enter key binding`,
    )}${EOL}${chalk.dim(`See ${formatPathLink(keybindingsPath)}`)}${EOL}`
  } catch (error) {
    logForDebugging(
      `Failed to install ${editor} terminal Shift+Enter keybinding: ${error instanceof Error ? error.message : String(error)}`,
      { level: 'error' },
    )
    throw new Error(
      `Failed to install ${editor} terminal Shift+Enter key binding`,
    )
  }
}

async function enableOptionAsMetaForProfile(
  profileName: string,
): Promise<boolean> {
  // First try to add the property (in case it doesn't exist)
  // Quote the profile name to handle names with spaces (e.g., "Man Page", "Red Sands")
  const { code: addCode } = await execFileNoThrow('/usr/libexec/PlistBuddy', [
    '-c',
    `Add :'Window Settings':'${profileName}':useOptionAsMetaKey bool true`,
    getTerminalPlistPath(),
  ])

  // If adding fails (likely because it already exists), try setting it instead
  if (addCode !== 0) {
    const { code: setCode } = await execFileNoThrow('/usr/libexec/PlistBuddy', [
      '-c',
      `Set :'Window Settings':'${profileName}':useOptionAsMetaKey true`,
      getTerminalPlistPath(),
    ])

    if (setCode !== 0) {
      logForDebugging(
        `Failed to enable Option as Meta key for Terminal.app profile: ${profileName}`,
        { level: 'error' },
      )
      return false
    }
  }

  return true
}

async function disableAudioBellForProfile(
  profileName: string,
): Promise<boolean> {
  // First try to add the property (in case it doesn't exist)
  // Quote the profile name to handle names with spaces (e.g., "Man Page", "Red Sands")
  const { code: addCode } = await execFileNoThrow('/usr/libexec/PlistBuddy', [
    '-c',
    `Add :'Window Settings':'${profileName}':Bell bool false`,
    getTerminalPlistPath(),
  ])

  // If adding fails (likely because it already exists), try setting it instead
  if (addCode !== 0) {
    const { code: setCode } = await execFileNoThrow('/usr/libexec/PlistBuddy', [
      '-c',
      `Set :'Window Settings':'${profileName}':Bell false`,
      getTerminalPlistPath(),
    ])

    if (setCode !== 0) {
      logForDebugging(
        `Failed to disable audio bell for Terminal.app profile: ${profileName}`,
        { level: 'error' },
      )
      return false
    }
  }

  return true
}

// Enable Option as Meta key for Terminal.app
async function enableOptionAsMetaForTerminal(
  theme: ThemeName,
): Promise<string> {
  const skipOptionAsMeta = (getMacOSMajorVersion() ?? 0) >= 27
  try {
    // Create a backup of the current plist file
    const backupPath = await backupTerminalPreferences()
    if (!backupPath) {
      throw new Error(
        'Failed to create backup of Terminal.app preferences, bailing out',
      )
    }

    // Read the current default profile from the plist
    const { stdout: defaultProfile, code: readCode } = await execFileNoThrow(
      'defaults',
      ['read', 'com.apple.Terminal', 'Default Window Settings'],
    )

    if (readCode !== 0 || !defaultProfile.trim()) {
      throw new Error('Failed to read default Terminal.app profile')
    }

    const { stdout: startupProfile, code: startupCode } = await execFileNoThrow(
      'defaults',
      ['read', 'com.apple.Terminal', 'Startup Window Settings'],
    )
    if (startupCode !== 0 || !startupProfile.trim()) {
      throw new Error('Failed to read startup Terminal.app profile')
    }

    let wasAnyProfileUpdated = false

    const defaultProfileName = defaultProfile.trim()
    const optionAsMetaEnabled = skipOptionAsMeta
      ? false
      : await enableOptionAsMetaForProfile(defaultProfileName)
    const audioBellDisabled =
      await disableAudioBellForProfile(defaultProfileName)

    if (optionAsMetaEnabled || audioBellDisabled) {
      wasAnyProfileUpdated = true
    }

    const startupProfileName = startupProfile.trim()

    // Only proceed if the startup profile is different from the default profile
    if (startupProfileName !== defaultProfileName) {
      const startupOptionAsMetaEnabled = skipOptionAsMeta
        ? false
        : await enableOptionAsMetaForProfile(startupProfileName)
      const startupAudioBellDisabled =
        await disableAudioBellForProfile(startupProfileName)

      if (startupOptionAsMetaEnabled || startupAudioBellDisabled) {
        wasAnyProfileUpdated = true
      }
    }

    if (!wasAnyProfileUpdated) {
      throw new Error(
        'Failed to enable Option as Meta key or disable audio bell for any Terminal.app profile',
      )
    }

    // Flush the preferences cache
    await execFileNoThrow('killall', ['cfprefsd'])

    markTerminalSetupComplete()

    const lines = [color('success', theme)(`Configured Terminal.app settings:`)]
    if (!skipOptionAsMeta) {
      lines.push(color('success', theme)('- Enabled "Use Option as Meta key"'))
    }
    lines.push(color('success', theme)('- Switched to visual bell'))
    const newlineHint = skipOptionAsMeta
      ? chalk.dim('Shift+Return will now enter a newline.')
      : chalk.dim('Option+Enter will now enter a newline.')
    return `${lines.join(EOL)}${EOL}${newlineHint}${EOL}${chalk.dim('You must restart Terminal.app for changes to take effect.')}${EOL}`
  } catch (error) {
    logForDebugging(
      `Terminal.app setup failed: ${error instanceof Error ? error.message : String(error)}`,
      { level: 'error' },
    )

    // Attempt to restore from backup
    const restoreResult = await checkAndRestoreTerminalBackup()

    const errorMessage = 'Failed to enable Option as Meta key for Terminal.app.'
    if (restoreResult.status === 'restored') {
      throw new Error(
        `${errorMessage} Your settings have been restored from backup.`,
      )
    } else if (restoreResult.status === 'failed') {
      throw new Error(
        `${errorMessage} Restoring from backup failed, try manually with: defaults import com.apple.Terminal ${restoreResult.backupPath}`,
      )
    } else {
      throw new Error(
        `${errorMessage} No backup was available to restore from.`,
      )
    }
  }
}

async function installBindingsForAlacritty(theme: ThemeName): Promise<string> {
  const ALACRITTY_KEYBINDING = `[[keyboard.bindings]]
key = "Return"
mods = "Shift"
chars = "\\u001B\\r"`

  // Get Alacritty config file paths in order of preference
  const configPaths: string[] = []

  // XDG config path (Linux and macOS)
  const xdgConfigHome = process.env.XDG_CONFIG_HOME
  if (xdgConfigHome) {
    configPaths.push(join(xdgConfigHome, 'alacritty', 'alacritty.toml'))
  } else {
    configPaths.push(join(homedir(), '.config', 'alacritty', 'alacritty.toml'))
  }

  // Windows-specific path
  if (platform() === 'win32') {
    const appData = process.env.APPDATA
    if (appData) {
      configPaths.push(join(appData, 'alacritty', 'alacritty.toml'))
    }
  }

  // Find existing config file by attempting to read it, or use first preferred path
  let configPath: string | null = null
  let configContent = ''
  let configExists = false

  for (const path of configPaths) {
    try {
      configContent = await readFile(path, { encoding: 'utf-8' })
      configPath = path
      configExists = true
      break
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) throw e
      // File missing or inaccessible — try next config path
    }
  }

  // If no config exists, use the first path (XDG/default location)
  if (!configPath) {
    configPath = configPaths[0] ?? null
  }

  if (!configPath) {
    throw new Error('No valid config path found for Alacritty')
  }

  try {
    if (configExists) {
      // Check if keybinding already exists (look for Shift+Return binding)
      if (
        configContent.includes('mods = "Shift"') &&
        configContent.includes('key = "Return"')
      ) {
        return `${color(
          'success',
          theme,
        )(
          'Alacritty Shift+Enter key binding already configured',
        )}${EOL}${chalk.dim(`See ${formatPathLink(configPath)}`)}${EOL}`
      }

      // Create backup
      const randomSha = randomBytes(4).toString('hex')
      const backupPath = `${configPath}.${randomSha}.bak`
      try {
        await copyFile(configPath, backupPath)
      } catch {
        return `${color(
          'warning',
          theme,
        )(
          'Error backing up existing Alacritty config. Bailing out.',
        )}${EOL}${chalk.dim(`See ${formatPathLink(configPath)}`)}${EOL}${chalk.dim(`Backup path: ${formatPathLink(backupPath)}`)}${EOL}`
      }
    } else {
      // Ensure config directory exists (idempotent with recursive)
      await mkdir(dirname(configPath), { recursive: true })
    }

    // Add the keybinding to the config
    let updatedContent = configContent
    if (configContent && !configContent.endsWith('\n')) {
      updatedContent += '\n'
    }
    updatedContent += '\n' + ALACRITTY_KEYBINDING + '\n'

    // Write the updated config
    await writeFile(configPath, updatedContent, { encoding: 'utf-8' })

    return `${color(
      'success',
      theme,
    )('Installed Alacritty Shift+Enter key binding')}${EOL}${color(
      'success',
      theme,
    )(
      'You may need to restart Alacritty for changes to take effect',
    )}${EOL}${chalk.dim(`See ${formatPathLink(configPath)}`)}${EOL}`
  } catch (error) {
    logForDebugging(
      `Failed to install Alacritty keybinding: ${error instanceof Error ? error.message : String(error)}`,
      { level: 'error' },
    )
    throw new Error('Failed to install Alacritty Shift+Enter key binding')
  }
}

async function installBindingsForZed(theme: ThemeName): Promise<string> {
  // Zed uses JSON keybindings similar to VSCode
  const zedDir = join(homedir(), '.config', 'zed')
  const keymapPath = join(zedDir, 'keymap.json')

  try {
    // Ensure zed directory exists (idempotent with recursive)
    await mkdir(zedDir, { recursive: true })

    // Read existing keymap file, or default to empty array if it doesn't exist
    let keymapContent = '[]'
    let fileExists = false
    try {
      keymapContent = await readFile(keymapPath, { encoding: 'utf-8' })
      fileExists = true
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) throw e
    }

    if (fileExists) {
      // Check if keybinding already exists
      if (keymapContent.includes('shift-enter')) {
        return `${color(
          'success',
          theme,
        )(
          'Zed Shift+Enter key binding already configured',
        )}${EOL}${chalk.dim(`See ${formatPathLink(keymapPath)}`)}${EOL}`
      }

      // Create backup
      const randomSha = randomBytes(4).toString('hex')
      const backupPath = `${keymapPath}.${randomSha}.bak`
      try {
        await copyFile(keymapPath, backupPath)
      } catch {
        return `${color(
          'warning',
          theme,
        )(
          'Error backing up existing Zed keymap. Bailing out.',
        )}${EOL}${chalk.dim(`See ${formatPathLink(keymapPath)}`)}${EOL}${chalk.dim(`Backup path: ${formatPathLink(backupPath)}`)}${EOL}`
      }
    }

    // Parse and modify the keymap
    let keymap: Array<{
      context?: string
      bindings: Record<string, string | string[]>
    }>
    try {
      keymap = jsonParse(keymapContent)
      if (!Array.isArray(keymap)) {
        keymap = []
      }
    } catch {
      keymap = []
    }

    // Add the new keybinding for terminal context
    keymap.push({
      context: 'Terminal',
      bindings: {
        'shift-enter': ['terminal::SendText', '\u001b\r'],
      },
    })

    // Write the updated keymap
    await writeFile(keymapPath, jsonStringify(keymap, null, 2) + '\n', {
      encoding: 'utf-8',
    })

    return `${color(
      'success',
      theme,
    )(
      'Installed Zed Shift+Enter key binding',
    )}${EOL}${chalk.dim(`See ${formatPathLink(keymapPath)}`)}${EOL}`
  } catch (error) {
    logForDebugging(
      `Failed to install Zed Shift+Enter key binding: ${error instanceof Error ? error.message : String(error)}`,
      { level: 'error' },
    )
    throw new Error('Failed to install Zed Shift+Enter key binding')
  }
}
