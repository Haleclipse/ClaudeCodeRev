import { logEvent } from '../services/analytics/index.js'
import { formatFileSize } from './format.js'

/**
 * Information about an oversized image.
 */
export type OversizedImage = {
  index: number
  size: number
}

/**
 * Error thrown when one or more images exceed the API size limit.
 */
export class ImageSizeError extends Error {
  constructor(oversizedImages: OversizedImage[], maxSize: number) {
    let message: string
    const firstImage = oversizedImages[0]
    if (oversizedImages.length === 1 && firstImage) {
      message =
        `Image base64 size (${formatFileSize(firstImage.size)}) exceeds API limit (${formatFileSize(maxSize)}). ` +
        `Please resize the image before sending.`
    } else {
      message =
        `${oversizedImages.length} images exceed the API limit (${formatFileSize(maxSize)}): ` +
        oversizedImages
          .map(img => `Image ${img.index}: ${formatFileSize(img.size)}`)
          .join(', ') +
        `. Please resize these images before sending.`
    }
    super(message)
    this.name = 'ImageSizeError'
  }
}

/**
 * Type guard to check if a block is a base64 image block
 */
function isBase64ImageBlock(
  block: unknown,
): block is { type: 'image'; source: { type: 'base64'; data: string } } {
  if (typeof block !== 'object' || block === null) return false
  if (!('type' in block) || block.type !== 'image') return false
  if (
    !('source' in block) ||
    typeof block.source !== 'object' ||
    block.source === null
  )
    return false
  const source = block.source
  return (
    'type' in source &&
    source.type === 'base64' &&
    'data' in source &&
    typeof source.data === 'string'
  )
}

/**
 * Type guard to check if a block is a tool_result block with array content
 */
function isToolResultBlockWithContent(
  block: unknown,
): block is { type: 'tool_result'; content: unknown[] } {
  if (typeof block !== 'object' || block === null) return false
  if (!('type' in block) || block.type !== 'tool_result') return false
  return 'content' in block && Array.isArray(block.content)
}

function checkImageBlockSize(
  block: { source: { data: string } },
  index: number,
  maxBase64Size: number,
  oversizedImages: OversizedImage[],
): void {
  // Check the base64-encoded string length directly (not decoded bytes)
  // The API limit applies to the base64 payload size
  const base64Size = block.source.data.length
  if (base64Size > maxBase64Size) {
    logEvent('tengu_image_api_validation_failed', {
      base64_size_bytes: base64Size,
      max_bytes: maxBase64Size,
    })
    oversizedImages.push({ index, size: base64Size })
  }
}

/**
 * Validates that all images in messages are within the API size limit.
 * This is a safety net at the API boundary to catch any oversized images
 * that may have slipped through upstream processing.
 *
 * Note: The API's limit applies to the base64-encoded string length,
 * not the decoded raw bytes.
 *
 * Works with both UserMessage/AssistantMessage types (which have { type, message })
 * and raw MessageParam types (which have { role, content }).
 * Images nested in tool_result content are checked too.
 *
 * @param messages - Array of messages to validate
 * @param maxBase64Size - Maximum base64 length per image
 * @throws ImageSizeError if any image exceeds the API limit
 */
export function validateImagesForAPI(
  messages: unknown[],
  maxBase64Size: number,
): void {
  const oversizedImages: OversizedImage[] = []
  let imageIndex = 0

  for (const msg of messages) {
    if (typeof msg !== 'object' || msg === null) continue

    // Handle wrapped message format { type: 'user', message: { role, content } }
    // Only check user messages
    if (!('type' in msg) || msg.type !== 'user') continue

    if (
      !('message' in msg) ||
      typeof msg.message !== 'object' ||
      msg.message === null
    )
      continue
    const innerMessage = msg.message

    if (!('content' in innerMessage) || !Array.isArray(innerMessage.content))
      continue

    for (const block of innerMessage.content) {
      if (isBase64ImageBlock(block)) {
        checkImageBlockSize(block, ++imageIndex, maxBase64Size, oversizedImages)
        continue
      }
      if (isToolResultBlockWithContent(block)) {
        for (const nested of block.content) {
          if (isBase64ImageBlock(nested)) {
            checkImageBlockSize(
              nested,
              ++imageIndex,
              maxBase64Size,
              oversizedImages,
            )
          }
        }
      }
    }
  }

  if (oversizedImages.length > 0) {
    throw new ImageSizeError(oversizedImages, maxBase64Size)
  }
}
