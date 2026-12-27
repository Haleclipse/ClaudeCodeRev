/**
 * Path conversion utilities for IDE communication
 * Handles conversions between Claude's environment and the IDE's environment
 */

import { execFileNoThrow } from './execFileNoThrow.js'

export interface IDEPathConverter {
  /**
   * Convert path from IDE format to Claude's local format
   * Used when reading workspace folders from IDE lockfile
   */
  toLocalPath(idePath: string): Promise<string>

  /**
   * Convert path from Claude's local format to IDE format
   * Used when sending paths to IDE (showDiffInIDE, etc.)
   */
  toIDEPath(localPath: string): Promise<string>
}

/**
 * Converter for Windows IDE + WSL Claude scenario
 */
export class WindowsToWSLConverter implements IDEPathConverter {
  constructor(private wslDistroName: string | undefined) {}

  async toLocalPath(windowsPath: string): Promise<string> {
    if (!windowsPath) return windowsPath

    // Check if this is a path from a different WSL distro
    if (this.wslDistroName) {
      const wslUncMatch = windowsPath.match(
        /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(.*)$/,
      )
      if (wslUncMatch && wslUncMatch[1] !== this.wslDistroName) {
        // Different distro - wslpath will fail, so return original path
        return windowsPath
      }
    }

    // Use wslpath to convert Windows paths to WSL paths
    const { stdout, code } = await execFileNoThrow(
      'wslpath',
      ['-u', windowsPath],
      { useCwd: false },
    )
    const result = stdout.trim()
    if (code === 0 && result) return result
    // If wslpath fails, fall back to manual conversion
    return windowsPath
      .replaceAll('\\', '/') // Convert backslashes to forward slashes
      .replace(/^([A-Z]):/i, (_, letter) => `/mnt/${letter.toLowerCase()}`)
  }

  async toIDEPath(wslPath: string): Promise<string> {
    if (!wslPath) return wslPath

    // Use wslpath to convert WSL paths to Windows paths
    const { stdout, code } = await execFileNoThrow(
      'wslpath',
      ['-w', wslPath],
      { useCwd: false },
    )
    const result = stdout.trim()
    if (code === 0 && result) return result
    // If wslpath fails, return the original path
    return wslPath
  }
}

/**
 * Check if distro names match for WSL UNC paths
 */
export function checkWSLDistroMatch(
  windowsPath: string,
  wslDistroName: string,
): boolean {
  const wslUncMatch = windowsPath.match(
    /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(.*)$/,
  )
  if (wslUncMatch) {
    return wslUncMatch[1] === wslDistroName
  }
  return true // Not a WSL UNC path, so no distro mismatch
}
