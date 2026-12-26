import * as React from 'react'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { SwarmBannerRule } from './SwarmBannerRule.js'
import { useSwarmBanner } from './useSwarmBanner.js'

// The swarm banner rule on its own, without the input below it
export function PromptInputBanner(): React.ReactNode {
  const banner = useSwarmBanner()
  const { columns } = useTerminalSize()
  if (!banner) return null
  return (
    <SwarmBannerRule
      banner={banner}
      columns={columns}
      fastModeTag={undefined}
    />
  )
}
