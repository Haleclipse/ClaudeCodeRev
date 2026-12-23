import React from 'react'
import { BulletItem } from '../../components/design-system/BulletItem.js'
import { Heading } from '../../components/design-system/Heading.js'
import { RoundedBox } from '../../components/design-system/RoundedBox.js'
import { GITHUB_ACTION_SETUP_DOCS_URL } from '../../constants/github-app.js'
import { Box, Text } from '../../ink.js'

interface ErrorStepProps {
  error: string | undefined
  errorReason?: string
  errorInstructions: string[]
}

export function ErrorStep({
  error,
  errorReason,
  errorInstructions,
}: ErrorStepProps) {
  return (
    <>
      <RoundedBox>
        <Box marginBottom={1}>
          <Heading>Install GitHub App</Heading>
        </Box>
        <Text color="error">Error: {error}</Text>
        {errorReason && (
          <Box marginTop={1}>
            <Text dimColor>Reason: {errorReason}</Text>
          </Box>
        )}
        {errorInstructions.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>How to fix:</Text>
            <Box flexDirection="column" marginLeft={2}>
              {errorInstructions.map((instruction, index) => (
                <BulletItem key={index}>{instruction}</BulletItem>
              ))}
            </Box>
          </Box>
        )}
        <Box marginTop={1}>
          <Text dimColor>
            For manual setup instructions, see:{' '}
            <Text color="claude">{GITHUB_ACTION_SETUP_DOCS_URL}</Text>
          </Text>
        </Box>
      </RoundedBox>
      <Box marginLeft={3}>
        <Text dimColor>Press any key to exit</Text>
      </Box>
    </>
  )
}
