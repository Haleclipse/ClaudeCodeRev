import { getPastedTextRefNumLines, parseReferences } from 'src/history.js'
import type { PastedContent } from 'src/utils/config.js'

const TRUNCATION_THRESHOLD = 10000 // Characters before we truncate
const PREVIEW_LENGTH = 1000 // Characters to show at start and end

type TruncatedMessage = {
  truncatedText: string
  placeholderContent: string
}

/**
 * Determines whether the input text should be truncated. If so, it adds a
 * truncated text placeholder and neturns
 *
 * @param text The input text
 * @param nextPasteId The reference id to use
 * @param force Truncate even when the text is under the threshold
 * @returns The new text to display and separate placeholder content if applicable.
 */
export function maybeTruncateMessageForInput(
  text: string,
  nextPasteId: number,
  force: boolean = false,
): TruncatedMessage {
  // If the text is short enough, return it as-is
  if (
    (!force && text.length <= TRUNCATION_THRESHOLD) ||
    text.length <= PREVIEW_LENGTH
  ) {
    return {
      truncatedText: text,
      placeholderContent: '',
    }
  }

  // Calculate how much text to keep from start and end
  const startLength = Math.floor(PREVIEW_LENGTH / 2)
  const endLength = Math.floor(PREVIEW_LENGTH / 2)

  // Extract the portions we'll keep
  const startText = text.slice(0, startLength)
  const endText = text.slice(-endLength)

  // Calculate the number of lines that will be truncated
  const placeholderContent = text.slice(startLength, -endLength)
  const truncatedLines = getPastedTextRefNumLines(placeholderContent)

  // Create a placeholder reference similar to pasted text
  const placeholderId = nextPasteId
  const placeholderRef = formatTruncatedTextRef(placeholderId, truncatedLines)

  // Combine the parts with the placeholder
  const truncatedText = startText + placeholderRef + endText

  return {
    truncatedText,
    placeholderContent,
  }
}

function formatTruncatedTextRef(id: number, numLines: number): string {
  return `[...Truncated text #${id} +${numLines} lines...]`
}

export function maybeTruncateInput(
  input: string,
  pastedContents: Record<number, PastedContent>,
): { newInput: string; newPastedContents: Record<number, PastedContent> } {
  if (input.length <= TRUNCATION_THRESHOLD) {
    return { newInput: input, newPastedContents: pastedContents }
  }

  // Get the next available ID for the truncated content
  const existingIds = Object.keys(pastedContents).map(Number)
  const nextPasteId = existingIds.length > 0 ? Math.max(...existingIds) + 1 : 1

  // The span of the input that the truncation cuts out
  const cutStart = Math.floor(PREVIEW_LENGTH / 2)
  const cutEnd = input.length - Math.floor(PREVIEW_LENGTH / 2)

  // Placeholders reaching into that span are resolved first: pasted text is
  // expanded in place, image refs are lifted out
  const expandedIds = new Set<number>()
  const untouchedIds = new Set<number>()
  const liftedImageRefs: string[] = []
  let expanded = input
  const refs = parseReferences(input)
  // Reverse order keeps earlier offsets valid after later replacements
  for (let i = refs.length - 1; i >= 0; i--) {
    const ref = refs[i]!
    const content = pastedContents[ref.id]
    if (!content) continue
    const refEnd = ref.index + ref.match.length
    const inCut = refEnd > cutStart && ref.index < cutEnd
    if (content.type !== 'text') {
      if (inCut) {
        liftedImageRefs.unshift(ref.match)
        expanded = expanded.slice(0, ref.index) + expanded.slice(refEnd)
      }
      continue
    }
    if (!inCut) {
      untouchedIds.add(ref.id)
      continue
    }
    expanded =
      expanded.slice(0, ref.index) + content.content + expanded.slice(refEnd)
    expandedIds.add(ref.id)
  }

  // Apply truncation
  const { truncatedText, placeholderContent } = maybeTruncateMessageForInput(
    expanded,
    nextPasteId,
    true,
  )

  if (!placeholderContent) {
    return { newInput: input, newPastedContents: pastedContents }
  }

  // Image refs lifted out of the cut follow the preview's first half
  let newInput = truncatedText
  if (liftedImageRefs.length > 0) {
    const insertAt = Math.floor(PREVIEW_LENGTH / 2)
    newInput =
      truncatedText.slice(0, insertAt) +
      liftedImageRefs.join('') +
      truncatedText.slice(insertAt)
  }

  // Expanded entries that nothing else refers to are dropped
  const newPastedContents: Record<number, PastedContent> = {}
  for (const [key, value] of Object.entries(pastedContents)) {
    const id = Number(key)
    if (expandedIds.has(id) && !untouchedIds.has(id)) continue
    newPastedContents[id] = value
  }
  newPastedContents[nextPasteId] = {
    id: nextPasteId,
    type: 'text',
    content: placeholderContent,
  }

  return { newInput, newPastedContents }
}
