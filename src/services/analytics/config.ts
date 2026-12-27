/**
 * Shared analytics configuration
 *
 * Common logic for determining when analytics should be disabled
 * across all analytics systems (Datadog, 1P)
 */

import { isEnvTruthy } from '../../utils/envUtils.js'
import { isTelemetryDisabled } from '../../utils/privacyLevel.js'

function isThirdPartyProviderForAnalytics(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)) {
    return false
  }
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_ANTHROPIC_AWS) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_MANTLE)
  )
}

// BYOC environments send no Datadog events unless opted in
export function isDatadogDisabledForByoc(): boolean {
  return (
    process.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'byoc' &&
    !isEnvTruthy(process.env.CLAUDE_CODE_BYOC_ENABLE_DATADOG)
  )
}

/**
 * Check if analytics operations should be disabled
 *
 * Analytics is disabled in the following cases:
 * - Test environment (NODE_ENV === 'test')
 * - Third-party cloud providers (Bedrock/Vertex/Foundry/Anthropic AWS/Mantle),
 *   unless the host manages the provider
 * - Privacy level is no-telemetry or essential-traffic
 */
export function isAnalyticsDisabled(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    isThirdPartyProviderForAnalytics() ||
    isTelemetryDisabled()
  )
}

// The feedback survey can be re-enabled for OTEL collection with telemetry off
export function isFeedbackSurveyForOtelEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_ENABLE_FEEDBACK_SURVEY_FOR_OTEL)
}

/**
 * Check if the feedback survey should be suppressed.
 *
 * Unlike isAnalyticsDisabled(), this does NOT block on 3P providers
 * (Bedrock/Vertex/Foundry/Anthropic AWS/Mantle). The survey is a local UI
 * prompt with no transcript data — enterprise customers capture responses via
 * OTEL.
 */
export function isFeedbackSurveyDisabled(): boolean {
  if (isFeedbackSurveyForOtelEnabled()) return false
  return process.env.NODE_ENV === 'test' || isTelemetryDisabled()
}
