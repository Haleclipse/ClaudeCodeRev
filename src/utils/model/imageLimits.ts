import {
  DEFAULT_IMAGE_LIMITS,
  type ImageLimits,
} from '../../constants/apiLimits.js'
import { resolveAntModel } from './antModels.js'
import { getCanonicalName } from './model.js'

export function getImageLimits(model: string): ImageLimits {
  const limits =
    resolveAntModel(model)?.imageLimits ??
    MODEL_IMAGE_LIMITS[getCanonicalName(model)]
  if (!limits) return DEFAULT_IMAGE_LIMITS
  const maxBase64Size =
    limits.maxBase64Size ?? DEFAULT_IMAGE_LIMITS.maxBase64Size
  return {
    maxWidth: limits.maxWidth ?? DEFAULT_IMAGE_LIMITS.maxWidth,
    maxHeight: limits.maxHeight ?? DEFAULT_IMAGE_LIMITS.maxHeight,
    maxBase64Size,
    targetRawSize: limits.targetRawSize ?? (maxBase64Size * 3) / 4,
  }
}

// Keyed by canonical model name.
const MODEL_IMAGE_LIMITS: Record<string, Partial<ImageLimits>> = {}
