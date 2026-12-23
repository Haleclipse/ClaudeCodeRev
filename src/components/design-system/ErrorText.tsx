import React from 'react'
import { errorMessage } from '../../utils/errors.js'
import ThemedText from './ThemedText.js'

type Props = {
  error?: unknown
}

/** Error line in the theme's error color; renders nothing without an error. */
export function ErrorText({ error }: Props): React.ReactNode {
  if (!error) return null
  return <ThemedText color="error">{errorMessage(error)}</ThemedText>
}
