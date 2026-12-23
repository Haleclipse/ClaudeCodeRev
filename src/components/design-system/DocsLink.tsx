import * as React from 'react'
import { Link, Text } from '../../ink.js'

type Props = {
  url: string
}

/** Dim "Learn more: <url>" line with a clickable link. */
export function DocsLink({ url }: Props): React.ReactNode {
  return (
    <Text dimColor>
      Learn more: <Link url={url} />
    </Text>
  )
}
