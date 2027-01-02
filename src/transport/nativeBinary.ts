/**
 * Locates the native CLI binary shipped in the platform-specific
 * @anthropic-ai/claude-agent-sdk-* packages. `resolve` is a module resolver
 * such as require.resolve; returns null when no package provides a binary that
 * is on disk.
 */

import { existsSync } from 'fs'

const PACKAGE_PREFIX = '@anthropic-ai/claude-agent-sdk'

/** Whether this is a musl runtime; always false. */
function isMuslRuntime(): boolean {
  return false
}

export function resolveNativeBinary(
  resolve: (specifier: string) => string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  exists: (path: string) => boolean = existsSync,
  isMusl: boolean = isMuslRuntime(),
): string | null {
  const binaryName = process.env.SDK_NATIVE_BIN ?? 'claude'
  const extension = platform === 'win32' ? '.exe' : ''
  const packageNames =
    platform === 'android'
      ? [`${PACKAGE_PREFIX}-linux-${arch}-android`]
      : platform === 'linux'
        ? isMusl
          ? [
              `${PACKAGE_PREFIX}-linux-${arch}-musl`,
              `${PACKAGE_PREFIX}-linux-${arch}`,
            ]
          : [
              `${PACKAGE_PREFIX}-linux-${arch}`,
              `${PACKAGE_PREFIX}-linux-${arch}-musl`,
            ]
        : [`${PACKAGE_PREFIX}-${platform}-${arch}`]
  const candidates = packageNames.map(
    packageName => `${packageName}/${binaryName}${extension}`,
  )
  for (const candidate of candidates) {
    try {
      const path = resolve(candidate)
      if (exists(path)) return path
    } catch {}
  }
  return null
}
