import * as React from 'react'
import { useReducer } from 'react'
import { Box, Text } from 'src/ink.js'
import {
  extractConnectionErrorDetails,
  formatAPIError,
  isConnectionError,
} from 'src/services/api/errorUtils.js'
import {
  getRateLimitDisplayName,
  getRateLimitsFromErrorHeaders,
} from 'src/services/claudeAiLimits.js'
// Side-effect import; no visible usage.
import 'src/services/rateLimitMessages.js'
import type { SystemAPIErrorMessage } from 'src/types/message.js'
import { formatDuration, formatResetTime } from 'src/utils/format.js'
import { useInterval } from 'usehooks-ts'
import { CtrlOToExpand } from '../CtrlOToExpand.js'
import { LinkifiedText } from '../LinkifiedText.js'
import { MessageResponse } from '../MessageResponse.js'

const MAX_API_ERROR_CHARS = 1000

type Props = {
  message: SystemAPIErrorMessage
  verbose: boolean
}

export function SystemAPIErrorMessage({
  message: { retryAttempt, error, retryInMs, maxRetries, timestamp },
  verbose,
}: Props): React.ReactNode {
  const rateLimit = getRateLimitsFromErrorHeaders(error)
  const resetTime = rateLimit?.resetsAt
    ? formatResetTime(rateLimit.resetsAt)
    : undefined
  // On external builds, retries below maxRetries show only the retry line
  // without the error text; connection errors, SSL errors and rate limits
  // show the full message from the first retry.
  const hidden =
    "external" === 'external' &&
    retryAttempt < maxRetries &&
    !isConnectionError(error) &&
    !extractConnectionErrorDetails(error)?.isSSLError &&
    !rateLimit

  // Count down to the absolute retry time: the message timestamp plus retryInMs
  const retryAt = Date.parse(timestamp) + retryInMs
  const [, rerender] = useReducer((x: number) => x + 1, 0)
  const remainingMs =
    Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) * 1000
  // Tick once a minute while more than a minute remains, then every second.
  const tickMs = remainingMs > 60_000 ? 60_000 : 1000
  useInterval(rerender, remainingMs > 0 ? tickMs : null)

  const retryIn = formatDuration(remainingMs, { mostSignificantOnly: true })
  const resetSuffix = resetTime ? ` (${resetTime})` : ''
  const retryLine = (
    <Text dimColor>
      Retrying in {retryIn}
      {resetSuffix} · attempt {retryAttempt}/{maxRetries}
      {process.env.API_TIMEOUT_MS
        ? ` · API_TIMEOUT_MS=${process.env.API_TIMEOUT_MS}ms, try increasing it`
        : ''}
    </Text>
  )

  if (hidden) {
    return <MessageResponse>{retryLine}</MessageResponse>
  }

  if (rateLimit) {
    const limitName = rateLimit.rateLimitType
      ? getRateLimitDisplayName(rateLimit.rateLimitType)
      : 'usage limit'
    return (
      <MessageResponse>
        <Box flexDirection="column">
          <Text>
            <Text color="error">
              {limitName[0]?.toUpperCase()}
              {limitName.slice(1)} reached
            </Text>
            {/* Gated; contents not visible. */}
            {false && <></>}
          </Text>
          {retryLine}
        </Box>
      </MessageResponse>
    )
  }

  const formatted = formatAPIError(error)
  const truncated = !verbose && formatted.length > MAX_API_ERROR_CHARS

  return (
    <MessageResponse>
      <Box flexDirection="column">
        <LinkifiedText color="error">
          {truncated
            ? formatted.slice(0, MAX_API_ERROR_CHARS) + '…'
            : formatted}
        </LinkifiedText>
        {truncated && <CtrlOToExpand />}
        {retryLine}
      </Box>
    </MessageResponse>
  )
}
