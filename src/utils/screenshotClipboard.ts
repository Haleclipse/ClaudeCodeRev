import { type ChildProcess, spawn } from 'child_process'
import { mkdir, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { type AnsiToPngOptions, ansiToPng } from './ansiToPng.js'
import { execFileNoThrowWithCwd } from './execFileNoThrow.js'
import { logError } from './log.js'
import { getPlatform } from './platform.js'
import { getUserTempDir } from './tempfile.js'

/**
 * Copies an image (from ANSI text) to the system clipboard.
 * Supports macOS, Linux (with xclip), and Windows.
 *
 * Pure-TS pipeline: ANSI text → bitmap-font render → PNG encode. No WASM,
 * no system fonts, so this works in every build (native and JS).
 */
export async function copyAnsiToClipboard(
  ansiText: string,
  options?: AnsiToPngOptions,
): Promise<{ success: boolean; message: string }> {
  try {
    const tempDir = join(getUserTempDir(), 'screenshots')
    await mkdir(tempDir, { recursive: true, mode: 0o700 })

    const pngPath = join(tempDir, `screenshot-${Date.now()}.png`)
    const pngBuffer = ansiToPng(ansiText, options)
    await writeFile(pngPath, pngBuffer)

    const result = await copyPngToClipboard(pngPath)

    try {
      await unlink(pngPath)
    } catch {
      // Ignore cleanup errors
    }

    if (result.success) {
      logFeatureOk('clipboard_write')
    } else {
      logFeatureBad('clipboard_write', 'copy_failed')
    }
    return result
  } catch (error) {
    logError(error)
    logFeatureBad('clipboard_write', 'render_failed')
    return {
      success: false,
      message: `Failed to copy screenshot: ${error instanceof Error ? error.message : 'Unknown error'}`,
    }
  }
}

async function copyPngToClipboard(
  pngPath: string,
): Promise<{ success: boolean; message: string }> {
  const platform = getPlatform()

  if (platform === 'macos') {
    // macOS: Use osascript to copy PNG to clipboard
    // Escape backslashes and double quotes for AppleScript string
    const escapedPath = pngPath.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    const script = `set the clipboard to (read (POSIX file "${escapedPath}") as «class PNGf»)`
    const result = await execFileNoThrowWithCwd('osascript', ['-e', script], {
      timeout: 5000,
    })

    if (result.code === 0) {
      return { success: true, message: 'Screenshot copied to clipboard' }
    }
    return {
      success: false,
      message: `Failed to copy to clipboard: ${result.stderr}`,
    }
  }

  if (platform === 'linux') {
    if (
      (await runDetached('xclip', [
        '-selection',
        'clipboard',
        '-t',
        'image/png',
        '-i',
        pngPath,
      ])) === 0
    ) {
      return { success: true, message: 'Screenshot copied to clipboard' }
    }

    return {
      success: false,
      message:
        'Failed to copy to clipboard. Please install xclip: sudo apt install xclip',
    }
  }

  if (platform === 'windows') {
    // Windows: Use PowerShell to copy image to clipboard
    const psScript = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::SetImage([System.Drawing.Image]::FromFile('${pngPath.replaceAll("'", "''")}'))`
    const result = await execFileNoThrowWithCwd(
      'powershell',
      ['-NoProfile', '-Command', psScript],
      { timeout: 5000 },
    )

    if (result.code === 0) {
      return { success: true, message: 'Screenshot copied to clipboard' }
    }
    return {
      success: false,
      message: `Failed to copy to clipboard: ${result.stderr}`,
    }
  }

  return {
    success: false,
    message: `Screenshot to clipboard is not supported on ${platform}`,
  }
}

/**
 * Runs a command detached with no pipes, waiting only for its exit: xclip
 * stays in the background to serve the clipboard. Resolves with the exit code,
 * or null when it cannot start, errors or exceeds the timeout.
 */
function runDetached(
  command: string,
  args: string[],
  timeoutMs = 5000,
): Promise<number | null> {
  return new Promise(resolve => {
    let child: ChildProcess
    try {
      child = spawn(command, args, {
        cwd: undefined,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {
      resolve(null)
      return
    }
    let settled = false
    function finish(code: number | null): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(null)
    }, timeoutMs)
    child.once('exit', code => finish(code))
    child.once('error', () => finish(null))
    child.unref()
  })
}
