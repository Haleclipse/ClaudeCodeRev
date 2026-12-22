import React, { createContext, useContext, useRef } from 'react'
import Box from '../ink/components/Box.js'
import type { DOMElement } from '../ink/dom.js'

/** Lets InlineViewport learn where the transcript ends inside its ScrollBox. */
export const TranscriptEndContext =
  createContext<React.RefObject<DOMElement | null> | null>(null)

/** Zero-height marker rendered after the last message of the transcript. */
export function TranscriptEndMarker(): React.ReactNode {
  const contextRef = useContext(TranscriptEndContext)
  const localRef = useRef<DOMElement>(null)
  return <Box ref={contextRef ?? localRef} height={0} />
}
