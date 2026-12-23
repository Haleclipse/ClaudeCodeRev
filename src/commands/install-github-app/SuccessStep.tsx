import React from 'react'
import { Heading } from '../../components/design-system/Heading.js'
import { RoundedBox } from '../../components/design-system/RoundedBox.js'
import { StatusIcon } from '../../components/design-system/StatusIcon.js'
import { Box, Text } from '../../ink.js'

type SuccessStepProps = {
  secretExists: boolean
  useExistingSecret: boolean
  secretName: string
  skipWorkflow?: boolean
}

export function SuccessStep({
  secretExists,
  useExistingSecret,
  secretName,
  skipWorkflow = false,
}: SuccessStepProps): React.ReactNode {
  return (
    <>
      <RoundedBox>
        <Box marginBottom={1}>
          <Heading subtitle="Success">Install GitHub App</Heading>
        </Box>
        {!skipWorkflow && (
          <Text color="success">
            <StatusIcon status="success" withSpace />
            GitHub Actions workflow created!
          </Text>
        )}
        {secretExists && useExistingSecret && (
          <Box marginTop={1}>
            <Text color="success">
              <StatusIcon status="success" withSpace />
              Using existing ANTHROPIC_API_KEY secret
            </Text>
          </Box>
        )}
        {(!secretExists || !useExistingSecret) && (
          <Box marginTop={1}>
            <Text color="success">
              <StatusIcon status="success" withSpace />
              API key saved as {secretName} secret
            </Text>
          </Box>
        )}
        <Box marginTop={1}>
          <Text>Next steps:</Text>
        </Box>
        {skipWorkflow ? (
          <>
            <Text>
              1. Install the Claude GitHub App if you haven&apos;t already
            </Text>
            <Text>2. Your workflow file was kept unchanged</Text>
            <Text>3. API key is configured and ready to use</Text>
          </>
        ) : (
          <>
            <Text>1. A pre-filled PR page has been created</Text>
            <Text>
              2. Install the Claude GitHub App if you haven&apos;t already
            </Text>
            <Text>3. Merge the PR to enable Claude PR assistance</Text>
          </>
        )}
      </RoundedBox>
      <Box marginLeft={3}>
        <Text dimColor>Press any key to exit</Text>
      </Box>
    </>
  )
}
