// Magic-byte image format detection. Kept free of imageResizer's (sharp /
// native image processor) dependencies so lightweight callers such as the
// bridge inbound-message path can use it without loading that module.

export type ImageMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'

/**
 * Detect image format from a buffer using magic bytes
 * @param buffer Buffer containing image data
 * @returns Media type string (e.g., 'image/png', 'image/jpeg'), or null when the
 *   bytes are not a PNG, JPEG, GIF or WebP
 */
export function detectImageFormatFromBuffer(
  buffer: Buffer,
): ImageMediaType | null {
  if (buffer.length < 4) return null

  // Check PNG signature
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png'
  }

  // Check JPEG signature (FFD8FF)
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }

  // Check GIF signature (GIF87a or GIF89a)
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
    return 'image/gif'
  }

  // Check WebP signature (RIFF....WEBP)
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer.length >= 12 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp'
  }

  return null
}

/** What a file with an image extension actually holds, for an error message */
export function describeNonImageContent(buffer: Buffer): string {
  const head = buffer.subarray(0, 32)
  const text = head.toString('latin1').replace(/[^\x20-\x7e]/g, '.')
  const lower = text.toLowerCase()
  if (lower.includes('<!doctype') || lower.includes('<html')) {
    return `HTML document (starts with "${text.slice(0, 24)}")`
  }
  if (lower.startsWith('<?xml') || lower.startsWith('<svg')) {
    return `XML/SVG document (starts with "${text.slice(0, 24)}")`
  }
  if (lower.startsWith('{') || lower.startsWith('[')) {
    return `JSON/text (starts with "${text.slice(0, 24)}")`
  }
  if (lower.startsWith('%pdf')) return 'PDF document'
  return `unrecognized bytes (hex: ${head.subarray(0, 8).toString('hex').replace(/(..)/g, '$1 ').trim()})`
}

/** Like detectImageFormatFromBuffer, with 'image/png' for unrecognized bytes */
export function detectImageFormatOrPng(buffer: Buffer): ImageMediaType {
  return detectImageFormatFromBuffer(buffer) ?? 'image/png'
}

/**
 * Detect image format from base64 data using magic bytes
 * @param base64Data Base64 encoded image data
 * @returns Media type string (e.g., 'image/png', 'image/jpeg') or 'image/png' as default
 */
export function detectImageFormatFromBase64(
  base64Data: string,
): ImageMediaType {
  try {
    const buffer = Buffer.from(base64Data, 'base64')
    return detectImageFormatOrPng(buffer)
  } catch {
    // Default to PNG on any error
    return 'image/png'
  }
}

/**
 * Pixel dimensions read from the header of a PNG, GIF, JPEG or WebP buffer, or
 * undefined when the format isn't recognized.
 */
export function getImageDimensionsFromBuffer(
  buffer: Buffer,
): { width: number; height: number } | undefined {
  if (buffer.length < 10) return

  // PNG: IHDR width / height at 16-24
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer.length >= 24
  ) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    }
  }

  // GIF: logical screen size
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
    return {
      width: buffer.readUInt16LE(6),
      height: buffer.readUInt16LE(8),
    }
  }

  // JPEG: walk the segments up to the first start-of-frame
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++
        continue
      }
      const marker = buffer[offset + 1]
      if (marker === 0xff) {
        offset++
        continue
      }
      // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC)
      if (
        marker !== undefined &&
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        }
      }
      // Markers without a length field
      if (
        marker === undefined ||
        (marker >= 0xd0 && marker <= 0xd9) ||
        marker === 0x01
      ) {
        offset += 2
        continue
      }
      const length = buffer.readUInt16BE(offset + 2)
      if (length < 2) return
      offset += 2 + length
    }
    return
  }

  // WebP (RIFF....WEBP)
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer.length >= 30 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    const chunk = buffer.toString('ascii', 12, 16)
    if (chunk === 'VP8 ') {
      return {
        width: buffer.readUInt16LE(26) & 0x3fff,
        height: buffer.readUInt16LE(28) & 0x3fff,
      }
    }
    if (chunk === 'VP8L') {
      const bits = buffer.readUInt32LE(21)
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      }
    }
    if (chunk === 'VP8X') {
      return {
        width: buffer.readUIntLE(24, 3) + 1,
        height: buffer.readUIntLE(27, 3) + 1,
      }
    }
  }
  return
}
