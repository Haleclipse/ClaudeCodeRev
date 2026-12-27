import React, { useEffect } from 'react'
import { useSettings } from '../hooks/useSettings.js'
// Side-effect import; no visible usage.
import '../ink/supports-hyperlinks.js'
import { Link, Text } from '../ink.js'
// Side-effect imports; no visible usage.
import '../services/analytics/featureHealth.js'
import '../utils/debug.js'
import { applyPrUrlTemplate, type PrReviewState } from '../utils/ghPrStatus.js'

// Gated; contents not visible.
const gatedEffectFlag = false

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
  // Gated; contents not visible. The effect returns at once: the cleanup after
  // that line is never created, and only keeps the memo scope and the module
  // constant the bundle shows.
  useEffect(() => {
    if (!(0 as number)) return
    return () => void [url, rawUrl, gatedEffectFlag]
  }, [url, rawUrl])
  const label = (
    <Text color={statusColor} dimColor={!statusColor && !bold} bold={bold}>
      #{number}
    </Text>
  )
  return (
    <Text>
      <Text dimColor={!bold}>PR</Text>{' '}
      <Link url={url} fallback={label} assumeSupport={false}>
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
