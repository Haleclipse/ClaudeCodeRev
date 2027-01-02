import snakeCase from 'lodash-es/snakeCase.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
  logEventAsync,
} from './index.js'

/**
 * Feature health events. A feature reports an outcome as `tengu_feature_ok`,
 * `tengu_feature_bad` or `tengu_feature_sad` with its feature name; the last
 * two also carry an error code. A bad or sad report may add metadata fields.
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

export function logFeatureBad(
  featureName: string,
  errorCode: string,
  metadata?: Record<
    string,
    AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  >,
): void {
  logEvent('tengu_feature_bad', {
    feature_name:
      featureName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...metadata,
  })
}

export function logFeatureSad(
  featureName: string,
  errorCode: string,
  metadata?: Record<
    string,
    AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  >,
): void {
  logEvent('tengu_feature_sad', {
    feature_name:
      featureName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...metadata,
  })
}

/** The same events, awaited: for a caller that exits right after reporting. */
export async function logFeatureOkAsync(featureName: string): Promise<void> {
  await logEventAsync('tengu_feature_ok', {
    feature_name:
      featureName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

export async function logFeatureBadAsync(
  featureName: string,
  errorCode: string,
): Promise<void> {
  await logEventAsync('tengu_feature_bad', {
    feature_name:
      featureName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

export async function logFeatureSadAsync(
  featureName: string,
  errorCode: string,
): Promise<void> {
  await logEventAsync('tengu_feature_sad', {
    feature_name:
      featureName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

/**
 * Runs `fn` and reports the outcome under `featureName`: ok when it resolves,
 * bad with `classify(error)` (default `'error'`) when it throws. The result or
 * the error passes through.
 */
export async function withFeatureHealth<T>(
  featureName: string,
  fn: () => Promise<T> | T,
  classify?: (error: unknown) => string,
): Promise<T> {
  try {
    const result = await fn()
    logFeatureOk(featureName)
    return result
  } catch (error) {
    logFeatureBad(featureName, classify?.(error) ?? 'error')
    throw error
  }
}
