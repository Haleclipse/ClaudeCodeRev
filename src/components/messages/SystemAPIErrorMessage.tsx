import * as React from 'react'
import { useState } from 'react'
import { Box, Text } from 'src/ink.js'
import {
  formatAPIError,
  isConnectionError,
} from 'src/services/api/errorUtils.js'
import {
  getRateLimitDisplayName,
  getRateLimitsFromErrorHeaders,
} from 'src/services/claudeAiLimits.js'
import type { SystemAPIErrorMessage } from 'src/types/message.js'
import { formatDuration, formatResetTime } from 'src/utils/format.js'
import { useInterval } from 'usehooks-ts'
import { CtrlOToExpand } from '../CtrlOToExpand.js'
import { MessageResponse } from '../MessageResponse.js'

const MAX_API_ERROR_CHARS = 1000

type Props = {
  message: SystemAPIErrorMessage
  verbose: boolean
}

export function SystemAPIErrorMessage({
  message: { retryAttempt, error, retryInMs, maxRetries },
  verbose,
}: Props): React.ReactNode {
  // Hidden for early retries on external builds to avoid noise; connection
  // errors show from the first retry. Compute before useInterval so we never
  // register a timer that just drives a null render.
  const hidden =
    "external" === 'external' && retryAttempt < 4 && !isConnectionError(error)

  const rateLimit = getRateLimitsFromErrorHeaders(error)
  const resetTime = rateLimit?.resetsAt
    ? formatResetTime(rateLimit.resetsAt)
    : undefined

  const [elapsedMs, setElapsedMs] = useState(0)
  const remainingMs = Math.max(0, retryInMs - elapsedMs)
  // Tick once a minute while more than a minute remains, then every second.
  const tickMs = remainingMs > 60_000 ? 60_000 : 1000
  useInterval(
    () => setElapsedMs(ms => ms + tickMs),
    hidden || remainingMs === 0 ? null : tickMs,
  )

  if (hidden) {
    return null
  }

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
        <Text color="error">
          {truncated
            ? formatted.slice(0, MAX_API_ERROR_CHARS) + '…'
            : formatted}
        </Text>
        {truncated && <CtrlOToExpand />}
        {retryLine}
      </Box>
    </MessageResponse>
  )
}
