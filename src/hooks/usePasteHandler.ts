import { basename } from 'path'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  logFeatureBad,
  logFeatureSad,
} from 'src/services/analytics/featureHealth.js'
import { logError } from 'src/utils/log.js'
import { KeyboardEvent } from '../ink/events/keyboard-event.js'
import type { PasteEvent } from '../ink/events/paste-event.js'
import { useClock, useDebouncedCallback } from '../ink.js'
import { logForDebugging } from '../utils/debug.js'
import {
  getImageFromClipboard,
  isImageFilePath,
  PASTE_THRESHOLD,
  tryReadImageFromPath,
} from '../utils/imagePaste.js'
import type { ImageDimensions } from '../utils/imageResizer.js'
import { getImageLimits } from '../utils/model/imageLimits.js'
import { getMainLoopModel } from '../utils/model/model.js'
import { getPlatform } from '../utils/platform.js'

const CLIPBOARD_CHECK_DEBOUNCE_MS = 50

/** Image size limits of the current main loop model, for pasted images. */
function getPasteImageLimits() {
  return getImageLimits(getMainLoopModel())
}

type PasteHandlerProps = {
  onPaste?: (text: string) => void
  handleKeyDown: (e: KeyboardEvent) => void
  onImagePaste?: (
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void
}

export function usePasteHandler({
  onPaste,
  handleKeyDown,
  onImagePaste,
}: PasteHandlerProps): {
  handleKeyDown: (e: KeyboardEvent) => void
  handlePaste: (e: PasteEvent) => void
  isPasting: boolean
} {
  const clock = useClock()
  const [isPasting, setIsPasting] = useState(false)
  const isMountedRef = useRef(true)
  // Set while a paste is being processed; a return keydown in that window is
  // swallowed.
  const pastePendingRef = useRef(false)
  // Remembers a swallowed return so a text paste can replay it once delivered.
  const returnPendingRef = useRef(false)
  // The replay runs from a timer, so it reads the latest handler from here.
  const handleKeyDownRef = useRef(handleKeyDown)
  handleKeyDownRef.current = handleKeyDown

  const isMacOS = useMemo(() => getPlatform() === 'macos', [])

  useEffect(() => {
    return () => {
      isMountedRef.current = false
    }
  }, [])

  const checkClipboardForImageImpl = useCallback(() => {
    if (!onImagePaste || !isMountedRef.current) return

    void getImageFromClipboard(getPasteImageLimits())
      .then(imageData => {
        if (imageData && isMountedRef.current) {
          onImagePaste(
            imageData.base64,
            imageData.mediaType,
            undefined, // no filename for clipboard images
            imageData.dimensions,
          )
        }
      })
      .catch(error => {
        if (isMountedRef.current) {
          logFeatureBad('input_image_paste', 'clipboard_read_failed')
          logError(error as Error)
        }
      })
      .finally(() => {
        if (isMountedRef.current) {
          pastePendingRef.current = false
          returnPendingRef.current = false
          setIsPasting(false)
        }
      })
  }, [onImagePaste])

  const checkClipboardForImage = useDebouncedCallback(
    checkClipboardForImageImpl,
    CLIPBOARD_CHECK_DEBOUNCE_MS,
  )

  // Pasted text goes to onPaste when there is one; without it the text is
  // handed to handleKeyDown as a synthetic pasted key event.
  function deliverPastedText(text: string): void {
    if (onPaste) {
      onPaste(text)
      return
    }
    handleKeyDown(
      new KeyboardEvent({
        kind: 'key',
        name: undefined,
        sequence: text,
        raw: text,
        ctrl: false,
        meta: false,
        shift: false,
        option: false,
        super: false,
        fn: false,
        isPasted: true,
      }),
    )
  }

  // Clear isPasting now and the pending flag on the next tick, then replay a
  // return that arrived in between.
  function finishPaste(): void {
    setIsPasting(false)
    clock.setTimeout(() => {
      if (!isMountedRef.current) return
      pastePendingRef.current = false
      if (returnPendingRef.current) {
        returnPendingRef.current = false
        handleKeyDownRef.current(
          new KeyboardEvent({
            kind: 'key',
            name: 'return',
            sequence: '\r',
            raw: '\r',
            ctrl: false,
            meta: false,
            shift: false,
            option: false,
            super: false,
            fn: false,
            isPasted: false,
          }),
        )
      }
    }, 0)
  }

  function processPastedText(text: string): void {
    pastePendingRef.current = true
    // Filter out orphaned focus sequences
    // These can appear when focus events split during paste
    const pastedText = text.replace(/\[I$/, '').replace(/\[O$/, '')

    // If paste is empty (common when trying to paste images with Cmd+V),
    // check if clipboard has an image (macOS only)
    if (pastedText.length === 0 && isMacOS && onImagePaste) {
      checkClipboardForImage()
      return
    }

    // Check if the pasted text contains image file paths
    // When dragging multiple images, they may come as:
    // 1. Newline-separated paths (common in some terminals)
    // 2. Space-separated paths (common when dragging from Finder)
    // For space-separated paths, we split on spaces that precede absolute paths:
    // - Unix: space followed by `/` (e.g., `/Users/...`)
    // - Windows: space followed by drive letter and `:\` (e.g., `C:\Users\...`)
    // This works because spaces within paths are escaped (e.g., `file\ name.png`)
    const lines = pastedText
      .split(/ (?=\/|[A-Za-z]:\\)/)
      .flatMap(part => part.split('\n'))
      .filter(line => line.trim())
    const imagePaths = lines.filter(line => isImageFilePath(line))

    if (onImagePaste && imagePaths.length > 0) {
      const isTempScreenshot =
        /\/TemporaryItems\/.*screencaptureui.*\/Screenshot/i.test(pastedText)
      const imageLimits = getPasteImageLimits()

      // Process all image paths
      void Promise.all(
        imagePaths.map(imagePath =>
          tryReadImageFromPath(imagePath, imageLimits),
        ),
      ).then(results => {
        if (!isMountedRef.current) return
        const validImages = results.filter(
          (r): r is NonNullable<typeof r> => r !== null,
        )

        if (validImages.length > 0) {
          // Successfully read at least one image
          for (const imageData of validImages) {
            const filename = basename(imageData.path)
            onImagePaste(
              imageData.base64,
              imageData.mediaType,
              filename,
              imageData.dimensions,
              imageData.path,
            )
          }
          // If some paths weren't images, paste them as text
          const nonImageLines = lines.filter(line => !isImageFilePath(line))
          if (nonImageLines.length > 0) {
            deliverPastedText(nonImageLines.join('\n'))
          }
          pastePendingRef.current = false
          returnPendingRef.current = false
          setIsPasting(false)
        } else if (isTempScreenshot && isMacOS) {
          // For temporary screenshot files that no longer exist, try clipboard
          checkClipboardForImage()
        } else {
          logFeatureSad('input_image_drag', 'read_failed')
          deliverPastedText(pastedText)
          pastePendingRef.current = false
          returnPendingRef.current = false
          setIsPasting(false)
        }
      }).catch(error => {
        // Reading an image threw: paste the text and leave the pasting state
        if (!isMountedRef.current) return
        logFeatureBad('input_image_drag', 'read_threw')
        logForDebugging(
          `Image paste read failed: ${error instanceof Error ? error.message : String(error)}`,
          { level: 'error' },
        )
        deliverPastedText(pastedText)
        pastePendingRef.current = false
        returnPendingRef.current = false
        setIsPasting(false)
      })
      return
    }

    // Handle regular paste
    deliverPastedText(pastedText)
    finishPaste()
  }

  // Bracketed paste arrives as a PasteEvent carrying the whole text.
  function handlePaste(e: PasteEvent): void {
    e.preventDefault()
    setIsPasting(true)
    processPastedText(e.text)
  }

  function wrappedHandleKeyDown(e: KeyboardEvent): void {
    if (pastePendingRef.current && e.key === 'return') {
      e.preventDefault()
      returnPendingRef.current = true
      return
    }
    // Usually we get one or two input characters at a time. If we get more
    // than the threshold without bracketed paste, the user has probably
    // pasted.
    if (
      (onPaste || onImagePaste) &&
      !e.ctrl &&
      !e.meta &&
      e.key.length > PASTE_THRESHOLD &&
      !e.defaultPrevented
    ) {
      e.preventDefault()
      setIsPasting(true)
      processPastedText(e.key)
      return
    }
    handleKeyDown(e)
  }

  return {
    handleKeyDown: wrappedHandleKeyDown,
    handlePaste,
    isPasting,
  }
}
