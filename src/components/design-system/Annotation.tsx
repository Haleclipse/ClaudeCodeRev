import React from 'react'
import { Text } from '../../ink.js'

type Props = {
  children: React.ReactNode
  /** Render nothing when falsy. @default true */
  when?: unknown
}

/** Dim " (<children>)" suffix. */
export function Annotation({ children, when = true }: Props): React.ReactNode {
  if (!when) return null
  return <Text dimColor> ({children})</Text>
}
