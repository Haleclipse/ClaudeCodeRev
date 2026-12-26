import { z } from 'zod/v4'
import { lazySchema } from '../../utils/lazySchema.js'

/**
 * Schema for the policy limits API response
 * Only blocked policies are included. If a policy key is absent, it's allowed.
 */
export const PolicyLimitsResponseSchema = lazySchema(() =>
  z.object({
    restrictions: z.record(z.string(), z.object({ allowed: z.boolean() })),
    compliance_taints: z.array(z.string()).default([]),
  }),
)

export type PolicyLimitsResponse = z.infer<
  ReturnType<typeof PolicyLimitsResponseSchema>
>

/** The response of an organization without any policy limits. */
export const EMPTY_POLICY_LIMITS_RESPONSE: PolicyLimitsResponse = {
  restrictions: {},
  compliance_taints: [],
}

/**
 * Result of fetching policy limits
 */
export type PolicyLimitsFetchResult = {
  success: boolean
  response?: PolicyLimitsResponse | null // null means 304 Not Modified (cache is valid)
  etag?: string
  error?: string
  errorCode?: string
  skipRetry?: boolean // If true, don't retry on failure (e.g., auth errors)
  attempts?: number // Set by the retry loop
}
