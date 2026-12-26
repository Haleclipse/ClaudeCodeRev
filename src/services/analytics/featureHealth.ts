import snakeCase from 'lodash-es/snakeCase.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from './index.js'

/**
 * Feature health events. A feature reports an outcome as `tengu_feature_ok`,
 * `tengu_feature_bad` or `tengu_feature_sad` with its feature name; the last
 * two also carry an error code.
 */

/** Feature name of a tool. */
export function toolFeatureName(toolName: string): string {
  return `tool_${snakeCase(toolName)}`
}

/** Feature name of a slash command. */
export function commandFeatureName(commandName: string): string {
  return `cmd_${snakeCase(commandName)}`
}

/** Feature name of a hook event. */
export function hookFeatureName(hookEvent: string): string {
  return `hook_${snakeCase(hookEvent)}`
}

export function logFeatureOk(featureName: string): void {
  logEvent('tengu_feature_ok', {
    feature_name:
      featureName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

export function logFeatureBad(featureName: string, errorCode: string): void {
  logEvent('tengu_feature_bad', {
    feature_name:
      featureName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

export function logFeatureSad(featureName: string, errorCode: string): void {
  logEvent('tengu_feature_sad', {
    feature_name:
      featureName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}
