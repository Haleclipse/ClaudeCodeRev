import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { Box, useClock } from '../../ink.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import { Clawd, type ClawdPose } from './Clawd.js'

type Frame = { pose: ClawdPose; offset: number }

/** Hold a pose for n frames (60ms each). */
function hold(pose: ClawdPose, offset: number, frames: number): Frame[] {
  return Array.from({ length: frames }, () => ({ pose, offset }))
}

// Offset semantics: marginTop in a fixed-height-3 container. 0 = normal,
// 1 = crouched. Container height stays 3 so the layout never shifts; during
// a crouch (offset=1) Clawd's feet row dips below the container and gets
// clipped — reads as "ducking below the frame" before springing back up.

// Click animation: crouch, then spring up with both arms raised. Twice.
const JUMP_WAVE: readonly Frame[] = [
  ...hold('default', 1, 2), // crouch
  ...hold('arms-up', 0, 3), // spring!
  ...hold('default', 0, 1),
  ...hold('default', 1, 2), // crouch again
  ...hold('arms-up', 0, 3), // spring!
  ...hold('default', 0, 1),
]

// Click animation: glance right, then left, then back.
const LOOK_AROUND: readonly Frame[] = [
  ...hold('look-right', 0, 5),
  ...hold('look-left', 0, 5),
  ...hold('default', 0, 1),
]

// Autoplay animation: hold, then glance right, then left.
const AUTOPLAY: readonly Frame[] = [
  ...hold('default', 0, 12),
  ...hold('look-right', 0, 5),
  ...hold('look-left', 0, 5),
]

const CLICK_ANIMATIONS: readonly (readonly Frame[])[] = [JUMP_WAVE, LOOK_AROUND]

const IDLE: Frame = { pose: 'default', offset: 0 }

const FRAME_MS = 60
const incrementFrame = (i: number) => i + 1
const CLAWD_HEIGHT = 3

// JUMP_WAVE followed by a held crouch.
const CELEBRATE: readonly Frame[] = [...JUMP_WAVE, ...hold('default', 1, 3)]

type ClawdSequence = 'jump' | 'look' | 'celebrate'

const SEQUENCES: Record<ClawdSequence, readonly Frame[]> = {
  jump: JUMP_WAVE,
  look: LOOK_AROUND,
  celebrate: CELEBRATE,
}

/**
 * Clawd with click-triggered animations (crouch-jump with arms up, or
 * look-around). Container height is fixed at CLAWD_HEIGHT — same footprint
 * as a bare `<Clawd />` — so the surrounding layout never shifts. During a
 * crouch only the feet row clips (see comment above). Click only fires when
 * mouse tracking is enabled (i.e. inside `<AlternateScreen>` / fullscreen);
 * elsewhere this renders and behaves identically to plain `<Clawd />`.
 */
export function AnimatedClawd({
  autoplay = false,
  sequence,
  onComplete,
}: {
  autoplay?: boolean
  sequence?: ClawdSequence
  onComplete?: () => void
} = {}): React.ReactNode {
  const { pose, bounceOffset, onClick } = useClawdAnimation(
    autoplay,
    sequence,
    onComplete,
  )
  return (
    <Box height={CLAWD_HEIGHT} flexDirection="column" onClick={onClick}>
      <Box marginTop={bounceOffset} flexShrink={0}>
        <Clawd pose={pose} />
      </Box>
    </Box>
  )
}

function useClawdAnimation(
  autoplay: boolean,
  sequence: ClawdSequence | undefined,
  onComplete: (() => void) | undefined,
): {
  pose: ClawdPose
  bounceOffset: number
  onClick: () => void
} {
  // Read once at mount — no useSettings() subscription, since that would
  // re-render on any settings change.
  const [reducedMotion] = useState(
    () => getInitialSettings().prefersReducedMotion ?? false,
  )
  const startsPlaying = (autoplay || sequence !== undefined) && !reducedMotion
  const [frameIndex, setFrameIndex] = useState(startsPlaying ? 0 : -1)
  const sequenceRef = useRef<readonly Frame[]>(
    sequence ? SEQUENCES[sequence] : autoplay ? AUTOPLAY : JUMP_WAVE,
  )
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete
  const clock = useClock()

  useEffect(() => {
    if (reducedMotion) onCompleteRef.current?.()
  }, [reducedMotion])

  const onClick = () => {
    if (autoplay || sequence || reducedMotion || frameIndex !== -1) return
    sequenceRef.current =
      CLICK_ANIMATIONS[Math.floor(Math.random() * CLICK_ANIMATIONS.length)]!
    setFrameIndex(0)
  }

  useEffect(() => {
    if (frameIndex === -1) return
    if (frameIndex >= sequenceRef.current.length) {
      onCompleteRef.current?.()
      setFrameIndex(autoplay && !sequence ? 0 : -1)
      return
    }
    return clock.setTimeout(() => setFrameIndex(incrementFrame), FRAME_MS)
  }, [frameIndex, autoplay, sequence, clock])

  const seq = sequenceRef.current
  const idleFrame = sequence ? seq.at(-1)! : IDLE
  const current =
    frameIndex >= 0 && frameIndex < seq.length ? seq[frameIndex]! : idleFrame
  return { pose: current.pose, bounceOffset: current.offset, onClick }
}
