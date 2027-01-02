/**
 * General string utility functions and classes for safe string accumulation
 */

/**
 * Escapes special regex characters in a string so it can be used as a literal
 * pattern in a RegExp constructor.
 */
export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Uppercases the first character of a string, leaving the rest unchanged.
 * Unlike lodash `capitalize`, this does NOT lowercase the remaining characters.
 *
 * @example capitalize('fooBar') → 'FooBar'
 * @example capitalize('hello world') → 'Hello world'
 */
export function capitalize(str: string): string {
  return str.charAt(0).toUpperCase() + str.slice(1)
}

/**
 * Returns the singular or plural form of a word based on count.
 * Replaces the inline `word${n === 1 ? '' : 's'}` idiom.
 *
 * @example plural(1, 'file') → 'file'
 * @example plural(3, 'file') → 'files'
 * @example plural(2, 'entry', 'entries') → 'entries'
 */
export function plural(
  n: number,
  word: string,
  pluralWord = word + 's',
): string {
  return n === 1 ? word : pluralWord
}

/**
 * The first `max` code points of `str`, so a surrogate pair is never split.
 * The result can be longer than `max` in UTF-16 units.
 */
export function truncateByCodePoints(str: string, max: number): string {
  if (str.length <= max) return str
  const chars: string[] = []
  for (const char of str) {
    if (chars.length >= max) break
    chars.push(char)
  }
  return chars.join('')
}

/**
 * The first `max` UTF-16 units of `str`, dropping a trailing high surrogate
 * left by the cut.
 */
export function headSurrogateSafe(str: string, max: number): string {
  if (str.length <= max) return str
  const head = str.slice(0, max)
  const last = head.charCodeAt(max - 1)
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head
}

/**
 * The last `max` UTF-16 units of `str`, dropping a leading low surrogate left
 * by the cut.
 */
export function tailSurrogateSafe(str: string, max: number): string {
  if (str.length <= max) return str
  const tail = str.slice(-max)
  const first = tail.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail
}

// A UTF-16 surrogate without its partner: a high one that no low one follows,
// or a low one that no high one precedes.
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

// The engine's own surrogate check and repair, where it has them
type WellFormedMethods = {
  isWellFormed?: () => boolean
  toWellFormed?: () => string
}
const nativeIsWellFormed =
  typeof (String.prototype as WellFormedMethods).isWellFormed === 'function'
    ? (Function.prototype.call.bind(
        (String.prototype as WellFormedMethods).isWellFormed!,
      ) as (str: string) => boolean)
    : undefined
const nativeToWellFormed =
  typeof (String.prototype as WellFormedMethods).toWellFormed === 'function'
    ? (Function.prototype.call.bind(
        (String.prototype as WellFormedMethods).toWellFormed!,
      ) as (str: string) => string)
    : undefined

/** True when `str` contains no unpaired surrogate. */
export function isSurrogateSafe(str: string): boolean {
  if (nativeIsWellFormed) return nativeIsWellFormed(str)
  return !LONE_SURROGATE_RE.test(str)
}

/** `str` with unpaired surrogates replaced by U+FFFD */
function toWellFormedString(str: string): string {
  if (nativeToWellFormed) return nativeToWellFormed(str)
  return str.replace(LONE_SURROGATE_GLOBAL_RE, '\uFFFD')
}

/**
 * Replaces unpaired surrogates with U+FFFD in every string value reachable from
 * `value`, in place. Object keys are left as they are. Returns whether anything
 * was changed.
 */
export function replaceLoneSurrogatesInPlace(value: unknown): boolean {
  let changed = false
  const stack = [value]
  while (stack.length > 0) {
    const node = stack.pop()
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i]
        if (typeof item === 'string') {
          if (!isSurrogateSafe(item)) {
            node[i] = toWellFormedString(item)
            changed = true
          }
        } else if (item !== null && typeof item === 'object') {
          stack.push(item)
        }
      }
    } else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>
      for (const key of Object.keys(record)) {
        const item = record[key]
        if (typeof item === 'string') {
          if (!isSurrogateSafe(item)) {
            record[key] = toWellFormedString(item)
            changed = true
          }
        } else if (item !== null && typeof item === 'object') {
          stack.push(item)
        }
      }
    }
  }
  return changed
}

/**
 * Returns the part of `s` before the first `separator` (all of `s` if absent),
 * without allocating a split array.
 */
export function textBefore(s: string, separator: string): string {
  const i = s.indexOf(separator)
  return i === -1 ? s : s.slice(0, i)
}

/**
 * Returns the first line of a string without allocating a split array.
 * Used for shebang detection in diff rendering.
 */
export function firstLineOf(s: string): string {
  return textBefore(s, '\n')
}

/**
 * Counts occurrences of `char` in `str` using indexOf jumps instead of
 * per-character iteration. Structurally typed so Buffer works too
 * (Buffer.indexOf accepts string needles).
 */
export function countCharInString(
  str: { indexOf(search: string, start?: number): number },
  char: string,
  start = 0,
): number {
  let count = 0
  let i = str.indexOf(char, start)
  while (i !== -1) {
    count++
    i = str.indexOf(char, i + 1)
  }
  return count
}

/**
 * Normalize full-width (zenkaku) digits to half-width digits.
 * Useful for accepting input from Japanese/CJK IMEs.
 */
export function normalizeFullWidthDigits(input: string): string {
  return input.replace(/[０-９]/g, ch =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  )
}

/**
 * Normalize full-width (zenkaku) space to half-width space.
 * Useful for accepting input from Japanese/CJK IMEs (U+3000 → U+0020).
 */
export function normalizeFullWidthSpace(input: string): string {
  return input.replaceAll('\u3000', ' ')
}

// Keep in-memory accumulation modest to avoid blowing up RSS.
// Overflow beyond this limit is spilled to disk by ShellCommand.
const MAX_STRING_LENGTH = 2 ** 25

/**
 * Safely joins an array of strings with a delimiter, truncating if the result exceeds maxSize.
 *
 * @param lines Array of strings to join
 * @param delimiter Delimiter to use between strings (default: ',')
 * @param maxSize Maximum size of the resulting string
 * @returns The joined string, truncated if necessary
 */
export function safeJoinLines(
  lines: string[],
  delimiter: string = ',',
  maxSize: number = MAX_STRING_LENGTH,
): string {
  const truncationMarker = '...[truncated]'
  let result = ''

  for (const line of lines) {
    const delimiterToAdd = result ? delimiter : ''
    const fullAddition = delimiterToAdd + line

    if (result.length + fullAddition.length <= maxSize) {
      // The full line fits
      result += fullAddition
    } else {
      // Need to truncate
      const remainingSpace =
        maxSize -
        result.length -
        delimiterToAdd.length -
        truncationMarker.length

      if (remainingSpace > 0) {
        // Add delimiter and as much of the line as will fit
        result +=
          delimiterToAdd + line.slice(0, remainingSpace) + truncationMarker
      } else {
        // No room for any of this line, just add truncation marker
        result += truncationMarker
      }
      return result
    }
  }
  return result
}

/**
 * A string accumulator that safely handles large outputs by truncating from the end
 * when a size limit is exceeded. This prevents RangeError crashes while preserving
 * the beginning of the output.
 */
export class EndTruncatingAccumulator {
  private content: string = ''
  private isTruncated = false
  private totalBytesReceived = 0

  /**
   * Creates a new EndTruncatingAccumulator
   * @param maxSize Maximum size in characters before truncation occurs
   */
  constructor(private readonly maxSize: number = MAX_STRING_LENGTH) {}

  /**
   * Appends data to the accumulator. If the total size exceeds maxSize,
   * the end is truncated to maintain the size limit.
   * @param data The string data to append
   */
  append(data: string | Buffer): void {
    const str = typeof data === 'string' ? data : data.toString()
    this.totalBytesReceived += str.length

    // If already at capacity and truncated, don't modify content
    if (this.isTruncated && this.content.length >= this.maxSize) {
      return
    }

    // Check if adding the string would exceed the limit
    if (this.content.length + str.length > this.maxSize) {
      // Only append what we can fit
      const remainingSpace = this.maxSize - this.content.length
      if (remainingSpace > 0) {
        this.content += str.slice(0, remainingSpace)
      }
      this.isTruncated = true
    } else {
      this.content += str
    }
  }

  /**
   * Returns the accumulated string, with truncation marker if truncated
   */
  toString(): string {
    if (!this.isTruncated) {
      return this.content
    }

    const truncatedBytes = this.totalBytesReceived - this.maxSize
    const truncatedKB = Math.round(truncatedBytes / 1024)
    return this.content + `\n... [output truncated - ${truncatedKB}KB removed]`
  }

  /**
   * Clears all accumulated data
   */
  clear(): void {
    this.content = ''
    this.isTruncated = false
    this.totalBytesReceived = 0
  }

  /**
   * Returns the current size of accumulated data
   */
  get length(): number {
    return this.content.length
  }

  /**
   * Returns whether truncation has occurred
   */
  get truncated(): boolean {
    return this.isTruncated
  }

  /**
   * Returns total bytes received (before truncation)
   */
  get totalBytes(): number {
    return this.totalBytesReceived
  }
}

/**
 * Truncates text to a maximum number of lines, adding an ellipsis if truncated.
 *
 * @param text The text to truncate
 * @param maxLines Maximum number of lines to keep
 * @returns The truncated text with ellipsis if truncated
 */
export function truncateToLines(text: string, maxLines: number): string {
  const lines = text.split('\n')
  if (lines.length <= maxLines) {
    return text
  }
  return lines.slice(0, maxLines).join('\n') + '…'
}

/**
 * `str` cut to `max` UTF-16 units without splitting a surrogate pair, followed
 * by the number of units cut off; unchanged when it fits.
 */
export function truncateWithCharCount(str: string, max: number): string {
  if (str.length <= max) return str
  const head = headSurrogateSafe(str, max)
  return `${head}… [+${str.length - head.length} chars]`
}
