/**
 * Locates the native CLI binary shipped in the platform-specific
 * @anthropic-ai/claude-agent-sdk-* packages. `resolve` is a module resolver
 * such as require.resolve; returns null when no package provides the binary.
 */
export function resolveNativeBinary(
  resolve: (specifier: string) => string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const binaryName = process.env.SDK_NATIVE_BIN ?? 'claude'
  const extension = platform === 'win32' ? '.exe' : ''
  const packageNames =
    platform === 'linux'
      ? [
          `@anthropic-ai/claude-agent-sdk-linux-${arch}-musl`,
          `@anthropic-ai/claude-agent-sdk-linux-${arch}`,
        ]
      : [`@anthropic-ai/claude-agent-sdk-${platform}-${arch}`]
  const candidates = packageNames.map(
    packageName => `${packageName}/${binaryName}${extension}`,
  )
  for (const candidate of candidates) {
    try {
      return resolve(candidate)
    } catch {}
  }
  return null
}
