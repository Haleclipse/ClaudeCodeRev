/**
 * Anthropic API Limits
 *
 * These constants define server-side limits enforced by the Anthropic API.
 * Keep this file dependency-free to prevent circular imports.
 *
 * Last verified: 2025-12-22
 * Source: api/api/schemas/messages/blocks/ and api/api/config.py
 *
 * Future: See issue #13240 for dynamic limits fetching from server.
 */

// =============================================================================
// IMAGE LIMITS
// =============================================================================

/**
 * Maximum base64-encoded image size (10 MiB) that getMaxImageBase64Size()
 * returns in place of the default maxBase64Size.
 */
export const EXTENDED_IMAGE_MAX_BASE64_SIZE = 10 * 1024 * 1024

/**
 * Resized images larger than this many bytes are re-encoded as JPEG to fit
 * within it.
 */
export const IMAGE_JPEG_COMPRESS_THRESHOLD_BYTES = 500 * 1024

export type ImageLimits = {
  /**
   * Client-side maximum dimensions for image resizing.
   *
   * Note: The API internally resizes images larger than 1568px (source:
   * encoding/full_encoding.py), but this is handled server-side and doesn't
   * cause errors. These client-side limits (2000px) are slightly larger to
   * preserve quality when beneficial.
   *
   * maxBase64Size is the actual hard limit that causes API errors if exceeded.
   */
  maxWidth: number
  maxHeight: number
  /**
   * Maximum base64-encoded image size (API enforced).
   * The API rejects images where the base64 string length exceeds this value.
   * Note: This is the base64 length, NOT raw bytes. Base64 increases size by ~33%.
   */
  maxBase64Size: number
  /**
   * Target raw image size to stay under base64 limit after encoding.
   * Base64 encoding increases size by 4/3, so we derive the max raw size:
   * raw_size * 4/3 = base64_size → raw_size = base64_size * 3/4
   */
  targetRawSize: number
}

/**
 * Default image limits; getImageLimits(model) falls back to these.
 */
export const DEFAULT_IMAGE_LIMITS: ImageLimits = {
  maxWidth: 2000,
  maxHeight: 2000,
  maxBase64Size: 5 * 1024 * 1024, // 5 MB
  targetRawSize: (5 * 1024 * 1024 * 3) / 4, // 3.75 MB
}

// =============================================================================
// PDF LIMITS
// =============================================================================

/**
 * Maximum total API request size.
 */
export const API_MAX_REQUEST_SIZE = 32 * 1024 * 1024 // 32 MB

/**
 * Maximum raw PDF file size that fits within the API request limit after encoding.
 * The API has a 32MB total request size limit. Base64 encoding increases size by
 * ~33% (4/3), so 20MB raw → ~27MB base64, leaving room for conversation context.
 */
export const PDF_TARGET_RAW_SIZE = 20 * 1024 * 1024 // 20 MB

/**
 * Maximum number of pages in a PDF accepted by the API.
 */
export const API_PDF_MAX_PAGES = 100

/**
 * Size threshold above which PDFs are extracted into page images
 * instead of being sent as base64 document blocks. This applies to
 * first-party API only; non-first-party always uses extraction.
 */
export const PDF_EXTRACT_SIZE_THRESHOLD = 3 * 1024 * 1024 // 3 MB

/**
 * Maximum PDF file size for the page extraction path. PDFs larger than
 * this are rejected to avoid processing extremely large files.
 */
export const PDF_MAX_EXTRACT_SIZE = 100 * 1024 * 1024 // 100 MB

/**
 * Max pages the Read tool will extract in a single call with the pages parameter.
 */
export const PDF_MAX_PAGES_PER_READ = 20

/**
 * PDFs with more pages than this get the reference treatment on @ mention
 * instead of being inlined into context.
 */
export const PDF_AT_MENTION_INLINE_THRESHOLD = 10

// =============================================================================
// MEDIA LIMITS
// =============================================================================

/**
 * Maximum number of media items (images + PDFs) allowed per API request.
 * The API rejects requests exceeding this limit with a confusing error.
 * We validate client-side to provide a clear error message.
 */
export const API_MAX_MEDIA_PER_REQUEST = 100

/**
 * Media item limit for requests that use the 1M context window.
 */
export const API_MAX_MEDIA_PER_REQUEST_1M = 600

/**
 * When the limit is exceeded, strip this many items beyond it so the next few
 * turns don't hit the limit again right away.
 */
export const MEDIA_STRIP_HEADROOM = 20
