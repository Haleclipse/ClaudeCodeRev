// Runtime helpers for the vendored Anthropic SDK credential chain.

export const readEnv = (name: string): string | undefined =>
  process.env[name]?.trim() || undefined

export const nowAsSeconds = (): number => Math.floor(Date.now() / 1000)

export const getPlatformHeaders = (): Record<string, string> => ({
  'X-Stainless-OS': process.platform,
  'X-Stainless-Runtime': 'node',
})

export const VERSION = 'vendored'
