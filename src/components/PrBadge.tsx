import React from 'react'
import { useSettings } from '../hooks/useSettings.js'
import { Link, Text } from '../ink.js'
import {
  applyPrUrlTemplate,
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
  url,
  reviewState,
  bold,
}: Props): React.ReactNode {
  const urlTemplate = useSettings()?.prUrlTemplate
  const templatedUrl = applyPrUrlTemplate(url, urlTemplate)
  const statusColor = getPrStatusColor(reviewState)
  const label = (
    <Text color={statusColor} dimColor={!statusColor && !bold} bold={bold}>
      #{number}
    </Text>
  )
  return (
    <Text>
      <Text dimColor={!bold}>PR</Text>{' '}
      <Link url={templatedUrl} fallback={label}>
        <Text
          color={statusColor}
          dimColor={!statusColor && !bold}
          underline
          bold={bold}
        >
          #{number}
        </Text>
      </Link>
    </Text>
  )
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
