import {
  DEFAULT_IMAGE_LIMITS,
  EXTENDED_IMAGE_MAX_BASE64_SIZE,
  type ImageLimits,
} from '../../constants/apiLimits.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { resolveAntModel } from './antModels.js'
import { getCanonicalName } from './model.js'
import { getAPIProvider, isFirstPartyAnthropicBaseUrl } from './providers.js'

export function getImageLimits(model: string): ImageLimits {
  const defaultMaxBase64Size = getMaxImageBase64Size()
  const limits = model
    ? (resolveAntModel(model)?.imageLimits ??
      MODEL_IMAGE_LIMITS[getCanonicalName(model)])
    : undefined
  if (!limits) {
    if (defaultMaxBase64Size === DEFAULT_IMAGE_LIMITS.maxBase64Size) {
      return DEFAULT_IMAGE_LIMITS
    }
    return {
      ...DEFAULT_IMAGE_LIMITS,
      maxBase64Size: defaultMaxBase64Size,
      targetRawSize: (defaultMaxBase64Size * 3) / 4,
    }
  }
  const maxBase64Size = limits.maxBase64Size ?? defaultMaxBase64Size
  return {
    maxWidth: limits.maxWidth ?? DEFAULT_IMAGE_LIMITS.maxWidth,
    maxHeight: limits.maxHeight ?? DEFAULT_IMAGE_LIMITS.maxHeight,
    maxBase64Size,
    targetRawSize: limits.targetRawSize ?? (maxBase64Size * 3) / 4,
  }
}

function getMaxImageBase64Size(): number {
  if (
    getAPIProvider() === 'firstParty' &&
    isFirstPartyAnthropicBaseUrl() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_crimson_vector', false)
  ) {
    return EXTENDED_IMAGE_MAX_BASE64_SIZE
  }
  return DEFAULT_IMAGE_LIMITS.maxBase64Size
}

// Keyed by canonical model name.
const MODEL_IMAGE_LIMITS: Record<string, Partial<ImageLimits>> = {
  'claude-opus-4-7': { maxWidth: 2000, maxHeight: 2000 },
}
