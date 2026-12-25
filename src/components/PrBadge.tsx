import React from 'react'
import { useSettings } from '../hooks/useSettings.js'
import { Link, Text } from '../ink.js'
import {
  applyPrUrlTemplate,
  isPrStatusRestEnabled,
  type PrReviewState,
} from '../utils/ghPrStatus.js'

type Props = {
  number: number
  url: string
  reviewState?: PrReviewState
  bold?: boolean
}

export function PrBadge({
  number,
  url: rawUrl,
  reviewState,
  bold,
}: Props): React.ReactNode {
  const url = applyPrUrlTemplate(rawUrl, useSettings()?.prUrlTemplate)
  const statusColor = getPrStatusColor(reviewState)
  const statusIcon = isPrStatusRestEnabled()
    ? getPrReviewIcon(reviewState)
    : null
  const label = (
    <Text color={statusColor} dimColor={!statusColor && !bold} bold={bold}>
      #{number}
    </Text>
  )
  return (
    <Text>
      <Text dimColor={!bold}>PR</Text>{' '}
      <Link url={url} fallback={label}>
        <Text
          color={statusColor}
          dimColor={!statusColor && !bold}
          underline
          bold={bold}
        >
          #{number}
        </Text>
      </Link>
      {statusIcon ? <Text> {statusIcon}</Text> : null}
    </Text>
  )
}

/** The review state as a symbol, so that it does not rest on color alone. */
function getPrReviewIcon(state?: PrReviewState): string | null {
  switch (state) {
    case 'approved':
      return '✅'
    case 'changes_requested':
      return '❌'
    case 'pending':
      return '⏳'
    default:
      return null
  }
}

function getPrStatusColor(
  state?: PrReviewState,
): 'success' | 'error' | 'warning' | 'merged' | undefined {
  switch (state) {
    case 'approved':
      return 'success'
    case 'changes_requested':
      return 'error'
    case 'pending':
      return 'warning'
    case 'merged':
      return 'merged'
    default:
      return undefined
  }
}
