import * as React from 'react'
import { stringWidth } from '../../ink/stringWidth.js'
import type { Color } from '../../ink/styles.js'
import { Text } from '../../ink.js'
import { Badge } from '../design-system/Badge.js'
import type { useSwarmBanner } from './useSwarmBanner.js'

type SwarmBannerRuleProps = {
  banner: NonNullable<ReturnType<typeof useSwarmBanner>>
  columns: number
  fastModeTag: string | undefined
  borderOnly?: boolean
}

// The rules above and below the input under a swarm banner, filled to the full
// width. The upper one carries the fast mode tag (if any), the banner badge and
// a closing "──"; with borderOnly the lower one is plain rule of the same width.
// A banner gradient colors the fill in segments.
export function SwarmBannerRule({
  banner,
  columns,
  fastModeTag,
  borderOnly,
}: SwarmBannerRuleProps): React.ReactNode {
  const tagWidth = fastModeTag ? stringWidth(fastModeTag) + 2 : 0
  const chipWidth = banner.text ? stringWidth(banner.text) + 2 : 0
  const trailing = tagWidth || chipWidth ? '──' : ''
  const fillWidth = Math.max(
    0,
    columns - tagWidth - chipWidth - trailing.length,
  )
  const gradient = banner.gradient
  return (
    <Text color={gradient?.at(-1) ?? banner.bgColor}>
      {gradient ? (
        <GradientRule count={fillWidth} colors={gradient} />
      ) : (
        '─'.repeat(fillWidth)
      )}
      {borderOnly ? (
        '─'.repeat(tagWidth + chipWidth + trailing.length)
      ) : (
        <>
          {fastModeTag ? ` ${fastModeTag} ` : null}
          {banner.text ? (
            <Badge color={banner.bgColor} padded>
              {banner.text}
            </Badge>
          ) : null}
          {trailing}
        </>
      )}
    </Text>
  )
}

// `count` rule characters split among the colors, the first segments taking the
// remainder
function GradientRule({
  count,
  colors,
}: {
  count: number
  colors: Color[]
}): React.ReactNode {
  if (count <= 0 || colors.length === 0) return null
  const segments = Math.min(colors.length, count)
  const width = Math.floor(count / segments)
  let remainder = count - width * segments
  return colors.slice(0, segments).map((color, i) => {
    const length = width + (remainder-- > 0 ? 1 : 0)
    return (
      <Text key={i} color={color}>
        {'─'.repeat(length)}
      </Text>
    )
  })
}
