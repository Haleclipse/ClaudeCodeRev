/**
 * Filter for inbound bridge events by their device attestation status.
 * Unless the policy enforces it, unverified events are accepted and only
 * logged.
 */
import { z } from 'zod/v4'
import type { StreamClientEvent } from '../cli/transports/SSETransport.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { logForDebugging } from '../utils/debug.js'
import { lazySchema } from '../utils/lazySchema.js'

const DEVICE_ATTESTATION_STATUS_PREFIX = 'DEVICE_ATTESTATION_STATUS_'

// In the order of the proto enum, so numbers index into it
const DEVICE_ATTESTATION_STATUSES = [
  'UNSPECIFIED',
  'ABSENT',
  'VERIFIED',
  'VERIFIED_BY_GATE',
  'INVALID',
  'UNCHECKED',
]

export type AttestationFilterPolicy = {
  enforce: boolean
  /** Statuses accepted although unverified, when enforcing */
  acceptStatuses: Set<string>
}

export const DEFAULT_ATTESTATION_FILTER_POLICY: AttestationFilterPolicy = {
  enforce: false,
  acceptStatuses: new Set(),
}

const POLICY_STATUSES = [
  'UNSPECIFIED',
  'ABSENT',
  'VERIFIED',
  'VERIFIED_BY_GATE',
  'INVALID',
  'UNCHECKED',
] as const

const policyConfigSchema = lazySchema(() =>
  z.object({
    accept_statuses: z.array(z.enum(POLICY_STATUSES)).default([]),
  }),
)

let policyProvider: (() => AttestationFilterPolicy) | undefined

// The server sends the enum as a number or as the prefixed name
function normalizeAttestationStatus(status: unknown): string {
  if (status === undefined || status === null) return 'UNSPECIFIED'
  if (typeof status === 'number') {
    return DEVICE_ATTESTATION_STATUSES[status] ?? 'UNSPECIFIED'
  }
  if (typeof status !== 'string') return 'UNSPECIFIED'
  const name = status.startsWith(DEVICE_ATTESTATION_STATUS_PREFIX)
    ? status.slice(DEVICE_ATTESTATION_STATUS_PREFIX.length)
    : status
  if (DEVICE_ATTESTATION_STATUSES.includes(name)) return name
  return 'UNSPECIFIED'
}

function isVerifiedStatus(status: string): boolean {
  return status === 'VERIFIED' || status === 'VERIFIED_BY_GATE'
}

/** An enforcing policy from its remote config; a bad config accepts nothing. */
export function parseAttestationFilterPolicy(
  config: unknown,
): AttestationFilterPolicy {
  const result = policyConfigSchema().safeParse(config)
  return {
    enforce: true,
    acceptStatuses: new Set(result.success ? result.data.accept_statuses : []),
  }
}

/** Sets where the filter reads the current policy. */
export function setAttestationFilterPolicyProvider(
  provider: () => AttestationFilterPolicy,
): void {
  policyProvider = provider
}

/**
 * Whether to drop an inbound event: only when the policy enforces attestation
 * and the event's status is neither verified nor in the accepted list.
 */
export function shouldDropUnattestedEvent(event: StreamClientEvent): boolean {
  const type =
    typeof event.payload?.type === 'string'
      ? event.payload.type
      : event.event_type
  const isUserInput = type === 'user' || type === 'control_response'
  const status = normalizeAttestationStatus(event.device_attestation_status)
  if (isVerifiedStatus(status)) {
    if (isUserInput) logFeatureOk('bridge_event_attestation')
    return false
  }
  const policy = policyProvider?.() ?? DEFAULT_ATTESTATION_FILTER_POLICY
  if (!policy.enforce) {
    if (status === 'UNSPECIFIED') return false
    if (isUserInput) {
      logForDebugging(
        `[bridge:attestation] accepting unverified ${type} event_id=${event.event_id} status=${status}`,
        { level: 'info' },
      )
      logFeatureSad(
        'bridge_event_attestation',
        `${status.toLowerCase()}_${type}`,
      )
    }
    return false
  }
  const accepted = policy.acceptStatuses.has(status)
  if (isUserInput) {
    const code = `${status.toLowerCase()}_${type}`
    logForDebugging(
      `[bridge:attestation] ${accepted ? 'accepting (config exception)' : 'DROPPING'} unverified ${type} event_id=${event.event_id} status=${status}`,
      { level: accepted ? 'info' : 'warn' },
    )
    if (accepted) logFeatureSad('bridge_event_attestation', code)
    else logFeatureBad('bridge_event_attestation', code)
  }
  return !accepted
}
