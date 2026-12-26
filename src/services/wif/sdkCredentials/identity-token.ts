// Vendored from the Anthropic TypeScript SDK: identity token providers.
import { AnthropicError } from '@anthropic-ai/sdk'
import type { IdentityTokenProvider } from './types.js'

export function identityTokenFromFile(path: string): IdentityTokenProvider {
  if (!path) throw new AnthropicError('Identity token file path is empty')
  return async () => {
    const fs = await import('fs')
    let content: string
    try {
      content = await fs.promises.readFile(path, 'utf-8')
    } catch (error) {
      throw new AnthropicError(
        `Failed to read identity token file at ${path}: ${error}`,
      )
    }
    const token = content.trim()
    if (!token) {
      throw new AnthropicError(`Identity token file at ${path} is empty`)
    }
    return token
  }
}

export function identityTokenFromValue(token: string): IdentityTokenProvider {
  if (!token) throw new AnthropicError('Identity token value is empty')
  return () => token
}
