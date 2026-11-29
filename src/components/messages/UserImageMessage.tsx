import * as React from 'react'
import { pathToFileURL } from 'url'
import Link from '../../ink/components/Link.js'
import { supportsHyperlinks } from '../../ink/supports-hyperlinks.js'
import { Box, Text } from '../../ink.js'
import { useAppStateMaybeOutsideOfProvider } from '../../state/appStoreContext.js'
import { MessageResponse } from '../MessageResponse.js'

type Props = {
  imageId?: number
  addMargin?: boolean
}

/**
 * Renders an image attachment in user messages.
 * Shows as a clickable link if the image is stored and terminal supports hyperlinks.
 * Uses MessageResponse styling to appear connected to the message above,
 * unless addMargin is true (image starts a new user turn without text).
 */
export function UserImageMessage({
  imageId,
  addMargin,
}: Props): React.ReactNode {
  const imagePath =
    useAppStateMaybeOutsideOfProvider(s =>
      imageId !== undefined ? (s.storedImagePaths.get(imageId) ?? null) : null,
    ) ?? null
  // Shown dim after the label when present (AppState.imageDescriptions)
  const description =
    useAppStateMaybeOutsideOfProvider(s =>
      imageId !== undefined
        ? (s.imageDescriptions.get(imageId) ?? null)
        : null,
    ) ?? null
  const label = imageId ? `[Image #${imageId}]` : '[Image]'

  const labelElement =
    imagePath && supportsHyperlinks() ? (
      <Link url={pathToFileURL(imagePath).href}>
        <Text>{label}</Text>
      </Link>
    ) : (
      <Text>{label}</Text>
    )

  const content = (
    <Text>
      {labelElement}
      {description ? <Text dimColor> {description}</Text> : null}
    </Text>
  )

  // When this image starts a new user turn (no text before it),
  // show with margin instead of the connected line style
  if (addMargin) {
    return <Box marginTop={1}>{content}</Box>
  }

  return <MessageResponse>{content}</MessageResponse>
}
