import { feature } from 'bun:bundle'
import { CLAUDE_AI_INFERENCE_SCOPE } from '../constants/oauth.js'
import { logForDebugging } from './debug.js'
import { isEnvDefinedFalsy } from './envUtils.js'
import { getAPIProvider } from './model/providers.js'
import { getWorkload } from './workloadContext.js'

/**
 * Get attribution header for API requests.
 * Returns a header string with cc_version (including fingerprint) and cc_entrypoint.
 * Enabled by default, can be disabled via CLAUDE_CODE_ATTRIBUTION_HEADER.
 *
 * When NATIVE_CLIENT_ATTESTATION is enabled, includes a `cch=00000` placeholder.
 * Before the request is sent, Bun's native HTTP stack finds this placeholder
 * in the request body and overwrites the zeros with a computed hash. The
 * server verifies this token to confirm the request came from a real Claude
 * Code client. See bun-anthropic/src/http/Attestation.zig for implementation.
 *
 * We use a placeholder (instead of injecting from Zig) because same-length
 * replacement avoids Content-Length changes and buffer reallocation.
 */
export function getAttributionHeader(fingerprint: string): string {
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_ATTRIBUTION_HEADER)) {
    return ''
  }

  const version = `${MACRO.VERSION}.${fingerprint}`
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT ?? 'unknown'

  // cch=00000 placeholder is overwritten by Bun's HTTP stack with attestation token
  // (not sent to Bedrock, Claude Platform on AWS or Mantle)
  const apiProvider = getAPIProvider()
  const attestable = !(
    apiProvider === 'bedrock' ||
    apiProvider === 'anthropicAws' ||
    apiProvider === 'mantle'
  )
  const cch =
    feature('NATIVE_CLIENT_ATTESTATION') && attestable ? ' cch=00000;' : ''
  // cc_workload: turn-scoped hint so the API can route e.g. cron-initiated
  // requests to a lower QoS pool. Absent = interactive default. Safe re:
  // fingerprint (computed from msg chars + version only, see `version` above)
  // and cch attestation (placeholder overwritten in serialized body bytes after
  // this string is built). Server _parse_cc_header tolerates unknown extra
  // fields so old API deploys silently ignore this.
  const workload = getWorkload()
  const workloadPair = workload ? ` cc_workload=${workload};` : ''
  const header = `x-anthropic-billing-header: cc_version=${version}; cc_entrypoint=${entrypoint};${cch}${workloadPair}`

  logForDebugging(`attribution header ${header}`)
  return header
}

/** Whether this auth state is a Claude.ai subscriber with the inference scope. */
export function isClaudeAISubscriberAuth(auth: {
  anthropicAuthEnabled: boolean
  oauthScopes: string[] | undefined
}): boolean {
  return (
    auth.anthropicAuthEnabled &&
    Boolean(auth.oauthScopes?.includes(CLAUDE_AI_INFERENCE_SCOPE))
  )
}
