import type { TextBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import * as React from 'react'
import { FORK_GLYPH } from '../../constants/figures.js'
import {
  FORK_BOILERPLATE_TAG,
  FORK_DIRECTIVE_PREFIX,
} from '../../constants/xml.js'
import { Box, Text } from '../../ink.js'

const FORK_BOILERPLATE_BLOCK_RE = new RegExp(
  `<${FORK_BOILERPLATE_TAG}>[\\s\\S]*?</${FORK_BOILERPLATE_TAG}>\\n*`,
)

type Props = {
  addMargin: boolean
  param: TextBlockParam
}

/** The fork child's first message with the fork rules stripped: just the directive. */
export function UserForkBoilerplateMessage({
  addMargin,
  param: { text },
}: Props): React.ReactNode {
  const stripped = text.replace(FORK_BOILERPLATE_BLOCK_RE, '')
  const directive = stripped.startsWith(FORK_DIRECTIVE_PREFIX)
    ? stripped.slice(FORK_DIRECTIVE_PREFIX.length)
    : stripped
  return (
    <Box
      marginTop={addMargin ? 1 : 0}
      backgroundColor="userMessageBackground"
      paddingRight={1}
    >
      <Text dimColor>{FORK_GLYPH}</Text>
      <Box paddingLeft={1}>
        <Text>{directive}</Text>
      </Box>
    </Box>
  )
}
