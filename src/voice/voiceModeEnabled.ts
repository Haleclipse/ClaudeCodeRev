import { feature } from 'bun:bundle'
import {
  getClaudeAIOAuthTokens,
  isAnthropicAuthEnabled,
} from '../utils/auth.js'

/**
 * Whether voice mode is available in this build. Use this for deciding
 * whether voice mode should be *visible* (e.g., command registration,
 * config UI).
 */
export function isVoiceGrowthBookEnabled(): boolean {
  // Positive ternary pattern — see docs/feature-gating.md.
  // Negative pattern (if (!feature(...)) return) does not eliminate
  // inline string literals from external builds.
  return feature('VOICE_MODE') ? true : false
}

/**
 * Auth-only check for voice mode. Returns true when the user has a valid
 * Anthropic OAuth token. Backed by the memoized getClaudeAIOAuthTokens —
 * first call spawns `security` on macOS (~20-50ms), subsequent calls are
 * cache hits. The memoize clears on token refresh (~once/hour), so one
 * cold spawn per refresh is expected. Cheap enough for usage-time checks.
 */
export function hasVoiceAuth(): boolean {
  // Voice mode requires Anthropic OAuth — it uses the voice_stream
  // endpoint on claude.ai which is not available with API keys,
  // Bedrock, Vertex, or Foundry.
  try {
    if (!isAnthropicAuthEnabled()) {
      return false
    }
    // isAnthropicAuthEnabled only checks the auth *provider*, not whether
    // a token exists. Without this check, the voice UI renders but
    // connectVoiceStream fails silently when the user isn't logged in.
    const tokens = getClaudeAIOAuthTokens()
    return Boolean(tokens?.accessToken)
  } catch {
    return false
  }
}

/**
 * Full runtime check: auth + build availability. Callers: `/voice`
 * (voice.ts, voice/index.ts), the voice-mode tip — command-time
 * paths where a fresh keychain read is acceptable. For React render
 * paths use useVoiceEnabled() instead (memoizes the auth half).
 */
export function isVoiceModeEnabled(): boolean {
  return hasVoiceAuth() && isVoiceGrowthBookEnabled()
}
